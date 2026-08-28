/**
 * A whole server, in memory, driven by a clock the test controls.
 *
 * Tests go through the real dispatcher rather than calling `GameServer` directly,
 * because half of what Phase 2 is for lives in the routing: the authentication gate, the
 * rate limits, and above all the rule that the actor comes from the connection. A test
 * that called the application directly would pass while the hole was wide open.
 */

import { formatMove, Game, type Move, type Variant } from '@gok/engine';
import type { ClientMessage, ServerMessage } from '@gok/shared';
import { createIdentity, identifyWith, type Identity } from '@gok/shared';

import { GameServer } from './app.ts';
import { Connection } from './connection.ts';
import { openDatabase } from './db.ts';
import { type Dispatcher, makeDispatcher } from './dispatch.ts';
import { Store } from './store.ts';

/** Virtual time, so a ten-minute abort timeout costs a test nothing. */
export class FakeClock {
  private time: number;
  private handle = 1;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();

  constructor(start = 1_700_000_000_000) {
    this.time = start;
  }

  now = (): number => this.time;

  schedule = (fn: () => void, delayMs: number): number => {
    const id = this.handle++;
    this.timers.set(id, { at: this.time + Math.max(0, delayMs), fn });
    return id;
  };

  cancel = (handle: number): void => {
    this.timers.delete(handle);
  };

  /** Move time forward, firing anything that comes due, in order. */
  advance(ms: number): void {
    const target = this.time + ms;
    for (;;) {
      let next: { id: number; at: number; fn: () => void } | undefined;
      for (const [id, timer] of this.timers) {
        if (timer.at <= target && (!next || timer.at < next.at)) {
          next = { id, at: timer.at, fn: timer.fn };
        }
      }
      if (!next) break;
      this.timers.delete(next.id);
      this.time = next.at;
      next.fn();
    }
    this.time = target;
  }

  get pending(): number {
    return this.timers.size;
  }
}

/** A client with its own Ed25519 key, talking to the server the way a browser would. */
export class TestClient {
  readonly received: ServerMessage[] = [];
  readonly connection: Connection;

  private constructor(
    private readonly harness: Harness,
    private readonly identity: Identity,
  ) {
    this.connection = new Connection(
      (data) => this.received.push(JSON.parse(data) as ServerMessage),
      harness.clock.now(),
    );
  }

  static async create(harness: Harness): Promise<TestClient> {
    return new TestClient(harness, await createIdentity());
  }

  get publicKey(): string {
    return this.identity.publicKey;
  }

  /**
   * A second socket for the same person: a phone alongside a laptop, or the same
   * browser coming back after the server restarted. Pass the new harness for the
   * latter — the old sockets died with the old process, and the key is what makes the
   * reconnected client the same user.
   */
  async reconnect(harness: Harness = this.harness): Promise<TestClient> {
    const twin = new TestClient(harness, this.identity);
    await twin.identify();
    return twin;
  }

  send(message: ClientMessage): Promise<void> {
    return this.harness.dispatcher.handle(this.connection, JSON.stringify(message));
  }

  /** Send something the schema should reject; takes a raw value, not a `ClientMessage`. */
  sendRaw(value: unknown): Promise<void> {
    return this.harness.dispatcher.handle(
      this.connection,
      typeof value === 'string' ? value : JSON.stringify(value),
    );
  }

  /** The `identify` packet this client would send, without sending it. */
  identifyFrame(): Promise<ClientMessage> {
    return identifyWith(this.identity, this.connection.challenge.nonce);
  }

  async identify(): Promise<string> {
    await this.send(await this.identifyFrame());
    const welcome = this.last('welcome');
    if (!welcome) throw new Error(`handshake failed: ${JSON.stringify(this.received)}`);
    return (welcome as { userId: string }).userId;
  }

  /** Send without waiting, the way a socket delivers frames. Order is the point. */
  queue(message: ClientMessage): Promise<void> {
    return this.connection.enqueue(() =>
      this.harness.dispatcher.handle(this.connection, JSON.stringify(message))
    );
  }

  get userId(): string {
    const id = this.connection.userId;
    if (!id) throw new Error('not identified');
    return id;
  }

  close(): void {
    this.harness.dispatcher.close(this.connection);
  }

  // --- inspecting what arrived -------------------------------------------

  last(type: ServerMessage['t']): ServerMessage | undefined {
    for (let i = this.received.length - 1; i >= 0; i--) {
      if (this.received[i].t === type) return this.received[i];
    }
    return undefined;
  }

  errors(): Array<Extract<ServerMessage, { t: 'err' }>> {
    return this.received.filter((m) => m.t === 'err') as Array<
      Extract<ServerMessage, { t: 'err' }>
    >;
  }

  lastError(): string | undefined {
    const errors = this.errors();
    return errors.length ? errors[errors.length - 1].code : undefined;
  }

  /** State of a channel as this client sees it, replaying resets and events in order. */
  view<S>(channel: string, reduce: (state: S, event: never) => S): S | undefined {
    let state: S | undefined;
    for (const message of this.received) {
      if (message.t === 'reset' && message.ch === channel) state = message.state as S;
      else if (message.t === 'ev' && message.ch === channel && state !== undefined) {
        state = reduce(state, message.e as never);
      }
    }
    return state;
  }

  clear(): void {
    this.received.length = 0;
  }
}

export class Harness {
  readonly clock = new FakeClock();
  readonly store: Store;
  readonly app: GameServer;
  readonly dispatcher: Dispatcher;

  constructor(store?: Store) {
    this.store = store ?? new Store(openDatabase({ path: ':memory:' }));
    this.app = new GameServer({
      store: this.store,
      now: this.clock.now,
      schedule: this.clock.schedule,
      cancel: this.clock.cancel,
    });
    this.dispatcher = makeDispatcher(this.app, this.store, this.clock.now);
  }

  client(): Promise<TestClient> {
    return TestClient.create(this);
  }

  /** Two identified clients, the usual starting point. */
  async pair(): Promise<[TestClient, TestClient]> {
    const a = await this.client();
    const b = await this.client();
    await a.identify();
    await b.identify();
    return [a, b];
  }

  /**
   * Restart the process: throw away every room and timer, keep the database, and let the
   * new server rebuild itself from it.
   */
  restart(): Harness {
    this.app.close();
    const next = new Harness(this.store);
    next.clock.advance(this.clock.now() - next.clock.now());
    next.app.restore();
    return next;
  }

  close(): void {
    this.app.close();
    this.store.close();
  }
}

export const VARIANT: Variant = {
  radius: 4,
  formation: 'monarchy',
  spawnsAvailable: 12,
  timeInitialMs: 300_000,
  timeIncrementMs: 5_000,
  stakes: 1,
};

/**
 * Follow a match with a local `Game` so a test can name a legal move. This is the same
 * job the client will do in Phase 3.
 */
export class Follower {
  readonly game: Game;

  constructor(variant: Variant = VARIANT) {
    this.game = new Game(variant);
  }

  /** A legal move that is not a pass or a resignation, in notation. */
  pick(skip = 0): string {
    const moves = this.game.legalMoves().filter((m) =>
      m.type !== 'pass' && m.type !== 'resign'
    );
    return formatMove(this.game.position, moves[skip % moves.length]);
  }

  play(san: string): void {
    const move = parse(this.game, san);
    this.game.play(move);
  }
}

/** The most recently posted open challenge. */
export function openChallengeId(h: Harness): string {
  const lobby = h.app.hub.peek('lobby')!.state as { challenges: Array<{ id: string }> };
  const challenges = lobby.challenges;
  if (challenges.length === 0) throw new Error('no open challenge');
  return challenges[challenges.length - 1].id;
}

export function liveMatchIds(h: Harness): string[] {
  const lobby = h.app.hub.peek('lobby')!.state as { live: Array<{ id: string }> };
  return lobby.live.map((m) => m.id);
}

export interface StartedMatch {
  readonly matchId: string;
  /** Indexed by `PlayerIndex`: `players[0]` moves first. */
  readonly players: readonly [TestClient, TestClient];
  readonly follower: Follower;
}

/** Post a challenge, accept it, and report who ended up with which colour. */
export async function startMatch(
  h: Harness,
  a: TestClient,
  b: TestClient,
  variant: Variant = VARIANT,
): Promise<StartedMatch> {
  await a.send({ t: 'challenge', variant });
  await b.send({ t: 'accept', id: openChallengeId(h) });

  const matchId = liveMatchIds(h)[0];
  const match = h.app.match(matchId)!;
  const byId = new Map([[a.userId, a], [b.userId, b]]);
  return {
    matchId,
    players: [byId.get(match.players[0])!, byId.get(match.players[1])!],
    follower: new Follower(match.variant),
  };
}

function parse(game: Game, san: string): Move {
  for (const move of game.legalMoves()) {
    if (formatMove(game.position, move) === san) return move;
  }
  throw new Error(`no legal move named ${san}`);
}

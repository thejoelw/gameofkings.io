/**
 * The game server: everything that decides what happens, with the socket plumbing left
 * to `connection.ts` and the routing to `dispatch.ts`.
 *
 * Every method that changes something takes the acting user id as its first argument,
 * and the only caller supplies it from the connection that sent the packet. There is no
 * path by which a user id reaches this file from a payload — the protocol has no field
 * for one, and these signatures make the actor impossible to forget.
 *
 * State lives in two places on purpose. The database is the durable record: users,
 * matches, moves, chat. Rooms are a cache of it plus the ephemera that should not
 * outlive a restart — who is connected, and which challenges are open.
 */

import {
  formatMove,
  Game,
  isTerminal,
  type MatchStatus,
  parseMove,
  type PlayerIndex,
  type Variant,
} from '@gok/engine';
import {
  type Challenge,
  type ChatLine,
  EMPTY_LOBBY,
  LOBBY,
  type LobbyEvent,
  type LobbyState,
  matchChannel,
  type MatchEvent,
  type MatchState,
  type MatchSummary,
  type PlayedMove,
  RECENT_MATCH_LIMIT,
  reduceLobby,
  reduceMatch,
  reduceUser,
  userChannel,
  type UserEvent,
  type UserState,
} from '@gok/shared';

import { afterMove, deadline, remaining } from './clock.ts';
import { Hub, Room, type Sink } from './hub.ts';
import { newId, userIdFromKey } from './ids.ts';
import { rateMatch, type Score } from './rating.ts';
import { Store } from './store.ts';

export type Failure =
  | 'notFound'
  | 'forbidden'
  | 'illegal'
  | 'taken'
  | 'auth'
  | 'finished';

export type Result<T> = { ok: true; value: T } | { ok: false; error: Failure };

const ok = <T>(value: T): Result<T> => ({ ok: true, value });
const fail = <T>(error: Failure): Result<T> => ({ ok: false, error });

type LobbyRoom = Room<LobbyState, LobbyEvent>;
type UserRoom = Room<UserState, UserEvent>;
type MatchRoom = Room<MatchState, MatchEvent>;

/**
 * A match the server is actively running: the room clients see, a `Game` carrying the
 * position so a move costs nothing to validate, and the timer that ends the turn if
 * nobody does.
 */
interface LiveMatch {
  readonly room: MatchRoom;
  readonly game: Game;
  timer: number | undefined;
}

export interface ServerOptions {
  readonly store: Store;
  /** Injectable so tests can drive time instead of waiting for it. */
  readonly now?: () => number;
  readonly schedule?: (fn: () => void, delayMs: number) => number;
  readonly cancel?: (handle: number) => void;
}

export class GameServer {
  readonly hub = new Hub();
  private readonly store: Store;
  private readonly now: () => number;
  private readonly schedule: (fn: () => void, delayMs: number) => number;
  private readonly cancel: (handle: number) => void;

  private readonly live = new Map<string, LiveMatch>();
  /** Open challenges, by id. Never persisted: an offer to play cannot outlive a socket. */
  private readonly challenges = new Map<string, Challenge>();
  /** How many sockets each user has open, so the lobby knows when they really left. */
  private readonly presence = new Map<string, number>();

  constructor(options: ServerOptions) {
    this.store = options.store;
    this.now = options.now ?? (() => Date.now());
    // `node:sqlite` drags Node's typings in, and Node's `setTimeout` returns an object
    // rather than a number. The handle is opaque either way.
    this.schedule = options.schedule ??
      ((fn, ms) => setTimeout(fn, ms) as unknown as number);
    this.cancel = options.cancel ?? ((h) => clearTimeout(h));
  }

  // --- lifecycle ----------------------------------------------------------

  /**
   * Rebuild the world from the database.
   *
   * Every match still marked `playing` comes back: its log is replayed through the
   * engine, its clocks are recomputed from the move timestamps, and its deadline is
   * rescheduled. A deadline that has already passed — which is the normal case after any
   * real outage — fires immediately, so a player who flagged while the process was down
   * has still flagged when it returns.
   */
  restore(): { matches: number; expired: number } {
    const lobby = this.lobbyRoom();
    let expired = 0;

    for (const state of this.store.liveMatches()) {
      const live = this.mountMatch(state);
      if (!live) continue;
      lobby.emit({ ev: 'matchStarted', match: summarize(state) });
      if (deadline(state).at <= this.now()) expired++;
    }

    for (const id of this.store.recentMatchIds(RECENT_MATCH_LIMIT).reverse()) {
      const match = this.store.matchById(id);
      if (!match) continue;
      // Push it through the live list so the reducer files it under `recent` — the
      // same path a match that ends while the server is up takes.
      lobby.emit({ ev: 'matchStarted', match: summarize(match) });
      lobby.emit({ ev: 'matchEnded', matchId: id, status: match.status });
    }

    return { matches: this.live.size, expired };
  }

  /** Drop every timer. Without this a test finishes with the event loop still armed. */
  close(): void {
    for (const live of this.live.values()) {
      if (live.timer !== undefined) this.cancel(live.timer);
      live.timer = undefined;
    }
    this.live.clear();
  }

  /** Evict rooms nobody is watching. A running match pins itself and is never dropped. */
  sweep(): number {
    const before = this.hub.names();
    const dropped = this.hub.sweep(this.now());
    if (dropped > 0) {
      for (const name of before) {
        if (this.hub.peek(name)) continue;
        if (name.startsWith('match-')) this.live.delete(name.slice('match-'.length));
      }
    }
    return dropped;
  }

  // --- identity -----------------------------------------------------------

  /**
   * The user behind a verified public key, creating a guest account the first time a key
   * is seen. The key has already been proved by `auth.ts`; this only maps it to a user.
   */
  async userForKey(publicKey: string): Promise<UserState> {
    const existing = this.store.userByKey(publicKey);
    if (existing) {
      this.store.touchUser(existing.id, this.now());
      return existing;
    }

    const id = await userIdFromKey(base64ToBytes(publicKey));
    const known = this.store.userById(id);
    if (known) {
      // Same key material, new encoding — link rather than fail.
      this.store.linkKey(publicKey, id, this.now());
      return known;
    }

    // Guest names are random because they must be unique, and a name nobody chose
    // should not be able to collide with one somebody did.
    for (let attempt = 0; attempt < 8; attempt++) {
      const created = this.store.createUser(
        id,
        `Guest-${newId().slice(0, 4)}`,
        publicKey,
        this.now(),
      );
      if (created) return created;
    }
    throw new Error('Could not allocate a guest name');
  }

  /** Turn the acting guest account into a recoverable one. */
  register(actorId: string, username: string, passwordHash: string): Result<UserState> {
    const user = this.store.userById(actorId);
    if (!user) return fail('notFound');
    if (user.registered) return fail('forbidden');

    const taken = this.store.userByUsername(username);
    if (taken && taken.id !== actorId) return fail('taken');

    return this.store.transaction(() => {
      if (!this.store.setUsername(actorId, username)) return fail<UserState>('taken');
      this.store.setPassword(actorId, passwordHash);
      const updated = this.store.userById(actorId)!;
      this.userRoom(actorId).emit({ ev: 'update', username, registered: true });
      return ok(updated);
    });
  }

  /**
   * Attach this connection's key to an existing account. The caller has already checked
   * the password; this is the part that changes state.
   */
  adoptAccount(userId: string, publicKey: string): UserState | undefined {
    const user = this.store.userById(userId);
    if (!user) return undefined;
    this.store.linkKey(publicKey, userId, this.now());
    this.store.touchUser(userId, this.now());
    return user;
  }

  setUsername(actorId: string, username: string): Result<UserState> {
    const user = this.store.userById(actorId);
    if (!user) return fail('notFound');

    const taken = this.store.userByUsername(username);
    if (taken && taken.id !== actorId) return fail('taken');
    if (!this.store.setUsername(actorId, username)) return fail('taken');

    this.userRoom(actorId).emit({ ev: 'update', username });
    return ok(this.store.userById(actorId)!);
  }

  // --- presence -----------------------------------------------------------

  connected(userId: string): void {
    const count = (this.presence.get(userId) ?? 0) + 1;
    this.presence.set(userId, count);
    if (count === 1) this.lobbyRoom().emit({ ev: 'join', userId });
  }

  disconnected(userId: string): void {
    const count = (this.presence.get(userId) ?? 1) - 1;
    if (count > 0) {
      this.presence.set(userId, count);
      return;
    }
    // Last socket for this user: they are gone, and so are their open challenges.
    this.presence.delete(userId);
    for (const [id, challenge] of this.challenges) {
      if (challenge.challengerId === userId) this.challenges.delete(id);
    }
    this.lobbyRoom().emit({ ev: 'leave', userId });
  }

  // --- lobby --------------------------------------------------------------

  createChallenge(actorId: string, variant: Variant): Result<Challenge> {
    // One open challenge per player; the reducer replaces rather than accumulates, so
    // the map has to be kept in step with it.
    for (const [id, existing] of this.challenges) {
      if (existing.challengerId === actorId) this.challenges.delete(id);
    }

    const challenge: Challenge = {
      id: newId(),
      challengerId: actorId,
      variant,
      createdAt: this.now(),
    };
    this.challenges.set(challenge.id, challenge);
    this.lobbyRoom().emit({ ev: 'challenge', challenge });
    return ok(challenge);
  }

  retractChallenge(actorId: string, id: string): Result<void> {
    const challenge = this.challenges.get(id);
    if (!challenge) return fail('notFound');
    // Yours to retract, and nobody else's. In 2023 the challenge id was the only
    // argument and it was taken at face value.
    if (challenge.challengerId !== actorId) return fail('forbidden');

    this.challenges.delete(id);
    this.lobbyRoom().emit({ ev: 'unchallenge', id });
    return ok(undefined);
  }

  acceptChallenge(actorId: string, id: string): Result<MatchState> {
    const challenge = this.challenges.get(id);
    if (!challenge) return fail('notFound');
    if (challenge.challengerId === actorId) return fail('forbidden');
    if (!this.store.userById(actorId)) return fail('notFound');

    // Colours are drawn here, on the server. Whoever posted the challenge does not get
    // to choose, and neither does whoever accepts it.
    const seats: [string, string] = coinFlip()
      ? [challenge.challengerId, actorId]
      : [actorId, challenge.challengerId];

    const startedAt = this.now();
    const state: MatchState = {
      id: newId(),
      variant: challenge.variant,
      players: seats,
      moves: [],
      startedAt,
      turnStartedAt: startedAt,
      clocks: [challenge.variant.timeInitialMs, challenge.variant.timeInitialMs],
      status: 'playing',
      winner: null,
      chat: [],
    };

    this.store.createMatch({
      id: state.id,
      variant: state.variant,
      players: state.players,
      startedAt,
    });

    this.challenges.delete(id);
    this.mountMatch(state);

    const lobby = this.lobbyRoom();
    lobby.emit({ ev: 'unchallenge', id });
    lobby.emit({ ev: 'matchStarted', match: summarize(state) });

    return ok(state);
  }

  // --- matches ------------------------------------------------------------

  match(id: string): MatchState | undefined {
    return this.matchRoom(id)?.state;
  }

  /**
   * Play a move. The actor comes from the connection; everything else is checked here:
   * that the match is live, that it is this player's turn, that their flag has not
   * already fallen, and that the rules allow the move.
   */
  playMove(actorId: string, matchId: string, san: string): Result<MatchState> {
    const live = this.mountById(matchId);
    if (!live) return fail('notFound');

    const state = live.room.state;
    if (isTerminal(state.status)) return fail('finished');

    const seat = state.moves.length % 2 as PlayerIndex;
    // The check the 2023 build got right and then undermined by trusting the payload
    // for who was asking.
    if (state.players[seat] !== actorId) return fail('forbidden');

    const now = this.now();

    // A move that arrives after the flag has fallen loses, however good it is. Without
    // this a player could sit on a winning move and play it late.
    if (remaining(state, now) < 0) {
      this.concludeMatch(live, 'timeout', (seat ^ 1) as PlayerIndex, now, true);
      return fail('finished');
    }

    const move = parseMove(live.game.position, san);
    if (!move) return fail('illegal');

    // Re-render from the position rather than trusting the text: `f6-g6` and `f6xg6`
    // name the same move, and the log should record which one it actually was.
    const canonical = formatMove(live.game.position, move);
    live.game.play(move);

    const played: PlayedMove = { san: canonical, at: now };
    const clocks = afterMove(state, now);
    const status = live.game.status;
    const winner = live.game.winner ?? null;

    this.store.transaction(() => {
      this.store.appendMove(matchId, state.moves.length, played);
      if (isTerminal(status)) this.store.finishMatch(matchId, status, winner, now);
    });

    live.room.emit({
      ev: 'move',
      move: played,
      clocks: clocks.clocks,
      turnStartedAt: clocks.turnStartedAt,
      status,
      winner,
    });

    if (isTerminal(status)) {
      this.concludeMatch(live, status, winner, now, false);
    } else {
      this.armDeadline(matchId, live);
    }

    return ok(live.room.state);
  }

  postChat(actorId: string, matchId: string, text: string): Result<ChatLine> {
    const live = this.mountById(matchId);
    if (!live) return fail('notFound');

    // Players only. The 2023 dispatcher gated chat on being the *tutorial bot*, which
    // meant no human could ever use it.
    if (!live.room.state.players.includes(actorId)) return fail('forbidden');

    const line: ChatLine = { id: newId(), userId: actorId, text, at: this.now() };
    this.store.appendChat(matchId, line);
    live.room.emit({ ev: 'chat', line });
    return ok(line);
  }

  // --- subscriptions ------------------------------------------------------

  subscribe(sink: Sink, channel: string): Result<void> {
    const room = this.roomFor(channel);
    if (!room) return fail('notFound');
    room.subscribe(sink);
    return ok(undefined);
  }

  unsubscribe(sink: Sink, channel: string): void {
    this.hub.peek(channel)?.unsubscribe(sink, this.now());
  }

  // --- internals ----------------------------------------------------------

  private roomFor(channel: string): Room<unknown, unknown> | undefined {
    if (channel === LOBBY) return this.lobbyRoom() as Room<unknown, unknown>;
    if (channel.startsWith('user-')) {
      const id = channel.slice('user-'.length);
      return this.store.userById(id)
        ? this.userRoom(id) as Room<unknown, unknown>
        : undefined;
    }
    if (channel.startsWith('match-')) {
      const live = this.mountById(channel.slice('match-'.length));
      return live?.room as Room<unknown, unknown> | undefined;
    }
    return undefined;
  }

  private lobbyRoom(): LobbyRoom {
    const room = this.hub.get(LOBBY, () => {
      const created = new Room<LobbyState, LobbyEvent>(
        LOBBY,
        EMPTY_LOBBY,
        reduceLobby,
        this.now(),
      );
      // The lobby is the one room that always exists.
      created.pinned = true;
      return created;
    })!;
    return room as LobbyRoom;
  }

  private userRoom(userId: string): UserRoom {
    const name = userChannel(userId);
    const room = this.hub.get(name, () => {
      const user = this.store.userById(userId);
      if (!user) return undefined;
      return new Room<UserState, UserEvent>(name, user, reduceUser, this.now());
    });
    if (room) return room as UserRoom;
    throw new Error(`No such user ${userId}`);
  }

  private matchRoom(matchId: string): MatchRoom | undefined {
    return this.mountById(matchId)?.room;
  }

  /** Bring a match into memory, from the database if it is not already there. */
  private mountById(matchId: string): LiveMatch | undefined {
    const existing = this.live.get(matchId);
    if (existing && this.hub.peek(matchChannel(matchId))) return existing;

    const state = this.store.matchById(matchId);
    return state ? this.mountMatch(state) : undefined;
  }

  /**
   * Build the in-memory form of a match: replay its log into a `Game`, publish a room,
   * and — if it is still running — pin it and arm its clock.
   */
  private mountMatch(state: MatchState): LiveMatch | undefined {
    const existing = this.live.get(state.id);
    if (existing && this.hub.peek(matchChannel(state.id))) return existing;

    const game = new Game(state.variant);
    for (const { san } of state.moves) {
      const move = parseMove(game.position, san);
      if (!move) {
        // Unreachable unless the database has been edited by hand or a rule changed
        // under a stored game. Loud, and only this match is lost.
        console.error(`match ${state.id}: stored move ${san} is not legal on replay`);
        return undefined;
      }
      game.play(move);
    }

    const name = matchChannel(state.id);
    this.hub.drop(name);
    const room = this.hub.get(
      name,
      () => new Room<MatchState, MatchEvent>(name, state, reduceMatch, this.now()),
    )! as MatchRoom;
    room.pinned = state.status === 'playing';

    const live: LiveMatch = { room, game, timer: undefined };
    this.live.set(state.id, live);

    if (state.status === 'playing') this.armDeadline(state.id, live);
    return live;
  }

  /** Schedule the end of the current turn: an abort early on, a flag fall after that. */
  private armDeadline(matchId: string, live: LiveMatch): void {
    if (live.timer !== undefined) this.cancel(live.timer);

    const { at } = deadline(live.room.state);
    live.timer = this.schedule(
      () => this.onDeadline(matchId),
      Math.max(0, at - this.now()),
    );
  }

  private onDeadline(matchId: string): void {
    const live = this.live.get(matchId);
    if (!live) return;
    live.timer = undefined;

    const state = live.room.state;
    if (isTerminal(state.status)) return;

    const now = this.now();
    const { at, kind } = deadline(state);
    if (at > now) {
      // A move landed after this timer was set but before it fired.
      this.armDeadline(matchId, live);
      return;
    }

    if (kind === 'abort') {
      this.concludeMatch(live, 'aborted', null, now, true);
    } else {
      const flagged = state.moves.length % 2 as PlayerIndex;
      this.concludeMatch(live, 'timeout', (flagged ^ 1) as PlayerIndex, now, true);
    }
  }

  /**
   * Finish a match: record it, tell the room and the lobby, settle the ratings, and let
   * the room become evictable. `announce` is false when the move event already carried
   * the final status, so nobody is told twice.
   */
  private concludeMatch(
    live: LiveMatch,
    status: MatchStatus,
    winner: PlayerIndex | null,
    now: number,
    announce: boolean,
  ): void {
    const state = live.room.state;
    if (live.timer !== undefined) {
      this.cancel(live.timer);
      live.timer = undefined;
    }

    if (announce) {
      this.store.finishMatch(state.id, status, winner, now);
      live.room.emit({ ev: 'end', status, winner, clocks: state.clocks });
    }

    live.room.pinned = false;
    this.lobbyRoom().emit({ ev: 'matchEnded', matchId: state.id, status });
    this.settleRatings(live.room.state, status, winner);
  }

  private settleRatings(
    state: MatchState,
    status: MatchStatus,
    winner: PlayerIndex | null,
  ): void {
    // An aborted match was never played, and a match against yourself is not evidence
    // of anything.
    if (status === 'aborted') return;
    if (state.players[0] === state.players[1]) return;

    const a = this.store.userById(state.players[0]);
    const b = this.store.userById(state.players[1]);
    if (!a || !b) return;

    const scoreForA: Score = winner === null ? 0.5 : winner === 0 ? 1 : 0;
    const [ratingA, ratingB] = rateMatch(
      a.rating,
      b.rating,
      scoreForA,
      state.variant.stakes,
    );
    if (ratingA === a.rating && ratingB === b.rating) return; // unrated

    this.store.transaction(() => {
      this.store.setRating(a.id, ratingA);
      this.store.setRating(b.id, ratingB);
    });

    // Only tell a user's room if it is resident; if nobody is watching, the next
    // subscribe reads the new rating out of the database anyway.
    this.hub.peek(userChannel(a.id))?.emit(
      { ev: 'update', rating: ratingA } as UserEvent,
    );
    this.hub.peek(userChannel(b.id))?.emit(
      { ev: 'update', rating: ratingB } as UserEvent,
    );
  }
}

const summarize = (match: MatchState): MatchSummary => ({
  id: match.id,
  players: match.players,
});

/** A fair coin, from the CSPRNG rather than `Math.random`. */
const coinFlip = (): boolean => (crypto.getRandomValues(new Uint8Array(1))[0] & 1) === 1;

const base64ToBytes = (text: string): Uint8Array => {
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
};

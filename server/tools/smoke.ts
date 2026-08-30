/**
 * End-to-end smoke test: a real process, real WebSockets, a real file on disk.
 *
 * The unit and integration suites drive the dispatcher directly, which is the right way
 * to test the rules but proves nothing about the socket, the upgrade, the JSON on the
 * wire or the database file. This runs the whole thing the way a browser would.
 *
 *   deno task smoke
 */

import {
  createIdentity,
  identifyWith,
  type Identity,
  type ServerMessage,
} from '@gok/shared';
import { formatMove, Game } from '@gok/engine';

import { start } from '../main.ts';

const VARIANT = {
  radius: 4,
  formation: 'monarchy' as const,
  spawnsAvailable: 12,
  timeInitialMs: 300_000,
  timeIncrementMs: 5_000,
  stakes: 1,
};

let failures = 0;
const check = (label: string, ok: boolean, detail = ''): void => {
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
};

/** A browser, more or less. */
class Peer {
  readonly seen: ServerMessage[] = [];
  userId = '';

  private constructor(private readonly socket: WebSocket, readonly identity: Identity) {}

  static async connect(url: string, identity?: Identity): Promise<Peer> {
    const socket = new WebSocket(url);
    const peer = new Peer(socket, identity ?? await createIdentity());

    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve(), { once: true });
      socket.addEventListener('error', () => reject(new Error('socket error')), {
        once: true,
      });
    });
    socket.addEventListener('message', (e) => peer.seen.push(JSON.parse(e.data)));
    return peer;
  }

  send(message: unknown): void {
    this.socket.send(JSON.stringify(message));
  }

  /** Wait for a message matching `want`, or give up. */
  async expect<T extends ServerMessage>(
    want: (m: ServerMessage) => m is T,
    timeoutMs = 3000,
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.seen.find(want);
      if (found) return found;
      if (Date.now() > deadline) {
        throw new Error(`timed out; saw ${JSON.stringify(this.seen.map((m) => m.t))}`);
      }
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  async handshake(): Promise<string> {
    const challenge = await this.expect((m): m is ServerMessage & { nonce: string } =>
      m.t === 'challenge'
    );
    this.send(await identifyWith(this.identity, challenge.nonce));
    const welcome = await this.expect((m): m is ServerMessage & { userId: string } =>
      m.t === 'welcome'
    );
    this.userId = welcome.userId;
    return welcome.userId;
  }

  events(channel: string): Array<{ ev: string } & Record<string, unknown>> {
    return this.seen
      .filter((m) => m.t === 'ev' && m.ch === channel)
      .map((m) => (m as { e: { ev: string } & Record<string, unknown> }).e);
  }

  close(): void {
    this.socket.close();
  }
}

const settle = () => new Promise((r) => setTimeout(r, 120));

async function main(): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: 'gok-smoke-' });
  const dbPath = `${dir}/smoke.db`;
  const port = 8790 + Math.floor(Math.random() * 200);
  const url = `ws://127.0.0.1:${port}/ws`;

  console.log(`\nsmoke test on :${port}, db ${dbPath}\n`);
  let server = start(dbPath, port);

  try {
    // --- the HTTP surface --------------------------------------------------
    const health = await (await fetch(`http://127.0.0.1:${port}/api/health`)).json();
    check('health endpoint answers', health.ok === true);
    check('and the engine is wired in', health.boards?.[2]?.cells === 61, `radius 4`);

    // --- the handshake -----------------------------------------------------
    const alice = await Peer.connect(url);
    const bob = await Peer.connect(url);
    const aliceId = await alice.handshake();
    const bobId = await bob.handshake();
    check('two clients complete the handshake', !!aliceId && !!bobId);
    check('and are different users', aliceId !== bobId);

    // A replayed handshake, on a fresh socket, must not work.
    const replay = await Peer.connect(url);
    const captured = alice.seen.find((m) => m.t === 'challenge') as { nonce: string };
    replay.send(await identifyWith(alice.identity, captured.nonce));
    await settle();
    check(
      'a captured handshake is refused on a new socket',
      replay.seen.some((m) => m.t === 'err' && m.code === 'auth'),
    );
    replay.close();

    // --- a game ------------------------------------------------------------
    alice.send({ t: 'sub', ch: 'lobby' });
    bob.send({ t: 'sub', ch: 'lobby' });
    await settle();

    alice.send({ t: 'challenge', variant: VARIANT });
    await settle();
    const posted = bob.events('lobby').find((e) => e.ev === 'challenge');
    const challengeId = (posted?.challenge as { id: string }).id;
    check('a challenge reaches the lobby', !!challengeId);

    bob.send({ t: 'accept', id: challengeId });
    await settle();
    const started = alice.events('lobby').find((e) => e.ev === 'matchStarted');
    const matchId = (started?.match as { id: string }).id;
    check('accepting starts a match', !!matchId);
    check(
      'and the acceptor is subscribed to it',
      bob.seen.some((m) => m.t === 'reset' && m.ch === `match-${matchId}`),
      matchId,
    );

    alice.send({ t: 'sub', ch: `match-${matchId}` });
    await settle();

    const state = server.app.match(matchId)!;
    const seat = (i: number) => [alice, bob].find((p) => p.userId === state.players[i])!;
    const game = new Game(VARIANT);

    for (let ply = 0; ply < 6; ply++) {
      const move = game.legalMoves().find((m) =>
        m.type !== 'pass' && m.type !== 'resign'
      )!;
      const san = formatMove(game.position, move);
      seat(ply % 2).send({ t: 'move', matchId, san });
      game.play(move);
      await settle();
    }
    check(
      'six moves are played and recorded',
      server.app.match(matchId)!.moves.length === 6,
    );
    check(
      'and both clients saw every one',
      [alice, bob].every((p) =>
        p.events(`match-${matchId}`).filter((e) => e.ev === 'move').length === 6
      ),
    );

    // --- what a stranger cannot do -----------------------------------------
    const mallory = await Peer.connect(url);
    await mallory.handshake();
    mallory.send({ t: 'move', matchId, san: 'f6-g6' });
    mallory.send({ t: 'chat', matchId, text: 'hello' });
    await settle();
    check(
      'a stranger can neither move nor chat in a match',
      mallory.seen.filter((m) => m.t === 'err' && m.code === 'forbidden').length === 2,
    );
    mallory.close();

    alice.close();
    bob.close();
    await settle();

    // --- a restart ---------------------------------------------------------
    await server.shutdown();
    server = start(dbPath, port);

    const restored = server.app.match(matchId);
    check('the match survives a restart', restored?.moves.length === 6);
    check('with its clocks intact', restored?.status === 'playing');

    const back = await Peer.connect(url, alice.identity);
    const backId = await back.handshake();
    check('and the same key is the same account', backId === aliceId);
    back.close();

    // --- the origin allowlist ----------------------------------------------
    //
    // Only meaningful once the client and the server are on different hosts, which is
    // exactly when it is hardest to test by hand: a browser will not let you forge an
    // `Origin`, so the only place this gets exercised is here.
    await server.shutdown();
    const guarded = 8990 + Math.floor(Math.random() * 200);
    server = start(dbPath, guarded, '127.0.0.1', ['https://gameofkings.io']);
    const guardedUrl = `http://127.0.0.1:${guarded}/ws`;

    const upgradeAs = async (origin: string | undefined) => {
      const headers: Record<string, string> = {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
      };
      if (origin !== undefined) headers.origin = origin;
      const response = await fetch(guardedUrl, { headers });
      await response.body?.cancel();
      return response.status;
    };

    check(
      'a listed origin is let through',
      await upgradeAs('https://gameofkings.io') === 101,
    );
    check(
      'an unlisted origin is refused',
      await upgradeAs('https://evil.example') === 403,
    );
    check('and so is an opaque one', await upgradeAs('null') === 403);
    check(
      'a client with no Origin at all still connects',
      await upgradeAs(undefined) === 101,
    );
  } finally {
    await server.shutdown();
    await Deno.remove(dir, { recursive: true });
  }

  console.log(failures === 0 ? '\nall good\n' : `\n${failures} check(s) failed\n`);
  if (failures > 0) Deno.exit(1);
}

if (import.meta.main) await main();

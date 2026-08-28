/**
 * The reconnect behaviour, which is where the 2023 client failed silently.
 *
 * A fake transport and a fake clock, so a reconnect is a function call rather than a
 * wait, and every packet the client sends can be inspected.
 */

import { assertEquals, assertNotEquals } from '@std/assert';

import { ProtocolClient, type Transport, type TransportHandlers } from './client.ts';
import { createIdentity } from './identity.ts';
import { EMPTY_LOBBY, reduceLobby } from './rooms.ts';
import type { LobbyState } from './wire.ts';
import type { ServerMessage } from './protocol.ts';

class FakeClock {
  private time = 1_000_000;
  private handle = 1;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();

  now = (): number => this.time;
  schedule = (fn: () => void, ms: number): number => {
    const id = this.handle++;
    this.timers.set(id, { at: this.time + Math.max(0, ms), fn });
    return id;
  };
  cancel = (handle: number): void => {
    this.timers.delete(handle);
  };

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
}

/** One socket's worth of fake wire. */
class FakeSocket implements Transport {
  readonly sent: Array<Record<string, unknown>> = [];
  closedByClient = false;

  constructor(private readonly handlers: TransportHandlers) {}

  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }

  close(): void {
    this.closedByClient = true;
  }

  open(): void {
    this.handlers.onOpen();
  }

  deliver(message: ServerMessage): void {
    this.handlers.onMessage(JSON.stringify(message));
  }

  drop(): void {
    this.handlers.onClose();
  }

  types(): string[] {
    return this.sent.map((m) => String(m.t));
  }

  subscribedChannels(): string[] {
    return this.sent.filter((m) => m.t === 'sub').map((m) => String(m.ch));
  }
}

/** A client wired to a fake network, plus the sockets it has opened. */
async function harness() {
  const clock = new FakeClock();
  const sockets: FakeSocket[] = [];
  const identity = await createIdentity();

  const statuses: string[] = [];
  const errors: Array<{ code: string }> = [];

  const client = new ProtocolClient({
    identity,
    connect: (handlers) => {
      const socket = new FakeSocket(handlers);
      sockets.push(socket);
      return socket;
    },
    now: clock.now,
    schedule: clock.schedule,
    cancel: clock.cancel,
    onStatus: (s) => statuses.push(s),
    onError: (e) => errors.push(e),
  });

  /** Bring the newest socket all the way to `ready`. */
  const handshake = async () => {
    const socket = sockets[sockets.length - 1];
    socket.open();
    socket.deliver({
      t: 'challenge',
      nonce: `nonce-${sockets.length}`,
      protocol: 1,
      serverTime: clock.now(),
    });
    // Signing is a real asynchronous crypto call, so let the event loop turn rather
    // than guessing at a number of microtasks.
    await new Promise((resolve) => setTimeout(resolve, 0));
    socket.deliver({
      t: 'welcome',
      userId: 'u1',
      username: 'Alice',
      serverTime: clock.now(),
    });
    return socket;
  };

  return {
    clock,
    sockets,
    client,
    statuses,
    errors,
    handshake,
    latest: () => sockets[sockets.length - 1],
  };
}

const lobbyReset = (seq: number, state: Partial<LobbyState> = {}): ServerMessage => ({
  t: 'reset',
  ch: 'lobby',
  seq,
  state: { ...EMPTY_LOBBY, ...state },
});

Deno.test('the handshake signs the nonce the server sent', async () => {
  const h = await harness();
  h.client.open();
  const socket = await h.handshake();

  const identify = socket.sent.find((m) => m.t === 'identify');
  assertNotEquals(identify, undefined, 'the client must answer the challenge');
  assertEquals(typeof identify!.signature, 'string');
  assertEquals(h.client.status, 'ready');
  assertEquals(h.client.userId, 'u1');
});

Deno.test('a reconnect re-subscribes every channel', async () => {
  // The 2023 bug, exactly. Its client reconnected the socket and never re-subscribed,
  // so a board that had been live simply stopped updating, with nothing to show for it.
  const h = await harness();
  h.client.open();
  await h.handshake();

  const seen: Array<LobbyState | undefined> = [];
  h.client.subscribe<LobbyState, never>(
    'lobby',
    reduceLobby,
    (state) => seen.push(state),
  );
  h.client.subscribe<LobbyState, never>('match-abc', reduceLobby, () => {});

  assertEquals(h.latest().subscribedChannels(), ['lobby', 'match-abc']);
  h.latest().deliver(lobbyReset(4, { users: ['u1'] }));
  assertEquals(seen[seen.length - 1]?.users, ['u1']);

  // The network drops.
  h.latest().drop();
  assertEquals(h.client.status, 'connecting');

  h.clock.advance(1000);
  await h.handshake();

  assertEquals(h.sockets.length, 2, 'a second socket should have been opened');
  assertEquals(
    h.latest().subscribedChannels(),
    ['lobby', 'match-abc'],
    'both channels must be subscribed again on the new socket',
  );
});

Deno.test('state is marked stale while disconnected, not thrown away', async () => {
  // A frozen board that still looks live is worse than a visible reconnect.
  const h = await harness();
  h.client.open();
  await h.handshake();

  const seen: Array<{ users: readonly string[] | undefined; stale: boolean }> = [];
  h.client.subscribe<LobbyState, never>(
    'lobby',
    reduceLobby,
    (state, stale) => seen.push({ users: state?.users, stale }),
  );

  h.latest().deliver(lobbyReset(1, { users: ['u1'] }));
  assertEquals(seen[seen.length - 1], { users: ['u1'], stale: false });

  h.latest().drop();
  assertEquals(
    seen[seen.length - 1],
    { users: ['u1'], stale: true },
    'the last known state stays, flagged',
  );
});

Deno.test('a gap in the sequence triggers a resync rather than a wrong state', async () => {
  const h = await harness();
  h.client.open();
  await h.handshake();

  const seen: Array<{ users: readonly string[]; stale: boolean }> = [];
  h.client.subscribe<LobbyState, never>('lobby', reduceLobby, (state, stale) => {
    if (state) seen.push({ users: state.users, stale });
  });

  h.latest().deliver(lobbyReset(1));
  h.latest().deliver({ t: 'ev', ch: 'lobby', seq: 2, e: { ev: 'join', userId: 'a' } });
  assertEquals(seen[seen.length - 1], { users: ['a'], stale: false });

  h.latest().sent.length = 0;
  // seq 3 never arrives.
  h.latest().deliver({ t: 'ev', ch: 'lobby', seq: 4, e: { ev: 'join', userId: 'c' } });

  assertEquals(
    seen[seen.length - 1],
    { users: ['a'], stale: true },
    'the skipped event must not be applied',
  );
  assertEquals(h.latest().subscribedChannels(), ['lobby'], 'and a resync is requested');

  // The fresh reset puts it right.
  h.latest().deliver(lobbyReset(9, { users: ['a', 'b', 'c'] }));
  assertEquals(seen[seen.length - 1], { users: ['a', 'b', 'c'], stale: false });
});

Deno.test('packets sent before the handshake finishes are not lost', async () => {
  const h = await harness();
  h.client.open();

  h.client.send({ t: 'challenge', variant: undefined as never });
  h.client.send({ t: 'ping', at: 1 });

  const socket = await h.handshake();
  assertEquals(
    socket.types().filter((t) => t === 'challenge' || t === 'ping'),
    ['challenge', 'ping'],
    'queued in order, after the handshake',
  );
});

Deno.test('several watchers of one channel share a single subscription', async () => {
  const h = await harness();
  h.client.open();
  await h.handshake();

  const a: unknown[] = [];
  const b: unknown[] = [];
  const stopA = h.client.subscribe<LobbyState, never>(
    'lobby',
    reduceLobby,
    (s) => a.push(s),
  );
  const stopB = h.client.subscribe<LobbyState, never>(
    'lobby',
    reduceLobby,
    (s) => b.push(s),
  );

  assertEquals(h.latest().subscribedChannels(), ['lobby'], 'subscribed once');

  h.latest().deliver(lobbyReset(1, { users: ['u1'] }));
  assertEquals((a[a.length - 1] as LobbyState).users, ['u1']);
  assertEquals((b[b.length - 1] as LobbyState).users, ['u1']);

  stopA();
  assertEquals(
    h.latest().types().includes('unsub'),
    false,
    'one watcher leaving must not unsubscribe the other',
  );

  stopB();
  assertEquals(h.latest().types().includes('unsub'), true, 'the last one does');
});

Deno.test('a socket that stops answering is replaced', async () => {
  // TCP can take minutes to notice a dead peer. A heartbeat notices in ten seconds.
  const h = await harness();
  h.client.open();
  await h.handshake();
  assertEquals(h.sockets.length, 1);

  h.clock.advance(26_000);
  assertEquals(h.latest().types().includes('ping'), true, 'it should have pinged');

  h.clock.advance(11_000);
  assertEquals(h.sockets[0].closedByClient, true, 'the dead socket is closed');

  h.clock.advance(1000);
  assertEquals(h.sockets.length, 2, 'and replaced');
});

Deno.test('a pong keeps the connection alive', async () => {
  const h = await harness();
  h.client.open();
  await h.handshake();

  // Just past each beat, so the ping goes out but its deadline has not yet expired —
  // which is exactly the window a live connection answers in.
  for (let beat = 0; beat < 5; beat++) {
    h.clock.advance(25_100);
    h.latest().deliver({ t: 'pong', at: 0, serverTime: h.clock.now() });
  }

  assertEquals(h.latest().types().filter((t) => t === 'ping').length, 5, 'five beats');
  assertEquals(h.sockets.length, 1, 'a healthy socket should never be replaced');
});

Deno.test('reconnection backs off instead of hammering the server', async () => {
  const h = await harness();
  h.client.open();
  await h.handshake();

  const opened = () => h.sockets.length;
  h.latest().drop();

  // The first retry is quick, so a blip recovers immediately.
  h.clock.advance(300);
  assertEquals(opened(), 2);

  // Subsequent failures wait longer each time rather than spinning.
  h.latest().drop();
  h.clock.advance(300);
  assertEquals(opened(), 2, 'the second retry waits longer than the first');
  h.clock.advance(400);
  assertEquals(opened(), 3);
});

Deno.test('closing stops everything', async () => {
  const h = await harness();
  h.client.open();
  await h.handshake();
  h.client.close();

  assertEquals(h.client.status, 'offline');
  h.clock.advance(120_000);
  assertEquals(h.sockets.length, 1, 'a closed client must not reconnect');
});

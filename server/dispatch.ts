/**
 * Routing: parse a packet, check it is allowed, and hand it to the application with the
 * actor taken from the connection.
 *
 * The shape of this file is the point. Every handler's first argument is
 * `connection.userId`, and the parsed message is the second — so a handler cannot use a
 * client-supplied identity even by accident, because the parsed type has no field for
 * one (see `shared/protocol.ts`).
 *
 * Order of checks, for every packet: parseable, within the rate limit, authenticated,
 * then permitted. An unauthenticated socket can do exactly two things — say hello and
 * answer the challenge.
 */

import {
  type ClientMessage,
  ClientMessageSchema,
  type ErrorCode,
  matchChannel,
} from '@gok/shared';

import type { GameServer } from './app.ts';
import { hashPassword, verifyIdentity, verifyPassword } from './auth.ts';
import type { Connection } from './connection.ts';
import type { LimitName } from './ratelimit.ts';
import type { Store } from './store.ts';

/** Which budget each message draws on. */
const LIMIT_FOR: Record<ClientMessage['t'], LimitName> = {
  identify: 'auth',
  register: 'auth',
  login: 'auth',
  sub: 'subscribe',
  unsub: 'subscribe',
  setName: 'rename',
  challenge: 'challenge',
  unchallenge: 'challenge',
  accept: 'challenge',
  move: 'move',
  chat: 'chat',
  ping: 'packet',
};

/** The only things a socket may say before it has proved who it is. */
const PRE_AUTH: ReadonlySet<ClientMessage['t']> = new Set(['identify', 'ping']);

const FAILURE_CODES: Record<string, ErrorCode> = {
  notFound: 'notFound',
  forbidden: 'forbidden',
  illegal: 'illegal',
  taken: 'taken',
  auth: 'auth',
  finished: 'illegal',
};

export interface Dispatcher {
  handle(connection: Connection, raw: string): Promise<void>;
  close(connection: Connection): void;
}

export function makeDispatcher(
  app: GameServer,
  store: Store,
  now = () => Date.now(),
): Dispatcher {
  async function handle(conn: Connection, raw: string): Promise<void> {
    if (raw.length > 8192) {
      conn.fail('protocol', 'packet too large');
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      conn.fail('protocol', 'not JSON');
      return;
    }

    const result = ClientMessageSchema.safeParse(parsed);
    if (!result.success) {
      conn.fail('protocol', result.error.issues[0]?.message ?? 'malformed packet');
      return;
    }
    const msg = result.data;
    const at = now();

    // The backstop budget first, then the one for this kind of message.
    if (!conn.allow('packet', at) || !conn.allow(LIMIT_FOR[msg.t], at)) {
      conn.fail('rateLimit', 'slow down');
      return;
    }

    if (!conn.authenticated && !PRE_AUTH.has(msg.t)) {
      conn.fail('unauthenticated', 'identify first');
      return;
    }

    await route(conn, msg);
  }

  async function route(conn: Connection, msg: ClientMessage): Promise<void> {
    switch (msg.t) {
      case 'ping':
        conn.send({ t: 'pong', at: msg.at, serverTime: now() });
        return;

      case 'identify': {
        if (conn.authenticated) {
          conn.fail('protocol', 'already identified');
          return;
        }
        const key = await verifyIdentity(
          conn.challenge,
          msg.publicKey,
          msg.signature,
          now(),
        );
        if (!key) {
          conn.fail('auth', 'signature did not verify');
          return;
        }
        const user = await app.userForKey(msg.publicKey);
        conn.authenticate(user.id, msg.publicKey);
        app.connected(user.id);
        conn.send({
          t: 'welcome',
          userId: user.id,
          username: user.username,
          serverTime: now(),
        });
        return;
      }

      case 'register': {
        const outcome = app.register(
          actor(conn),
          msg.username,
          await hashPassword(msg.password),
        );
        if (!outcome.ok) {
          conn.fail(FAILURE_CODES[outcome.error], `could not register: ${outcome.error}`);
          return;
        }
        conn.send({
          t: 'welcome',
          userId: outcome.value.id,
          username: outcome.value.username,
          serverTime: now(),
        });
        return;
      }

      case 'login': {
        const target = store.userByUsername(msg.username);
        const hash = target && store.passwordHash(target.id);
        // Verify even when there is no such account, so that a wrong username and a
        // wrong password take the same time and are indistinguishable from outside.
        const good = await verifyPassword(msg.password, hash ?? NO_SUCH_USER_HASH);
        if (!target || !hash || !good) {
          conn.fail('auth', 'wrong username or password');
          return;
        }

        const previous = actor(conn);
        const adopted = app.adoptAccount(target.id, conn.publicKey!);
        if (!adopted) {
          conn.fail('notFound', 'no such account');
          return;
        }

        // Presence follows the identity, not the socket.
        if (previous !== adopted.id) {
          app.disconnected(previous);
          conn.rebind(adopted.id);
          app.connected(adopted.id);
        }
        conn.send({
          t: 'welcome',
          userId: adopted.id,
          username: adopted.username,
          serverTime: now(),
        });
        return;
      }

      case 'sub': {
        const outcome = app.subscribe(conn, msg.ch);
        if (!outcome.ok) {
          conn.fail('notFound', `no such channel: ${msg.ch}`);
          return;
        }
        conn.channels.add(msg.ch);
        return;
      }

      case 'unsub':
        conn.channels.delete(msg.ch);
        app.unsubscribe(conn, msg.ch);
        return;

      case 'setName':
        report(conn, app.setUsername(actor(conn), msg.username));
        return;

      case 'challenge':
        report(conn, app.createChallenge(actor(conn), msg.variant));
        return;

      case 'unchallenge':
        report(conn, app.retractChallenge(actor(conn), msg.id));
        return;

      case 'accept': {
        const outcome = app.acceptChallenge(actor(conn), msg.id);
        if (!outcome.ok) {
          conn.fail(FAILURE_CODES[outcome.error], `could not accept: ${outcome.error}`);
          return;
        }
        // Whoever accepts is definitionally interested in the match, so subscribe them
        // to it rather than making them learn its id from the lobby and ask again.
        const channel = matchChannel(outcome.value.id);
        app.subscribe(conn, channel);
        conn.channels.add(channel);
        return;
      }

      case 'move':
        report(conn, app.playMove(actor(conn), msg.matchId, msg.san));
        return;

      case 'chat':
        report(conn, app.postChat(actor(conn), msg.matchId, msg.text));
        return;
    }
  }

  function close(conn: Connection): void {
    conn.closed = true;
    for (const channel of conn.channels) app.unsubscribe(conn, channel);
    conn.channels.clear();
    if (conn.userId) app.disconnected(conn.userId);
  }

  return { handle, close };
}

/**
 * The actor for a packet, which is always the connection's. Never a parameter, never a
 * field, never derived from anything the client sent.
 */
function actor(conn: Connection): string {
  const id = conn.userId;
  if (id === undefined) {
    throw new Error('unreachable: unauthenticated packet reached a handler');
  }
  return id;
}

function report(conn: Connection, outcome: { ok: boolean; error?: string }): void {
  if (!outcome.ok && outcome.error) {
    conn.fail(FAILURE_CODES[outcome.error] ?? 'protocol', outcome.error);
  }
}

/**
 * A real PBKDF2 hash of a value nobody knows, used when the username does not exist so
 * that the failure path does the same work as the success path.
 */
const NO_SUCH_USER_HASH =
  'pbkdf2$sha256$210000$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

/**
 * One WebSocket, and everything the server knows about it.
 *
 * The identity lives here and only here. In 2023 `Connection` had a `getUserId()` that
 * threw when unset, but dispatchers were free to ignore it and read a user id out of the
 * packet instead — and several did. The fix is not vigilance, it is that the actor is a
 * property of this object and there is nowhere else to get one.
 */

import type { ErrorCode, ServerMessage } from '@gok/shared';

import { type Challenge, newChallenge } from './auth.ts';
import type { Sink } from './hub.ts';
import { Limiter, type LimitName } from './ratelimit.ts';

let nextConnectionId = 1;

export class Connection implements Sink {
  readonly id = `c${nextConnectionId++}`;
  readonly limiter = new Limiter();
  readonly challenge: Challenge;

  /** Set once the handshake succeeds, and never read from a payload. */
  private actor: string | undefined;
  /** The verified public key this socket authenticated with. */
  private key: string | undefined;

  readonly channels = new Set<string>();
  closed = false;

  /**
   * Packets are handled one at a time, in arrival order.
   *
   * Handling is asynchronous — verifying a signature and deriving a password key both
   * take real time — and a WebSocket delivers messages faster than that. Without a queue
   * a move sent immediately after `identify` would be processed while the handshake was
   * still in flight and rejected as unauthenticated, and two moves could land out of
   * order. The socket guarantees ordering; this preserves it.
   */
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly transmit: (data: string) => void, now = Date.now()) {
    this.challenge = newChallenge(now);
  }

  get userId(): string | undefined {
    return this.actor;
  }

  get publicKey(): string | undefined {
    return this.key;
  }

  get authenticated(): boolean {
    return this.actor !== undefined;
  }

  /** Bind the connection to a user. Called only after a signature has been verified. */
  authenticate(userId: string, publicKey: string): void {
    this.actor = userId;
    this.key = publicKey;
  }

  /** Move an authenticated connection onto a different account, after a password login. */
  rebind(userId: string): void {
    this.actor = userId;
  }

  allow(limit: LimitName, now = Date.now()): boolean {
    return this.limiter.allow(limit, now);
  }

  send(message: ServerMessage): void {
    if (this.closed) return;
    this.transmit(JSON.stringify(message));
  }

  fail(code: ErrorCode, message: string): void {
    this.send({ t: 'err', code, message });
  }

  /** Run `work` after everything already queued for this connection has finished. */
  enqueue(work: () => Promise<void>): Promise<void> {
    this.queue = this.queue.then(work, work).catch((err) => {
      console.error(`connection ${this.id}:`, err);
    });
    return this.queue;
  }
}

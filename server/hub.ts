/**
 * Rooms: a piece of shared state, the connections watching it, and a sequence number.
 *
 * The 2023 version of this was a module-level `Map` that only ever grew. Every match
 * ever played, every user who ever connected, stayed resident for the life of the
 * process — which is one more reason that build restarted itself on a timer.
 *
 * Here a room is evicted once nothing is watching it and it is not pinned, and is
 * rebuilt from the database the next time somebody asks. A live match pins itself,
 * because its clock is running whether or not anyone is looking.
 *
 * The sequence number is what makes reconnection safe. A client that misses an event —
 * because its socket dropped, or because the room was evicted and rebuilt — sees a gap
 * and resubscribes instead of applying an event to a state that never received the one
 * before it.
 */

import type { ServerMessage } from '@gok/shared';

export interface Sink {
  readonly id: string;
  send(message: ServerMessage): void;
}

/** How long a room with no subscribers is kept before being dropped. */
export const ROOM_TTL_MS = 5 * 60_000;

export class Room<S, E> {
  private current: S;
  private sequence = 0;
  private readonly subscribers = new Set<Sink>();
  private emptySince: number;

  /** While true the room is never evicted, however few people are watching. */
  pinned = false;

  constructor(
    readonly name: string,
    initial: S,
    private readonly reduce: (state: S, event: E) => S,
    now = Date.now(),
  ) {
    this.current = initial;
    this.emptySince = now;
  }

  get state(): S {
    return this.current;
  }

  get seq(): number {
    return this.sequence;
  }

  get size(): number {
    return this.subscribers.size;
  }

  /**
   * Apply an event and tell everyone watching. The server's own copy goes through the
   * same reducer the clients will run, so there is no second code path to disagree.
   */
  emit(event: E): S {
    this.current = this.reduce(this.current, event);
    this.sequence++;
    const message: ServerMessage = {
      t: 'ev',
      ch: this.name,
      seq: this.sequence,
      e: event,
    };
    for (const sink of this.subscribers) sink.send(message);
    return this.current;
  }

  /** Replace the state outright, without an event. Used only when rebuilding. */
  reset(state: S): void {
    this.current = state;
  }

  subscribe(sink: Sink): void {
    this.subscribers.add(sink);
    sink.send({ t: 'reset', ch: this.name, seq: this.sequence, state: this.current });
  }

  unsubscribe(sink: Sink, now = Date.now()): void {
    this.subscribers.delete(sink);
    if (this.subscribers.size === 0) this.emptySince = now;
  }

  evictable(now: number): boolean {
    return !this.pinned && this.subscribers.size === 0 &&
      now - this.emptySince > ROOM_TTL_MS;
  }
}

// deno-lint-ignore no-explicit-any -- a hub holds rooms of every shape at once.
export type AnyRoom = Room<any, any>;

export class Hub {
  private readonly rooms = new Map<string, AnyRoom>();

  /** The room, if it is currently resident. */
  peek(name: string): AnyRoom | undefined {
    return this.rooms.get(name);
  }

  /**
   * The room, building it if it is not resident. `build` returns `undefined` for a
   * subject that does not exist — an unknown match id, say — and nothing is cached.
   */
  get(name: string, build: () => AnyRoom | undefined): AnyRoom | undefined {
    const existing = this.rooms.get(name);
    if (existing) return existing;

    const room = build();
    if (room) this.rooms.set(name, room);
    return room;
  }

  drop(name: string): void {
    this.rooms.delete(name);
  }

  /** Remove every room nothing is watching. Returns how many went. */
  sweep(now = Date.now()): number {
    let dropped = 0;
    for (const [name, room] of this.rooms) {
      if (room.evictable(now)) {
        this.rooms.delete(name);
        dropped++;
      }
    }
    return dropped;
  }

  get size(): number {
    return this.rooms.size;
  }

  /** Every resident room, for the health endpoint. */
  names(): string[] {
    return [...this.rooms.keys()];
  }
}

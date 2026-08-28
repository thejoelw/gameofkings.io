/**
 * Everything that touches SQLite, and nothing that does not.
 *
 * The interface is deliberately narrow and boring: no query builder, no ORM, no way for
 * a caller to hand it SQL. The rest of the server talks to it in terms of users and
 * matches, which means the schema can change without anything above this file noticing,
 * and it can be swapped for a fake in a test.
 *
 * Note what is *not* here: challenges. A challenge is an offer to play right now and
 * dies with the connection that made it, so persisting one would only ever resurrect a
 * game nobody is waiting for.
 */

import type { MatchStatus, PlayerIndex, Variant } from '@gok/engine';
import {
  type ChatLine,
  INITIAL_RATING,
  type MatchState,
  type PlayedMove,
  type Rating,
  type UserState,
} from '@gok/shared';

import { computeClocks } from './clock.ts';
import type { Database } from './db.ts';

export interface UserRecord extends UserState {
  readonly createdAt: number;
  readonly hasPassword: boolean;
}

export interface NewMatch {
  readonly id: string;
  readonly variant: Variant;
  readonly players: readonly [string, string];
  readonly startedAt: number;
}

interface UserRow {
  id: string;
  username: string;
  password_hash: string | null;
  rating_mean: number;
  rating_rd: number;
  rating_vol: number;
  created_at: number;
}

interface MatchRow {
  id: string;
  variant: string;
  player0: string;
  player1: string;
  started_at: number;
  status: string;
  winner: number | null;
}

const toUser = (row: UserRow): UserRecord => ({
  id: row.id,
  username: row.username,
  rating: { mean: row.rating_mean, rd: row.rating_rd, vol: row.rating_vol },
  registered: row.password_hash !== null,
  hasPassword: row.password_hash !== null,
  createdAt: row.created_at,
});

/** Usernames are compared case-insensitively so `Joel` and `joel` are the same name. */
const usernameKey = (username: string): string => username.trim().toLowerCase();

export class Store {
  constructor(private readonly db: Database) {}

  // --- users --------------------------------------------------------------

  userById(id: string): UserRecord | undefined {
    const row = this.db.prepare('select * from users where id = ?').get(id) as
      | UserRow
      | undefined;
    return row && toUser(row);
  }

  userByKey(publicKey: string): UserRecord | undefined {
    const row = this.db
      .prepare(
        'select u.* from users u join user_keys k on k.user_id = u.id where k.public_key = ?',
      )
      .get(publicKey) as UserRow | undefined;
    return row && toUser(row);
  }

  userByUsername(username: string): UserRecord | undefined {
    const row = this.db
      .prepare('select * from users where username_key = ?')
      .get(usernameKey(username)) as UserRow | undefined;
    return row && toUser(row);
  }

  /** The stored hash, or `undefined` for a guest. Never leaves this module's callers. */
  passwordHash(userId: string): string | undefined {
    const row = this.db.prepare('select password_hash from users where id = ?').get(
      userId,
    ) as
      | { password_hash: string | null }
      | undefined;
    return row?.password_hash ?? undefined;
  }

  /**
   * Create a user and bind a key to them, atomically. Returns `undefined` if the name is
   * taken, so the caller can pick another rather than crashing on a constraint.
   */
  createUser(
    id: string,
    username: string,
    publicKey: string,
    now: number,
  ): UserRecord | undefined {
    const tx = () => {
      this.db
        .prepare(
          `insert into users
             (id, username, username_key, password_hash,
              rating_mean, rating_rd, rating_vol, created_at, seen_at)
           values (?, ?, ?, null, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          username,
          usernameKey(username),
          INITIAL_RATING.mean,
          INITIAL_RATING.rd,
          INITIAL_RATING.vol,
          now,
          now,
        );
      this.db
        .prepare(
          'insert into user_keys (public_key, user_id, created_at) values (?, ?, ?)',
        )
        .run(publicKey, id, now);
    };

    try {
      this.transaction(tx);
    } catch {
      return undefined;
    }
    return this.userById(id);
  }

  /**
   * Point a device's key at an account: from now on, this key means this user.
   *
   * It re-points rather than ignoring an existing binding, because every device that
   * has ever connected already has a key bound to the guest account it was given on
   * first sight. Logging in with a password is precisely the request to stop being that
   * guest — without the upsert, the next connection from the same browser would silently
   * revert to it.
   *
   * Only ever called for the key the calling connection has itself proved ownership of,
   * so this cannot move somebody else's device.
   */
  linkKey(publicKey: string, userId: string, now: number): void {
    this.db
      .prepare(
        `insert into user_keys (public_key, user_id, created_at) values (?, ?, ?)
           on conflict(public_key)
           do update set user_id = excluded.user_id, created_at = excluded.created_at`,
      )
      .run(publicKey, userId, now);
  }

  /** Returns false when the name is already in use by someone else. */
  setUsername(userId: string, username: string): boolean {
    try {
      this.db
        .prepare('update users set username = ?, username_key = ? where id = ?')
        .run(username, usernameKey(username), userId);
      return true;
    } catch {
      return false;
    }
  }

  setPassword(userId: string, passwordHash: string): void {
    this.db.prepare('update users set password_hash = ? where id = ?').run(
      passwordHash,
      userId,
    );
  }

  setRating(userId: string, rating: Rating): void {
    this.db
      .prepare(
        'update users set rating_mean = ?, rating_rd = ?, rating_vol = ? where id = ?',
      )
      .run(rating.mean, rating.rd, rating.vol, userId);
  }

  touchUser(userId: string, now: number): void {
    this.db.prepare('update users set seen_at = ? where id = ?').run(now, userId);
  }

  // --- matches ------------------------------------------------------------

  createMatch(match: NewMatch): void {
    this.db
      .prepare(
        `insert into matches (id, variant, player0, player1, started_at, status, winner, ended_at)
         values (?, ?, ?, ?, ?, 'playing', null, null)`,
      )
      .run(
        match.id,
        JSON.stringify(match.variant),
        match.players[0],
        match.players[1],
        match.startedAt,
      );
  }

  /**
   * Append a move at a known ply. The primary key on `(match_id, ply)` is what makes
   * this safe: two moves racing for the same ply cannot both land, so the database
   * enforces move ordering rather than trusting the caller to.
   */
  appendMove(matchId: string, ply: number, move: PlayedMove): void {
    this.db
      .prepare('insert into moves (match_id, ply, san, at) values (?, ?, ?, ?)')
      .run(matchId, ply, move.san, move.at);
  }

  finishMatch(
    matchId: string,
    status: MatchStatus,
    winner: PlayerIndex | null,
    endedAt: number,
  ): void {
    this.db
      .prepare('update matches set status = ?, winner = ?, ended_at = ? where id = ?')
      .run(status, winner, endedAt, matchId);
  }

  appendChat(matchId: string, line: ChatLine): void {
    this.db
      .prepare(
        'insert into chat (id, match_id, user_id, body, at) values (?, ?, ?, ?, ?)',
      )
      .run(line.id, matchId, line.userId, line.text, line.at);
  }

  matchById(id: string): MatchState | undefined {
    const row = this.db.prepare('select * from matches where id = ?').get(id) as
      | MatchRow
      | undefined;
    return row && this.hydrate(row);
  }

  /** Every match still marked playing. Called once, at boot, to rebuild the world. */
  liveMatches(): MatchState[] {
    const rows = this.db
      .prepare("select * from matches where status = 'playing' order by started_at")
      .all() as unknown as MatchRow[];
    return rows.map((row) => this.hydrate(row));
  }

  recentMatchIds(limit: number): string[] {
    const rows = this.db
      .prepare(
        `select id from matches
          where ended_at is not null and status <> 'aborted'
          order by ended_at desc limit ?`,
      )
      .all(limit) as unknown as Array<{ id: string }>;
    return rows.map((r) => r.id);
  }

  // --- plumbing -----------------------------------------------------------

  /** Run `body` in a transaction, rolling back if it throws. */
  transaction<T>(body: () => T): T {
    this.db.exec('begin');
    try {
      const result = body();
      this.db.exec('commit');
      return result;
    } catch (err) {
      this.db.exec('rollback');
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }

  private hydrate(row: MatchRow): MatchState {
    const variant = JSON.parse(row.variant) as Variant;

    const moves = (this.db
      .prepare('select san, at from moves where match_id = ? order by ply')
      .all(row.id) as unknown as Array<{ san: string; at: number }>)
      .map((m): PlayedMove => ({ san: m.san, at: m.at }));

    const chat = (this.db
      .prepare('select id, user_id, body, at from chat where match_id = ? order by at')
      .all(row.id) as unknown as Array<
        { id: string; user_id: string; body: string; at: number }
      >)
      .map((c): ChatLine => ({ id: c.id, userId: c.user_id, text: c.body, at: c.at }));

    // The clocks are not columns. They are a function of the move timestamps, so a
    // restart recomputes them exactly rather than restoring a stale snapshot.
    const { clocks, turnStartedAt } = computeClocks(variant, moves, row.started_at);

    return {
      id: row.id,
      variant,
      players: [row.player0, row.player1],
      moves,
      startedAt: row.started_at,
      turnStartedAt,
      clocks,
      status: row.status as MatchStatus,
      winner: row.winner as PlayerIndex | null,
      chat,
    };
  }
}

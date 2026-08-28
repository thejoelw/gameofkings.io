/**
 * The durable shapes: what a match, a user and the lobby look like on the wire and in
 * the database.
 *
 * Two rules govern everything here.
 *
 * **Moves travel as notation, never as cell indices.** A cell index is a property of one
 * particular board ordering; a name like `f6` is derived from coordinates and survives a
 * re-indexing of the board. Anything durable — the wire, the move table, a shared game
 * link — uses the name.
 *
 * **A match's position is derived, never transmitted.** The move log is the source of
 * truth; both sides replay it through the engine. The 2023 build shipped the board
 * contents in every match payload *and* applied an incremental reducer to them, so the
 * two could disagree and there was no way to tell which was right. Replaying is cheap
 * now — the whole log of a long game costs less than a millisecond.
 */

import type { MatchStatus, PlayerIndex, Variant } from '@gok/engine';

/** Glicko-2 rating. `rd` is the deviation, `vol` the volatility. */
export interface Rating {
  readonly mean: number;
  readonly rd: number;
  readonly vol: number;
}

export const INITIAL_RATING: Rating = { mean: 1500, rd: 350, vol: 0.06 };

/** The public projection of a user. Password hashes and keys never appear here. */
export interface UserState {
  readonly id: string;
  readonly username: string;
  readonly rating: Rating;
  /** Whether the account can be recovered with a password on another device. */
  readonly registered: boolean;
}

export interface Challenge {
  readonly id: string;
  readonly challengerId: string;
  readonly variant: Variant;
  readonly createdAt: number;
}

/** Just enough of a match to list it: who is playing, and where to find it. */
export interface MatchSummary {
  readonly id: string;
  readonly players: readonly [string, string];
}

export interface LobbyState {
  /** User ids currently connected. Details come from each user's own channel. */
  readonly users: readonly string[];
  readonly challenges: readonly Challenge[];
  readonly live: readonly MatchSummary[];
  readonly recent: readonly MatchSummary[];
}

/** One played move: its notation, and the server clock reading when it landed. */
export interface PlayedMove {
  readonly san: string;
  readonly at: number;
}

export interface ChatLine {
  readonly id: string;
  readonly userId: string;
  readonly text: string;
  readonly at: number;
}

/**
 * A match as both sides see it.
 *
 * `clocks` is what each player had left when the current turn began, and
 * `turnStartedAt` is when it began — so a client renders a live clock as
 * `clocks[toMove] - (now - turnStartedAt)` without reimplementing the increment rule.
 * Both are computed by the server alone (see `server/clock.ts`).
 */
export interface MatchState {
  readonly id: string;
  readonly variant: Variant;
  /** User ids, indexed by `PlayerIndex`. */
  readonly players: readonly [string, string];
  readonly moves: readonly PlayedMove[];
  readonly startedAt: number;
  readonly turnStartedAt: number;
  readonly clocks: readonly [number, number];
  readonly status: MatchStatus;
  readonly winner: PlayerIndex | null;
  readonly chat: readonly ChatLine[];
}

/** The player to move, derived from the log — even ply is player 0. */
export const playerToMove = (match: MatchState): PlayerIndex =>
  (match.moves.length % 2) as PlayerIndex;

/** Which side of a match a user is on, or `-1` if they are only watching. */
export const seatOf = (match: MatchState, userId: string): number =>
  match.players.indexOf(userId);

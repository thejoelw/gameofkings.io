/**
 * Self-play, for measuring a *ruleset* rather than for playing a game.
 *
 * The point of this module is comparison: run it, change one rule, run it again, and
 * diff. That only means anything if the two runs differ solely because of the rule, so
 * everything here is deterministic given a seed — searches are node-limited rather than
 * clock-limited (`SearchOptions.maxNodes` exists precisely for this), evaluation noise
 * is off, and openings come from a seeded walk rather than from wall-clock jitter.
 *
 * Games are recorded as their move log and nothing else, and every position this module
 * hands back is replayed from that log. A game record carrying a parallel list of
 * positions would be a second copy of something already derivable, which is the mistake
 * the match store is built to avoid.
 */

import {
  clonePosition,
  type FastPosition,
  Game,
  initialPosition,
  type MatchStatus,
  type Move,
  type PlayerIndex,
  type Variant,
} from '@gok/engine';

import { repetitionHistory, search, type SearchOptions } from '../search.ts';
import { TranspositionTable } from '../search.ts';

/**
 * xorshift32.
 *
 * `Math.random` would make a report unreproducible, and a report you cannot re-run is
 * no use for deciding whether a rule change did something.
 */
export function rng(seed: number): () => number {
  let s = seed | 0 || 0x9e3779b9;
  return () => {
    s ^= s << 13;
    s |= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s |= 0;
    return (s >>> 0) / 4294967296;
  };
}

/**
 * A game that ran to the ply cap without ending.
 *
 * Kept distinct from `drawn` rather than folded into it: a ruleset that cannot finish a
 * game is telling you something specific, and it would be invisible if unfinished games
 * were silently scored as draws in the same bucket as agreed ones.
 */
export type HarnessStatus = MatchStatus | 'unfinished';

/**
 * An opening, as the moves that reach it.
 *
 * Self-play from a single starting position gives one game per pair of settings, played
 * over and over. A book of short random walks decorrelates the games so that a win rate
 * over N of them means something — the standard trick from engine testing, for the same
 * reason.
 */
export interface Opening {
  readonly index: number;
  readonly moves: readonly Move[];
}

export interface OpeningBookOptions {
  readonly count: number;
  /** Plies of random walk. Long enough to diverge, short enough to stay sane. */
  readonly plies: number;
  readonly seed: number;
}

/**
 * Random openings that are still live positions.
 *
 * Passing is excluded from the walk. It is a legal move (RULES.md §7) but a book full
 * of openings that got there by passing would be measuring the endgame of a game nobody
 * played, and two passes in a row would end the game before it started.
 */
export function openingBook(variant: Variant, opts: OpeningBookOptions): Opening[] {
  const next = rng(opts.seed);
  const book: Opening[] = [];

  let attempts = 0;
  while (book.length < opts.count && attempts < opts.count * 20) {
    attempts++;
    const game = new Game(variant);
    const moves: Move[] = [];
    let ok = true;

    for (let ply = 0; ply < opts.plies; ply++) {
      const legal = game.legalMoves().filter((m) => m.type !== 'pass');
      if (legal.length === 0 || game.isOver) {
        ok = false;
        break;
      }
      const move = legal[Math.floor(next() * legal.length) % legal.length];
      game.play(move);
      moves.push(move);
    }

    if (ok && !game.isOver) book.push({ index: book.length, moves });
  }

  if (book.length < opts.count) {
    throw new Error(
      `Opening book: only ${book.length}/${opts.count} walks of ${opts.plies} plies ` +
        `survived. The ruleset may be ending games in the opening.`,
    );
  }
  return book;
}

/** How one side thinks. Node-limited, so the same run twice gives the same games. */
export interface Side {
  readonly label: string;
  readonly maxNodes: number;
}

export interface GameRecord {
  readonly opening: number;
  /** Which side sat in which seat: `seats[0]` is the label of player 0. */
  readonly seats: readonly [string, string];
  readonly status: HarnessStatus;
  readonly winner?: PlayerIndex;
  /** The whole game, opening included. A position is replayed from this, never stored. */
  readonly log: readonly Move[];
  readonly openingPlies: number;
}

export interface PlayOptions {
  /** Give up after this many plies and report `unfinished`. */
  readonly maxPlies: number;
}

/**
 * Play one game from an opening, with a seat assignment.
 *
 * Each side gets its own transposition table, kept across its moves the way `BotPlayer`
 * keeps one — a search that started from an empty table every move is not the player
 * anybody would face.
 */
export function playGame(
  variant: Variant,
  opening: Opening,
  seats: readonly [Side, Side],
  opts: PlayOptions,
): GameRecord {
  const game = new Game(variant);
  for (const move of opening.moves) game.play(move);

  const start = initialPosition(variant);
  const tables = [new TranspositionTable(), new TranspositionTable()];

  while (!game.isOver && game.log.length < opts.maxPlies) {
    const seat = game.position.playerToMove;
    const options: SearchOptions = {
      maxNodes: seats[seat].maxNodes,
      budgetMs: Infinity,
      maxDepth: 48,
      noise: 0,
      table: tables[seat],
      history: repetitionHistory(start, game.log),
    };
    game.play(search(game.position, options).move);
  }

  return {
    opening: opening.index,
    seats: [seats[0].label, seats[1].label],
    status: game.isOver ? game.status : 'unfinished',
    winner: game.winner,
    log: [...game.log],
    openingPlies: opening.moves.length,
  };
}

/**
 * A match between two sides: every opening played twice, once with each seat assignment.
 *
 * The colour swap is not optional. Without it a first-player advantage — which is one of
 * the things being measured — leaks straight into the strength comparison and makes the
 * depth ladder read high or low depending on which side got the bigger budget.
 */
export function playMatch(
  variant: Variant,
  book: readonly Opening[],
  a: Side,
  b: Side,
  opts: PlayOptions,
): GameRecord[] {
  const games: GameRecord[] = [];
  for (const opening of book) {
    games.push(playGame(variant, opening, [a, b], opts));
    games.push(playGame(variant, opening, [b, a], opts));
  }
  return games;
}

/**
 * Every position a game passed through, replayed from its log.
 *
 * `from` skips the opening plies, which are random and so not positions any player would
 * have chosen; `stride` thins what is left, because consecutive positions in one game are
 * far too alike to count as independent samples.
 */
export function replayPositions(
  variant: Variant,
  record: GameRecord,
  from: number,
  stride: number,
): FastPosition[] {
  const game = new Game(variant);
  const out: FastPosition[] = [];

  for (let i = 0; i < record.log.length; i++) {
    if (game.isOver) break;
    if (i >= from && (i - from) % stride === 0) out.push(clonePosition(game.position));
    game.play(record.log[i]);
  }
  return out;
}

/**
 * What makes a ruleset good, reduced to numbers.
 *
 * Three groups, and they are not interchangeable:
 *
 *   1. **Guardrails** — branching factor, capture density, how often a bow is even live.
 *      These say whether a change is *affordable* and whether it is *reachable*. They are
 *      not quality: a bigger tree is a cost. Arimaa's branching factor is some five
 *      hundred times chess's and nobody thinks it is five hundred times the game.
 *
 *   2. **Health** — draw rate, game length, first-player advantage. Cheap, and a change
 *      that wrecks any of them is disqualified regardless of how deep it looks.
 *
 *   3. **Depth** — the two that actually answer the question.
 *
 *      `eloPerDoubling` asks whether thinking longer keeps paying. A shallow game's curve
 *      goes flat almost at once; a deep one keeps yielding. This is the closest thing to
 *      an operational definition of depth that does not require a human to play it.
 *
 *      The insight profile asks the sharper question: are there moves that are hard to
 *      see but *findable*? For each position it walks a depth ladder and records two
 *      different depths — the depth at which the eventual best move stops looking bad
 *      (`visibleDepth`) and the depth at which it becomes the choice (`settleDepth`).
 *      Their difference is the interesting number. A move that looks plausible for
 *      several plies before it becomes best is a move a human can find by feel; a move
 *      that looks bad right up to the ply where it wins is a computer move, and losing
 *      to one feels arbitrary. Same depth, opposite experience.
 *
 * A warning about (3): it measures depth *as seen by `bot/eval.ts`*. Break the evaluation
 * and the game will look deeper, because search has more to fix. Any conclusion drawn
 * here should be re-run against a deliberately weak evaluation; if the curve moves the
 * same way under both, it is the rules, and if it only moves under one, it is the eval.
 */

import {
  distance,
  type FastPosition,
  generateLegalMoves,
  hasBow,
  isCheckmate,
  makeMove,
  MOVE_STEP,
  moveFrom,
  MoveList,
  moveTo,
  moveType,
  ownerOf,
  unmakeMove,
} from '@gok/engine';

import { MATE, search, TranspositionTable } from '../search.ts';
import type { GameRecord } from './selfplay.ts';

// ---------------------------------------------------------------------------
// Guardrails
// ---------------------------------------------------------------------------

export interface PositionStats {
  /** Legal moves for the side to move — perft depth 1, position by position. */
  readonly branching: number;
  readonly captures: number;
  /** Moves that travel more than one cell, i.e. a bow fired (RULES.md §4). */
  readonly glides: number;
  /** Live `(cell, direction)` bows for the side to move. */
  readonly bows: number;
}

export function positionStats(pos: FastPosition): PositionStats {
  const list = new MoveList();
  generateLegalMoves(pos, list);

  let captures = 0;
  let glides = 0;
  for (let i = 0; i < list.length; i++) {
    const move = list.at(i);
    if (moveType(move) !== MOVE_STEP) continue;
    const from = moveFrom(move);
    const to = moveTo(move);
    if (pos.cells[to] !== 0) captures++;
    if (distance(pos.board.hexAt(from), pos.board.hexAt(to)) > 1) glides++;
  }

  // Counted over the side to move only, so it is comparable between positions
  // regardless of whose turn it is.
  const me = pos.playerToMove;
  let bows = 0;
  for (let cell = 0; cell < pos.cells.length; cell++) {
    const piece = pos.cells[cell];
    if (piece === 0 || ownerOf(piece) !== me) continue;
    for (let dir = 0; dir < 6; dir++) if (hasBow(pos, cell, dir, me)) bows++;
  }

  return { branching: list.length, captures, glides, bows };
}

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

export interface MatchSummary {
  readonly games: number;
  /** Score for the side labelled `subject`, counting a draw as a half. */
  readonly score: number;
  readonly wins: number;
  readonly draws: number;
  readonly losses: number;
  readonly elo: number;
  /** Half-width of a 95% interval on `elo`. */
  readonly margin: number;
}

const eloOf = (score: number): number => -400 * Math.log10(1 / score - 1);

/**
 * Elo for `subject` over a set of games.
 *
 * A clean sweep has no finite Elo, so the score is nudged off the rail by half a game.
 * That understates a total rout, which is the right direction to be wrong in — it never
 * turns a small sample into a large claim.
 */
export function summarise(games: readonly GameRecord[], subject: string): MatchSummary {
  const scores: number[] = [];
  let wins = 0, draws = 0, losses = 0;

  for (const game of games) {
    const seat = game.seats[0] === subject ? 0 : 1;
    if (game.winner === undefined) {
      draws++;
      scores.push(0.5);
    } else if (game.winner === seat) {
      wins++;
      scores.push(1);
    } else {
      losses++;
      scores.push(0);
    }
  }

  const n = scores.length;
  if (n === 0) return { games: 0, score: 0.5, wins, draws, losses, elo: 0, margin: 0 };

  const raw = scores.reduce((a, b) => a + b, 0) / n;
  const score = Math.min(1 - 0.5 / n, Math.max(0.5 / n, raw));

  const variance = scores.reduce((a, s) => a + (s - raw) ** 2, 0) / Math.max(1, n - 1);
  const se = Math.sqrt(variance / n);
  // d(elo)/d(score), so the interval on the score becomes an interval on the Elo.
  const slope = 400 / (Math.LN10 * score * (1 - score));

  return {
    games: n,
    score: raw,
    wins,
    draws,
    losses,
    elo: eloOf(score),
    margin: 1.96 * se * slope,
  };
}

export interface HealthSummary {
  readonly games: number;
  readonly decisiveRate: number;
  readonly drawRate: number;
  readonly repetitionRate: number;
  readonly unfinishedRate: number;
  /** Player 0's score. Far from 0.5 means the game is unbalanced, not deep. */
  readonly firstPlayerScore: number;
  readonly meanPlies: number;
  readonly medianPlies: number;
}

export function health(games: readonly GameRecord[]): HealthSummary {
  const n = Math.max(1, games.length);
  const plies = games.map((g) => g.log.length).sort((a, b) => a - b);
  const count = (p: (g: GameRecord) => boolean) => games.filter(p).length / n;

  let first = 0;
  for (const game of games) {
    first += game.winner === undefined ? 0.5 : game.winner === 0 ? 1 : 0;
  }

  return {
    games: games.length,
    decisiveRate: count((g) => g.winner !== undefined),
    drawRate: count((g) => g.status === 'drawn'),
    repetitionRate: count((g) => g.status === 'repetition'),
    unfinishedRate: count((g) => g.status === 'unfinished'),
    firstPlayerScore: first / n,
    meanPlies: plies.reduce((a, b) => a + b, 0) / n,
    medianPlies: plies[Math.floor(plies.length / 2)] ?? 0,
  };
}

// ---------------------------------------------------------------------------
// Depth: the insight profile
// ---------------------------------------------------------------------------

export interface InsightConfig {
  /**
   * Shallowest rung, and the stand-in for "the obvious move".
   *
   * Worth being clear about what this models. A depth-2 search still runs quiescence,
   * so it sees every capture sequence to its end — it is not a blind glance, it is a
   * player who checks all the captures and stops. That makes `swing` a measure of
   * insight *beyond* counting material, which is the interesting quantity, and it is
   * why the swings are far smaller than a chess player's intuition would predict.
   */
  readonly minDepth: number;
  /** Deepest rung. The move found here is taken as the truth. */
  readonly maxDepth: number;
  /** Centipawns within which the best move counts as no longer looking bad. */
  readonly tolerance: number;
  /** A position counts as offering an insight only past this depth... */
  readonly insightDepth: number;
  /**
   * ...and only if the obvious move costs at least this much.
   *
   * Set from the observed distribution rather than from taste: over a corpus of
   * monarchy r4 self-play the median swing is single-digit centipawns and the 90th
   * percentile is around 75, so a chess-flavoured threshold of 100 classifies almost
   * nothing. Any threshold is arbitrary, which is why `swingP50/75/90` are reported
   * beside the rate — those need no threshold and are the numbers to trust when two
   * rulesets disagree.
   */
  readonly insightSwing: number;
  /** Mate scores would swamp every average, so scores are clamped to this. */
  readonly clamp: number;
  readonly nodeCap: number;
}

export const DEFAULT_INSIGHT: InsightConfig = {
  minDepth: 2,
  maxDepth: 7,
  tolerance: 50,
  insightDepth: 4,
  insightSwing: 25,
  clamp: 2000,
  nodeCap: 4_000_000,
};

export interface InsightRecord {
  /** Depth at which the best move becomes, and stays, the search's choice. */
  readonly settleDepth: number;
  /** Depth at which the best move first stops looking worse than the obvious one. */
  readonly visibleDepth: number;
  /** `settleDepth - visibleDepth`. Zero is a cliff; positive is a ramp. */
  readonly ramp: number;
  /** Centipawns the obvious move gives up, measured at full depth. */
  readonly swing: number;
  readonly branching: number;
}

/**
 * One position's insight profile.
 *
 * Each rung is an independent search with a cleared table: a rung is meant to stand for
 * "what a player who looks this far ahead would play", and letting rung 6 read rung 5's
 * table would make it a different, better player than that.
 */
export function insightProfile(
  pos: FastPosition,
  cfg: InsightConfig,
  table: TranspositionTable,
): InsightRecord | null {
  const list = new MoveList();
  generateLegalMoves(pos, list);
  // Nothing to be insightful about when there is no choice to make.
  if (list.length < 2) return null;

  const clamp = (x: number) => Math.max(-cfg.clamp, Math.min(cfg.clamp, x));

  const ladder: { move: number; score: number }[] = [];
  for (let d = cfg.minDepth; d <= cfg.maxDepth; d++) {
    table.clear();
    const r = search(pos, {
      maxDepth: d,
      budgetMs: Infinity,
      noise: 0,
      maxNodes: cfg.nodeCap,
      table,
    });
    ladder.push({ move: r.packed, score: clamp(r.score) });
  }

  const depthOf = (i: number) => cfg.minDepth + i;
  const last = ladder.length - 1;
  const best = ladder[last].move;

  // Walk back from the deepest rung while the choice is unchanged.
  let settleIndex = last;
  while (settleIndex > 0 && ladder[settleIndex - 1].move === best) settleIndex--;

  // What the best move is worth at each depth, so "when did it stop looking bad" can be
  // asked separately from "when did it win". Both are needed: only their gap separates a
  // move a human could grow to like from one that appears out of nowhere.
  let visibleIndex = last;
  for (let i = 0; i < ladder.length; i++) {
    const value = valueOfMove(pos, best, depthOf(i), cfg, table);
    if (value === null) continue;
    if (ladder[i].score - clamp(value) <= cfg.tolerance) {
      visibleIndex = i;
      break;
    }
  }

  const naive = ladder[0].move;
  let swing = 0;
  if (naive !== best) {
    const value = valueOfMove(pos, naive, cfg.maxDepth, cfg, table);
    if (value !== null) swing = ladder[last].score - clamp(value);
  }

  return {
    settleDepth: depthOf(settleIndex),
    visibleDepth: depthOf(visibleIndex),
    ramp: Math.max(0, depthOf(settleIndex) - depthOf(visibleIndex)),
    swing: Math.max(0, swing),
    branching: list.length,
  };
}

/**
 * What `move` is worth to the mover, searched to `depth`.
 *
 * Forcing the move and searching the reply is the only honest way to price it. Reading
 * the root score of a search that chose something else prices the *other* move.
 */
function valueOfMove(
  pos: FastPosition,
  move: number,
  depth: number,
  cfg: InsightConfig,
  table: TranspositionTable,
): number | null {
  const undo = makeMove(pos, move);
  try {
    // The reply position being checkmate means the move wins outright; there is no
    // search to run, and `search` on a position with no moves has no move to report.
    if (isCheckmate(pos)) return MATE;
    if (depth <= 1) return null;

    table.clear();
    const r = search(pos, {
      maxDepth: depth - 1,
      budgetMs: Infinity,
      noise: 0,
      maxNodes: cfg.nodeCap,
      table,
    });
    return -r.score;
  } finally {
    unmakeMove(pos, move, undo);
  }
}

export interface InsightSummary {
  readonly positions: number;
  /** Positions where the obvious move is wrong, and wrong by enough to matter. */
  readonly insightRate: number;
  /** Of those, the fraction that gave no warning: `ramp === 0`. Lower is fairer. */
  readonly cliffRate: number;
  readonly meanSettleDepth: number;
  /** Mean ramp over insights — few samples, so noisy. */
  readonly meanRamp: number;
  readonly medianSwing: number;
  readonly meanBranching: number;
  /**
   * Threshold-free companions to the rates above, over *every* profiled position.
   *
   * `insightRate` and `cliffRate` depend on where two arbitrary lines are drawn, and a
   * rule change can move a rate without moving the distribution simply by shuffling
   * positions across a threshold. These cannot do that, so where the two disagree,
   * believe these.
   */
  readonly swingP50: number;
  readonly swingP75: number;
  readonly swingP90: number;
  /** Positions where more depth changed the choice at all. */
  readonly changedRate: number;
  /** Mean ramp over those. Many more samples than `meanRamp`, so steadier. */
  readonly changedRamp: number;
}

const quantile = (xs: number[], p: number): number => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
};

const median = (xs: number[]): number => quantile(xs, 0.5);

const mean = (xs: number[]): number =>
  xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;

export function summariseInsight(
  records: readonly InsightRecord[],
  cfg: InsightConfig,
): InsightSummary {
  const insights = records.filter(
    (r) => r.settleDepth >= cfg.insightDepth && r.swing >= cfg.insightSwing,
  );
  const cliffs = insights.filter((r) => r.ramp === 0);
  const changed = records.filter((r) => r.settleDepth > cfg.minDepth);
  const swings = records.map((r) => r.swing);

  return {
    positions: records.length,
    insightRate: records.length === 0 ? 0 : insights.length / records.length,
    cliffRate: insights.length === 0 ? 0 : cliffs.length / insights.length,
    meanSettleDepth: mean(records.map((r) => r.settleDepth)),
    meanRamp: mean(insights.map((r) => r.ramp)),
    medianSwing: median(insights.map((r) => r.swing)),
    meanBranching: mean(records.map((r) => r.branching)),
    swingP50: quantile(swings, 0.5),
    swingP75: quantile(swings, 0.75),
    swingP90: quantile(swings, 0.9),
    changedRate: records.length === 0 ? 0 : changed.length / records.length,
    changedRamp: mean(changed.map((r) => r.ramp)),
  };
}

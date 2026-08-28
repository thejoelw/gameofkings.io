/**
 * Iterative-deepening alpha-beta.
 *
 * The shape is conventional and deliberately so — negamax, a transposition table, killer
 * and history move ordering, a quiescence search over captures. What is specific to this
 * game is where those pieces meet the rules:
 *
 *   - A position's identity includes both players' remaining spawns (RULES.md §8.1), so
 *     the table is keyed on a hash that includes them. Leave them out and the table
 *     answers with a line that was only available when someone still had pawns in hand.
 *
 *   - `pass` is a legal move (§8) and two in a row end the game as a draw. The search has
 *     to know that, or it will treat passing as free and shuffle its way to a drawn game
 *     it was winning.
 *
 *   - Checkmate is "no legal moves" (§6), which the generator already reports by coming
 *     back empty. There is no separate mate detector to keep in step with the rules.
 *
 * The whole thing is synchronous and allocation-free once warmed up, because it runs in a
 * Web Worker where the only thing that matters is how much it gets through before the
 * budget runs out.
 */

import {
  clonePosition,
  type FastPosition,
  generateLegalMoves,
  isKing,
  makeMove,
  MAX_MOVES,
  type Move,
  MOVE_PASS,
  MOVE_SPAWN,
  MOVE_STEP,
  moveFrom,
  MoveList,
  moveTo,
  moveType,
  packFromMove,
  unmakeMove,
  unpackMove,
} from '@gok/engine';

import { DEFAULT_WEIGHTS, evaluate, type Weights } from './eval.ts';
import { hashInto, xorMove } from './zobrist.ts';

/** A forced win, before the ply adjustment that makes the shorter mate preferred. */
export const MATE = 30_000;

/**
 * "No move yet".
 *
 * Not zero: a pass packs to type 0 from cell 0 to cell 0, which *is* zero, so zero is a
 * perfectly good move and cannot double as the empty value.
 */
const NO_MOVE = -1;

/** Anything at least this large is a mate score rather than an evaluation. */
export const MATE_THRESHOLD = MATE - 1000;

/** Deepest the search will go, including quiescence. */
const MAX_PLY = 64;

const TT_BITS = 18;
const TT_SIZE = 1 << TT_BITS;
const TT_MASK = TT_SIZE - 1;

const EXACT = 0;
const LOWER = 1;
const UPPER = 2;

/** How often to look at the clock. Frequent enough to be responsive, rare enough to be free. */
const CLOCK_INTERVAL = 2048;

/**
 * The transposition table.
 *
 * Kept by the caller across moves rather than rebuilt per search: most of what the bot
 * learns while choosing one move is still true when choosing the next, and throwing it
 * away costs roughly a ply of depth for nothing.
 *
 * Always-replace, because depth-preferred schemes need an age field to avoid filling with
 * entries from a game that finished ten minutes ago, and this table is small enough that
 * the simpler policy loses very little.
 */
export class TranspositionTable {
  private readonly verify = new Int32Array(TT_SIZE);
  private readonly move = new Int32Array(TT_SIZE);
  private readonly score = new Int32Array(TT_SIZE);
  /** Depth in the low byte, flag above it, and a bit marking the slot as used. */
  private readonly meta = new Int32Array(TT_SIZE);

  clear(): void {
    this.meta.fill(0);
  }

  store(
    lo: number,
    hi: number,
    depth: number,
    flag: number,
    score: number,
    move: number,
  ) {
    const i = lo & TT_MASK;
    this.verify[i] = hi;
    this.move[i] = move;
    this.score[i] = score;
    this.meta[i] = 1 | (depth << 1) | (flag << 9);
  }

  /** `-1` when there is nothing here for this position. */
  probeIndex(lo: number, hi: number): number {
    const i = lo & TT_MASK;
    return (this.meta[i] & 1) !== 0 && this.verify[i] === hi ? i : -1;
  }

  depthAt = (i: number): number => (this.meta[i] >> 1) & 0xff;
  flagAt = (i: number): number => (this.meta[i] >> 9) & 0b11;
  scoreAt = (i: number): number => this.score[i];
  moveAt = (i: number): number => this.move[i];
}

export interface SearchOptions {
  /** Wall-clock budget in milliseconds. The last completed iteration is what is used. */
  readonly budgetMs?: number;
  readonly maxDepth?: number;
  /**
   * A node ceiling, for tests that want a search which does the same thing every run on
   * every machine. Wall-clock budgets cannot promise that and should not be asked to.
   */
  readonly maxNodes?: number;
  /** Centipawns of noise added at the leaves, deterministic per position. */
  readonly noise?: number;
  readonly weights?: Weights;
  /**
   * Positions already reached in this game, as a map from hash-low to hash-high. Reaching
   * one again inside the search is scored as a draw.
   */
  readonly history?: ReadonlyMap<number, number>;
  readonly table?: TranspositionTable;
  readonly now?: () => number;
}

export interface SearchResult {
  readonly move: Move;
  readonly packed: number;
  /** Centipawns, from the searching player's point of view. */
  readonly score: number;
  /** The depth of the last iteration that finished. */
  readonly depth: number;
  readonly nodes: number;
  readonly elapsedMs: number;
  /** The line the search expects, starting with `move`. */
  readonly pv: Move[];
  /** True when the bot can force a win, or knows it is being forced. */
  readonly mate: boolean;
}

const now = (): number => Date.now();

/**
 * Positions reached over a game, ready to hand to `SearchOptions.history`.
 *
 * Replays the log rather than asking the caller to keep a parallel record, which is the
 * same reasoning as the match store: the log is the source of truth and a second copy of
 * anything derived from it is a bug waiting to happen.
 */
export function repetitionHistory(
  start: FastPosition,
  moves: readonly Move[],
): Map<number, number> {
  // A copy, because a function that answers a question about a game should not leave the
  // caller's position somewhere else when it returns.
  const pos = clonePosition(start);
  const seen = new Map<number, number>();
  const hash = new Int32Array(2);

  hashInto(pos, hash);
  seen.set(hash[0], hash[1]);

  for (const move of moves) {
    if (move.type === 'resign') break;
    const packed = packFromMove(move);
    xorMove(pos, packed, hash);
    makeMove(pos, packed);
    seen.set(hash[0], hash[1]);
  }

  return seen;
}

class Searcher {
  private readonly hash = new Int32Array(2);
  private readonly lists: MoveList[] = [];
  private readonly order: Int32Array[] = [];
  private readonly pathLo = new Int32Array(MAX_PLY);
  private readonly pathHi = new Int32Array(MAX_PLY);
  /** Two killer moves per ply — quiet moves that caused a cutoff at the same depth. */
  private readonly killers = new Int32Array(MAX_PLY * 2);
  private readonly historyScore: Int32Array;
  private readonly pv: Int32Array;
  private readonly pvLength = new Int32Array(MAX_PLY);

  private nodes = 0;
  private deadline = Infinity;
  private aborted = false;
  /** The root's best move this iteration. `NO_MOVE` because a pass packs to zero. */
  private rootBest = NO_MOVE;

  constructor(
    private readonly pos: FastPosition,
    private readonly table: TranspositionTable,
    private readonly weights: Weights,
    private readonly noise: number,
    private readonly maxNodes: number,
    private readonly gameHistory: ReadonlyMap<number, number>,
    private readonly clock: () => number,
  ) {
    for (let i = 0; i < MAX_PLY; i++) {
      this.lists.push(new MoveList());
      this.order.push(new Int32Array(MAX_MOVES));
    }
    const cells = pos.cells.length;
    this.historyScore = new Int32Array(cells * cells);
    this.pv = new Int32Array(MAX_PLY * MAX_PLY);
    hashInto(pos, this.hash);
  }

  run(maxDepth: number, budgetMs: number): SearchResult {
    const started = this.clock();
    this.deadline = budgetMs === Infinity ? Infinity : started + budgetMs;

    let best = NO_MOVE;
    let bestScore = 0;
    let reached = 0;
    let line: number[] = [];

    for (let depth = 1; depth <= maxDepth; depth++) {
      this.rootBest = NO_MOVE;
      const score = this.negamax(depth, 0, -MATE, MATE, false);
      // A cut-off iteration searched some moves and not others, so its "best" is not
      // comparable with the last complete one. Keep what finished.
      if (this.aborted) break;

      best = this.rootBest;
      bestScore = score;
      reached = depth;
      line = this.pvLength[0] > 0
        ? Array.from(this.pv.subarray(0, this.pvLength[0]))
        : [best];

      // A forced mate is the end of what searching can tell you.
      if (Math.abs(score) >= MATE_THRESHOLD) break;
    }

    // Only when the very first iteration was cut off — take whatever is legal rather than
    // returning nothing, because a bot that fails to move is worse than one that moves badly.
    if (best === NO_MOVE) {
      const list = this.lists[0];
      generateLegalMoves(this.pos, list);
      best = list.length > 0 ? list.at(0) : packFromMove({ type: 'pass' });
      line = [best];
    }

    return {
      move: unpackMove(best),
      packed: best,
      score: bestScore,
      depth: reached,
      nodes: this.nodes,
      elapsedMs: this.clock() - started,
      pv: line.map(unpackMove),
      mate: Math.abs(bestScore) >= MATE_THRESHOLD,
    };
  }

  private outOfTime(): boolean {
    if (this.aborted) return true;
    this.nodes++;
    if (this.nodes >= this.maxNodes) {
      this.aborted = true;
      return true;
    }
    if (this.nodes % CLOCK_INTERVAL === 0 && this.clock() >= this.deadline) {
      this.aborted = true;
      return true;
    }
    return false;
  }

  /**
   * Whether this position has already been reached — in the game before the search
   * started, or higher up the line being searched now.
   *
   * A single repetition is scored as a draw rather than waiting for the third occurrence
   * the rules require (§8.1). That is the standard trade and the right one here: a line
   * that repeats once will repeat again if both sides are content, so treating it as a
   * draw immediately is usually true and always cheap.
   */
  private isRepetition(ply: number): boolean {
    const lo = this.hash[0];
    const hi = this.hash[1];
    for (let i = 0; i < ply; i++) {
      if (this.pathLo[i] === lo && this.pathHi[i] === hi) return true;
    }
    return this.gameHistory.get(lo) === hi;
  }

  /** The evaluation of a leaf, with whatever noise this difficulty asks for. */
  private leaf(): number {
    const score = evaluate(this.pos, this.weights);
    if (this.noise === 0) return score;

    // Derived from the position's own hash, so the same position is always worth the same
    // thing inside one search. Noise that varied per visit would make the table lie and
    // the search unstable, which shows up as a bot that changes its mind for no reason.
    let h = (this.hash[0] ^ Math.imul(this.hash[1], 0x9e3779b1)) | 0;
    h ^= h >>> 15;
    h = Math.imul(h, 0x85ebca6b);
    h ^= h >>> 13;
    return score + ((h >>> 0) % (2 * this.noise + 1)) - this.noise;
  }

  private negamax(
    depth: number,
    ply: number,
    alpha: number,
    beta: number,
    prevWasPass: boolean,
  ): number {
    if (this.outOfTime()) return 0;

    this.pvLength[ply] = 0;

    if (ply > 0 && this.isRepetition(ply)) return 0;
    if (ply >= MAX_PLY - 1) return this.leaf();

    const lo = this.hash[0];
    const hi = this.hash[1];
    const alphaIn = alpha;

    let ttMove = 0;
    const slot = this.table.probeIndex(lo, hi);
    if (slot >= 0) {
      ttMove = this.table.moveAt(slot);
      if (ply > 0 && this.table.depthAt(slot) >= depth) {
        const stored = fromMateDistance(this.table.scoreAt(slot), ply);
        const flag = this.table.flagAt(slot);
        if (
          flag === EXACT ||
          (flag === LOWER && stored >= beta) ||
          (flag === UPPER && stored <= alpha)
        ) {
          return stored;
        }
      }
    }

    if (depth <= 0) return this.quiesce(ply, alpha, beta);

    const list = this.lists[ply];
    generateLegalMoves(this.pos, list);

    // The generator coming back empty *is* checkmate (§6): there is no move that leaves
    // the mover with a king. Preferring the shortest mate is what the ply term does.
    if (list.length === 0) return -MATE + ply;

    this.scoreMoves(list, ply, ttMove);

    this.pathLo[ply] = lo;
    this.pathHi[ply] = hi;

    let best = -MATE - 1;
    let bestMove = 0;

    for (let i = 0; i < list.length; i++) {
      const move = this.pick(list, ply, i);
      const pass = moveType(move) === MOVE_PASS;

      let score: number;
      if (pass && prevWasPass) {
        // Two passes in a row is a draw offered and accepted (§8).
        score = 0;
      } else {
        xorMove(this.pos, move, this.hash);
        const undo = makeMove(this.pos, move);
        score = -this.negamax(depth - 1, ply + 1, -beta, -alpha, pass);
        unmakeMove(this.pos, move, undo);
        xorMove(this.pos, move, this.hash);
      }

      if (this.aborted) return 0;

      if (score > best) {
        best = score;
        bestMove = move;
        if (ply === 0) this.rootBest = move;
        if (score > alpha) {
          alpha = score;
          this.recordPv(ply, move);
        }
      }

      if (alpha >= beta) {
        if (!isCapture(this.pos, move)) this.remember(move, ply, depth);
        break;
      }
    }

    const flag = best <= alphaIn ? UPPER : best >= beta ? LOWER : EXACT;
    this.table.store(lo, hi, depth, flag, toMateDistance(best, ply), bestMove);
    return best;
  }

  /**
   * Captures only, until the position stops changing hands.
   *
   * Without this the bot happily plays a move whose refutation is one ply past the
   * horizon — hanging a piece and calling the position equal because the search stopped
   * before the recapture. Bows make that worse than usual, since a capture can arrive from
   * five cells away.
   */
  private quiesce(ply: number, alpha: number, beta: number): number {
    if (this.outOfTime()) return 0;
    if (ply >= MAX_PLY - 1) return this.leaf();

    const list = this.lists[ply];
    generateLegalMoves(this.pos, list);
    if (list.length === 0) return -MATE + ply;

    const standPat = this.leaf();
    if (standPat >= beta) return standPat;
    if (standPat > alpha) alpha = standPat;

    this.scoreMoves(list, ply, 0);

    let best = standPat;
    for (let i = 0; i < list.length; i++) {
      const move = this.pick(list, ply, i);
      // Captures only. Spawns land on empty cells and passes change nothing, so neither
      // can be the recapture this is looking for.
      if (!isCapture(this.pos, move)) continue;

      xorMove(this.pos, move, this.hash);
      const undo = makeMove(this.pos, move);
      const score = -this.quiesce(ply + 1, -beta, -alpha);
      unmakeMove(this.pos, move, undo);
      xorMove(this.pos, move, this.hash);

      if (this.aborted) return 0;
      if (score > best) best = score;
      if (score > alpha) alpha = score;
      if (alpha >= beta) break;
    }

    return best;
  }

  /**
   * Order the move list.
   *
   * Ordering is most of what makes alpha-beta work: a perfectly ordered list visits the
   * square root of the nodes a random one does. The table's move first, then captures by
   * how much they win, then the two quiet moves that refuted a sibling, then whatever has
   * historically been good.
   */
  private scoreMoves(list: MoveList, ply: number, ttMove: number): void {
    const scores = this.order[ply];
    const cells = this.pos.cells.length;
    const killerA = this.killers[ply * 2];
    const killerB = this.killers[ply * 2 + 1];

    for (let i = 0; i < list.length; i++) {
      const move = list.at(i);
      let score: number;

      if (move === ttMove) {
        score = 2_000_000;
      } else if (moveType(move) === MOVE_PASS) {
        // Legal, occasionally right, almost never the move worth looking at first.
        score = -2_000_000;
      } else {
        const to = moveTo(move);
        const victim = this.pos.cells[to];
        if (victim !== 0) {
          const attacker = this.pos.cells[moveFrom(move)];
          score = 1_000_000 + (isKing(victim) ? 5 : 1) * 16 - (isKing(attacker) ? 5 : 1);
        } else if (move === killerA) {
          score = 900_000;
        } else if (move === killerB) {
          score = 899_000;
        } else {
          score = this.historyScore[moveFrom(move) * cells + to];
          // Placing a pawn is how a position gets built; nudge it above an aimless step.
          if (moveType(move) === MOVE_SPAWN) score += 400;
        }
      }

      scores[i] = score;
    }
  }

  /**
   * The `i`th best move, found by selection rather than by sorting the list.
   *
   * A beta cutoff usually happens in the first few moves, so sorting all of them up front
   * would be work thrown away most of the time.
   */
  private pick(list: MoveList, ply: number, i: number): number {
    const scores = this.order[ply];
    let bestAt = i;
    for (let j = i + 1; j < list.length; j++) {
      if (scores[j] > scores[bestAt]) bestAt = j;
    }
    if (bestAt !== i) {
      const move = list.moves[i];
      list.moves[i] = list.moves[bestAt];
      list.moves[bestAt] = move;
      const score = scores[i];
      scores[i] = scores[bestAt];
      scores[bestAt] = score;
    }
    return list.at(i);
  }

  /** A quiet move that caused a cutoff is worth trying first next time. */
  private remember(move: number, ply: number, depth: number): void {
    const base = ply * 2;
    if (this.killers[base] !== move) {
      this.killers[base + 1] = this.killers[base];
      this.killers[base] = move;
    }
    const cells = this.pos.cells.length;
    const at = moveFrom(move) * cells + moveTo(move);
    // Capped below the killer band so history can never outrank a killer or a capture.
    this.historyScore[at] = Math.min(this.historyScore[at] + depth * depth, 800_000);
  }

  /** Splice the child's line onto this move to keep a readable principal variation. */
  private recordPv(ply: number, move: number): void {
    const at = ply * MAX_PLY;
    this.pv[at] = move;
    const childLength = this.pvLength[ply + 1];
    for (let i = 0; i < childLength; i++) {
      this.pv[at + 1 + i] = this.pv[(ply + 1) * MAX_PLY + i];
    }
    this.pvLength[ply] = childLength + 1;
  }
}

/**
 * Mate scores are stored relative to the node, not the root.
 *
 * "Mate in three from here" is true wherever the position turns up; "mate in three from
 * the root" is only true at one depth, and storing that is how a transposition table
 * starts reporting mates that are not there.
 */
const toMateDistance = (score: number, ply: number): number =>
  score >= MATE_THRESHOLD ? score + ply : score <= -MATE_THRESHOLD ? score - ply : score;

const fromMateDistance = (score: number, ply: number): number =>
  score >= MATE_THRESHOLD ? score - ply : score <= -MATE_THRESHOLD ? score + ply : score;

/**
 * Search a position and report the best move found.
 *
 * The position is left exactly as it was handed over: every move made is unmade.
 */
export function search(pos: FastPosition, options: SearchOptions = {}): SearchResult {
  const searcher = new Searcher(
    pos,
    options.table ?? new TranspositionTable(),
    options.weights ?? DEFAULT_WEIGHTS,
    options.noise ?? 0,
    options.maxNodes ?? Infinity,
    options.history ?? new Map(),
    options.now ?? now,
  );
  return searcher.run(options.maxDepth ?? MAX_PLY - 2, options.budgetMs ?? 1000);
}

/** The move alone, for callers that do not care how it was arrived at. */
export const chooseMove = (pos: FastPosition, options?: SearchOptions): Move =>
  search(pos, options).move;

/**
 * Whether a packed move takes something. Read *before* the move is made.
 *
 * Quiescence and move ordering both need it, and a killer move is by definition one that
 * is not this — so it is one function rather than three near-identical conditions.
 */
export const isCapture = (pos: FastPosition, move: number): boolean =>
  moveType(move) === MOVE_STEP && pos.cells[moveTo(move)] !== 0;

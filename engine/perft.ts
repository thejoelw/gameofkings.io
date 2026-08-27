/**
 * Perft — counting leaves of the legal move tree to a fixed depth.
 *
 * This is the regression net for the whole engine. A single wrong condition anywhere in
 * move generation, the bow rule or the legality filter changes a count, and the depth at
 * which it first diverges plus the `divide` breakdown localise it to a specific move.
 *
 * The driver is parameterised so the 2023 oracle and the new engine are counted by
 * *identical* traversal code. If perft itself were written twice, a matching pair of
 * numbers would prove less than it appears to.
 */

import { getBoard } from './board.ts';
import type { Move, Variant } from './types.ts';

export interface PerftDriver<S> {
  readonly name: string;
  /** The starting position for a variant. */
  initial(variant: Variant): S;
  /** Legal moves, deduplicated. */
  legalMoves(state: S): Move[];
  /** The position after playing `move`. Must not mutate `state`. */
  apply(state: S, move: Move): S;
}

/**
 * A move's identity in a golden file: coordinates, never cell indices.
 *
 * Indices depend on the board's internal cell ordering, which is an implementation
 * detail that has already changed once (honeycomb's spiral to ours). Coordinates make
 * goldens readable, diffable and stable across any future re-indexing.
 */
export function moveKey(variant: Variant, move: Move): string {
  if (move.type === 'pass' || move.type === 'resign') return move.type;
  const board = getBoard(variant.radius);
  const from = board.keyAt(move.fromIndex);
  const to = board.keyAt(move.toIndex);
  return `${move.type === 'movePiece' ? 'M' : 'S'} ${from} > ${to}`;
}

/** Leaf count of the legal move tree at `depth`. Depth 0 is the position itself. */
export function perft<S>(driver: PerftDriver<S>, state: S, depth: number): number {
  if (depth <= 0) return 1;

  const moves = driver.legalMoves(state);
  if (depth === 1) return moves.length;

  let nodes = 0;
  for (const move of moves) {
    nodes += perft(driver, driver.apply(state, move), depth - 1);
  }
  return nodes;
}

/**
 * Per-first-move leaf counts. When a total disagrees with a golden, this says which
 * move's subtree is responsible — the difference between "something is wrong" and "the
 * bow from 1,-2,1 generates one move too many".
 */
export function divide<S>(
  driver: PerftDriver<S>,
  variant: Variant,
  state: S,
  depth: number,
): Record<string, number> {
  const out: Record<string, number> = {};
  if (depth <= 0) return out;

  for (const move of driver.legalMoves(state)) {
    const k = moveKey(variant, move);
    if (k in out) {
      throw new Error(
        `Duplicate move ${k} from ${driver.name}: the generator is emitting the same ` +
          `move twice (see RULES.md §4.1 — deduplicate before counting)`,
      );
    }
    out[k] = perft(driver, driver.apply(state, move), depth - 1);
  }
  return out;
}

/** One golden entry: a variant, a depth, and the counts that must not change. */
export interface PerftCase {
  variant: Variant;
  depth: number;
  nodes: number;
  /** Per-first-move counts, for localising a mismatch. */
  divide: Record<string, number>;
}

export interface PerftGoldens {
  /** Which implementation produced these, and when. */
  generatedBy: string;
  generatedAt: string;
  note: string;
  cases: PerftCase[];
}

/** Run one golden case against a driver, returning a human-readable failure or null. */
export function checkCase<S>(driver: PerftDriver<S>, c: PerftCase): string | null {
  const state = driver.initial(c.variant);
  const nodes = perft(driver, state, c.depth);
  if (nodes === c.nodes) return null;

  const label = `${c.variant.formation} r${c.variant.radius} depth ${c.depth}`;
  const lines = [
    `${label}: expected ${c.nodes} nodes, got ${nodes} (${driver.name})`,
  ];

  // Localise: compare the per-first-move breakdown.
  const actual = divide(driver, c.variant, state, c.depth);
  const keys = [...new Set([...Object.keys(c.divide), ...Object.keys(actual)])].sort();
  for (const k of keys) {
    const want = c.divide[k];
    const got = actual[k];
    if (want !== got) {
      lines.push(`  ${k}: expected ${want ?? '(absent)'}, got ${got ?? '(absent)'}`);
    }
  }
  return lines.join('\n');
}

/**
 * Perft over the fast position, using make/unmake rather than copying the board at
 * every node. This is what the golden suite runs, and what the bot's search will be
 * built on top of.
 */

import { generateLegalMoves, MoveList } from './movegen.ts';
import {
  type FastPosition,
  makeMove,
  MOVE_PASS,
  MOVE_SPAWN,
  MOVE_STEP,
  moveFrom,
  moveTo,
  moveType,
  unmakeMove,
} from './position.ts';

/**
 * One move buffer per ply, reused across the whole traversal. Allocating a `MoveList`
 * per node would dominate the runtime.
 */
const stacks: MoveList[] = [];
const stackAt = (depth: number): MoveList => {
  let list = stacks[depth];
  if (!list) {
    list = new MoveList();
    stacks[depth] = list;
  }
  return list;
};

export function perftFast(pos: FastPosition, depth: number): number {
  if (depth <= 0) return 1;

  const list = stackAt(depth);
  generateLegalMoves(pos, list);

  if (depth === 1) return list.length;

  let nodes = 0;
  const count = list.length;
  // Copy out: the buffer for this depth is reused by nothing below it, but
  // generateLegalMoves allocates its own scratch list, so read the length first.
  for (let i = 0; i < count; i++) {
    const move = list.at(i);
    const undo = makeMove(pos, move);
    nodes += perftFast(pos, depth - 1);
    unmakeMove(pos, move, undo);
  }
  return nodes;
}

/** Per-first-move leaf counts, keyed by coordinate exactly as the goldens are. */
export function divideFast(pos: FastPosition, depth: number): Record<string, number> {
  const out: Record<string, number> = {};
  if (depth <= 0) return out;

  const list = new MoveList();
  generateLegalMoves(pos, list);

  for (let i = 0; i < list.length; i++) {
    const move = list.at(i);
    const k = packedMoveKey(pos, move);
    if (k in out) {
      throw new Error(`Duplicate move ${k}: the generator emitted it twice`);
    }
    const undo = makeMove(pos, move);
    out[k] = perftFast(pos, depth - 1);
    unmakeMove(pos, move, undo);
  }
  return out;
}

/** The same key format `perft.ts` uses, computed straight from a packed move. */
export function packedMoveKey(pos: FastPosition, move: number): string {
  const type = moveType(move);
  if (type === MOVE_PASS) return 'pass';
  if (type === 3) return 'resign';
  const from = pos.board.keyAt(moveFrom(move));
  const to = pos.board.keyAt(moveTo(move));
  return `${type === MOVE_STEP ? 'M' : type === MOVE_SPAWN ? 'S' : '?'} ${from} > ${to}`;
}

/**
 * Zobrist hashing, for the transposition table.
 *
 * A position's identity for search purposes is exactly what `positionKey` in the engine
 * says it is (RULES.md §8.1): piece placement, the side to move, and **both players'
 * remaining spawns**. Spawns are not bookkeeping — they are an exhaustible resource, and
 * two boards that look identical with nine spawns in hand and with two are different
 * positions. Leaving them out of the hash would let the table answer a question it was
 * never asked.
 *
 * The engine hashes with an exact string, because a collision there would silently draw a
 * live game. Here a collision costs one bad table hit out of billions, so the trade goes
 * the other way: 64 bits, carried as two 32-bit halves because JavaScript has no 64-bit
 * integer that is fast. The low half indexes the table, the high half verifies the entry.
 *
 * Hashes are updated incrementally around `makeMove`. `xorMove` is written to be its own
 * inverse: called before the move it computes the delta from the position as it stands,
 * and called again after `unmakeMove` it recomputes the identical delta and XORs it back
 * out. There is no separate undo path to keep in step.
 */

import {
  type FastPosition,
  isKing,
  MOVE_SPAWN,
  MOVE_STEP,
  moveFrom,
  moveTo,
  moveType,
  P0,
  P1,
} from '@gok/engine';

/**
 * Spawn counts covered by their own keys.
 *
 * A king that captures is recruited a spawn (RULES.md §3), so a count is not bounded by
 * the variant's `spawnsAvailable`. It is bounded in practice by an enormous margin; the
 * clamp is here so that an absurd game degrades to a collision rather than reading off
 * the end of the table.
 */
const SPAWN_SLOTS = 128;

/** Piece kinds, in the order `slotOf` numbers them: K0, K1, P0, P1. */
const PIECE_KINDS = 4;

export interface Keys {
  /** `2 * cells * PIECE_KINDS` entries: low half then high half. */
  readonly piece: Int32Array;
  /** `2 * 2 * SPAWN_SLOTS` entries. */
  readonly spawn: Int32Array;
  readonly sideLo: number;
  readonly sideHi: number;
  readonly cells: number;
}

/**
 * The piece encoding packs owner at bit 1 and pawn-ness at bit 2 (see `position.ts`), so
 * the four kinds fall out with two shifts and no branch.
 */
const slotOf = (encoded: number): number =>
  ((encoded >> 1) & 1) | ((encoded >> 1) & 0b10);

/**
 * xorshift128, seeded by a constant.
 *
 * Fixed keys rather than random ones per process: a search is easier to reason about and
 * far easier to test when the same position hashes to the same number every run, and
 * nothing here is adversarial enough to want unpredictability.
 */
function stream(seed: number): () => number {
  let x = seed | 0 || 0x9e3779b9;
  let y = 0x243f6a88;
  let z = 0xb7e15162;
  let w = 0x85ebca6b;
  return () => {
    const t = x ^ (x << 11);
    x = y;
    y = z;
    z = w;
    w = (w ^ (w >>> 19)) ^ (t ^ (t >>> 8));
    return w | 0;
  };
}

const cache = new Map<number, Keys>();

/** The key table for a board of `cells` cells. Built once per size and shared. */
export function keysFor(cells: number): Keys {
  const cached = cache.get(cells);
  if (cached) return cached;

  const next = stream(0x5bf03635);
  const piece = new Int32Array(2 * cells * PIECE_KINDS);
  for (let i = 0; i < piece.length; i++) piece[i] = next();

  const spawn = new Int32Array(2 * 2 * SPAWN_SLOTS);
  for (let i = 0; i < spawn.length; i++) spawn[i] = next();

  const keys: Keys = {
    piece,
    spawn,
    sideLo: next(),
    sideHi: next(),
    cells,
  };
  cache.set(cells, keys);
  return keys;
}

const pieceLo = (keys: Keys, cell: number, slot: number): number =>
  keys.piece[(cell * PIECE_KINDS + slot) * 2];

const pieceHi = (keys: Keys, cell: number, slot: number): number =>
  keys.piece[(cell * PIECE_KINDS + slot) * 2 + 1];

const spawnIndex = (player: number, count: number): number =>
  (player * SPAWN_SLOTS + Math.min(count, SPAWN_SLOTS - 1)) * 2;

/**
 * The hash of a position, computed from nothing.
 *
 * Written into `out` — a two-element `[lo, hi]` buffer — so that a search can keep its
 * hash in a typed array and never allocate on a hot path.
 */
export function hashInto(pos: FastPosition, out: Int32Array): void {
  const keys = keysFor(pos.cells.length);
  let lo = 0;
  let hi = 0;

  for (let cell = 0; cell < pos.cells.length; cell++) {
    const piece = pos.cells[cell];
    if (piece === 0) continue;
    const slot = slotOf(piece);
    lo ^= pieceLo(keys, cell, slot);
    hi ^= pieceHi(keys, cell, slot);
  }

  const s0 = spawnIndex(0, pos.spawns[0]);
  const s1 = spawnIndex(1, pos.spawns[1]);
  lo ^= keys.spawn[s0] ^ keys.spawn[s1];
  hi ^= keys.spawn[s0 + 1] ^ keys.spawn[s1 + 1];

  if (pos.playerToMove === 1) {
    lo ^= keys.sideLo;
    hi ^= keys.sideHi;
  }

  out[0] = lo;
  out[1] = hi;
}

/** Convenience form of `hashInto` for callers that are not in a search loop. */
export function hashPosition(pos: FastPosition): Int32Array {
  const out = new Int32Array(2);
  hashInto(pos, out);
  return out;
}

/**
 * XOR the effect of `move` into `out`, reading the position as it stands *before* the
 * move is made — or, identically, after it has been unmade.
 *
 * `move` must be one the generator produced for `pos.playerToMove`.
 */
export function xorMove(pos: FastPosition, move: number, out: Int32Array): void {
  const keys = keysFor(pos.cells.length);
  const me = pos.playerToMove;
  const type = moveType(move);

  let lo = keys.sideLo;
  let hi = keys.sideHi;

  if (type === MOVE_STEP) {
    const from = moveFrom(move);
    const to = moveTo(move);
    const moved = pos.cells[from];
    const captured = pos.cells[to];
    const slot = slotOf(moved);

    lo ^= pieceLo(keys, from, slot) ^ pieceLo(keys, to, slot);
    hi ^= pieceHi(keys, from, slot) ^ pieceHi(keys, to, slot);

    if (captured !== 0) {
      const victim = slotOf(captured);
      lo ^= pieceLo(keys, to, victim);
      hi ^= pieceHi(keys, to, victim);

      // Recruitment: a king that captures gains a spawn (§3), so a capture can move the
      // spawn count as well as the board.
      if (isKing(moved)) {
        const before = spawnIndex(me, pos.spawns[me]);
        const after = spawnIndex(me, pos.spawns[me] + 1);
        lo ^= keys.spawn[before] ^ keys.spawn[after];
        hi ^= keys.spawn[before + 1] ^ keys.spawn[after + 1];
      }
    }
  } else if (type === MOVE_SPAWN) {
    const to = moveTo(move);
    const slot = slotOf(me === 0 ? P0 : P1);
    lo ^= pieceLo(keys, to, slot);
    hi ^= pieceHi(keys, to, slot);

    const before = spawnIndex(me, pos.spawns[me]);
    const after = spawnIndex(me, pos.spawns[me] - 1);
    lo ^= keys.spawn[before] ^ keys.spawn[after];
    hi ^= keys.spawn[before + 1] ^ keys.spawn[after + 1];
  }
  // A pass changes the side to move and nothing else, which is already in `lo`/`hi`.

  out[0] ^= lo;
  out[1] ^= hi;
}

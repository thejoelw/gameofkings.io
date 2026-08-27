/**
 * THE ORACLE — test-only. Never import this from `mod.ts` or from application code.
 *
 * A verbatim port of move generation from `reference/deno-2023/common/moves.ts`. The
 * rules of Game of Kings were never written down, so this implementation *is* the
 * specification, and it is what `engine/RULES.md` was extracted from and what the perft
 * goldens are generated from.
 *
 * The bodies of `enumeratePseudoMoves`, `reduceMove`, `enumerateLegalMoves` and
 * `isCheckmated` are copied unchanged, deliberately — including the parts that are slow
 * and the part that is wrong (see `dedupe` below). Only two things differ:
 *
 *   1. Board topology comes from `engine/board.ts` via `legacyBoardView`, which presents
 *      the `{ neighborIndices }` shape the old code indexes into. honeycomb-grid is
 *      gone, but the direction order is identical (NE, E, SE, SW, W, NW), which is all
 *      this algorithm depends on.
 *   2. The old `LegacyBoardState.cells` shape (`playerIndex`) is kept rather than the
 *      new `Piece` shape (`player`), so the copied code needs no edits at all.
 *
 * One line *was* removed from the copied region: `enumerateLegalMoves` began with an
 * early `if (variant.formation === 'tutorial') return true`, skipping legality entirely
 * for the tutorial board. That formation no longer exists (RULES.md §9), and the branch
 * was unreachable for every other variant, so removing it cannot change any golden.
 *
 * Cell *ordering* differs from honeycomb's spiral, which is fine: this algorithm only
 * ever follows neighbour links, and every golden file keys moves by coordinate.
 */

import { getBoard, OFF_BOARD } from '../board.ts';
import { DIRECTION_COUNT } from '../hex.ts';
import type { Move, Variant } from '../types.ts';

export interface LegacyPiece {
  playerIndex: number;
  type: 'king' | 'pawn';
}

export interface LegacyBoardState {
  variant: Variant;
  players: { spawnsAvailable: number }[];
  playerToMove: number;
  cells: (LegacyPiece | null)[];
}

/** Presents `engine/board.ts` topology in the shape the 2023 algorithm expects. */
const viewCache = new Map<number, { neighborIndices: number[] }[]>();

export function legacyBoardView(variant: Variant): { neighborIndices: number[] }[] {
  const cached = viewCache.get(variant.radius);
  if (cached) return cached;

  const board = getBoard(variant.radius);
  const view = Array.from({ length: board.size }, (_, i) => ({
    neighborIndices: Array.from(
      { length: DIRECTION_COUNT },
      (_, d) => board.neighborOf(i, d),
    ),
  }));
  viewCache.set(variant.radius, view);
  return view;
}

// The sentinel the old code compares against is a bare -1; assert our constant agrees
// rather than editing the copied comparisons.
if (OFF_BOARD !== -1) {
  throw new Error('legacy_movegen assumes OFF_BOARD === -1');
}

// ---------------------------------------------------------------------------
// Below this line: copied from reference/deno-2023/common/moves.ts, unedited
// apart from the two substitutions described above.
// ---------------------------------------------------------------------------

export const enumeratePseudoMoves = (boardState: LegacyBoardState): Move[] => {
  const { variant, players, playerToMove, cells } = boardState;

  const board = legacyBoardView(variant);

  const moves: Move[] = [{ type: 'pass' }];

  cells.forEach((originCell, originIndex) => {
    if (originCell && originCell.playerIndex === playerToMove) {
      const isKing = originCell.type === 'king';

      board[originIndex].neighborIndices.forEach(
        (destIndex, neighborIndex, originNeighbors) => {
          if (destIndex === -1) {
            return;
          }
          const destCell = cells[destIndex];

          if (
            !destCell ||
            (destCell.playerIndex !== playerToMove &&
              (isKing || destCell.type === 'king'))
          ) {
            moves.push({
              type: 'movePiece',
              fromIndex: originIndex,
              toIndex: destIndex,
            });
          }

          if (
            isKing &&
            !destCell &&
            players[originCell!.playerIndex].spawnsAvailable > 0
          ) {
            moves.push({
              type: 'spawnPiece',
              fromIndex: originIndex,
              toIndex: destIndex,
            });
          }

          const i2 = originNeighbors[(neighborIndex + 2) % 6];
          if (i2 === -1) {
            return;
          }
          const p2 = cells[i2];
          if (!p2 || p2.playerIndex !== playerToMove) {
            return;
          }

          const i3 = originNeighbors[(neighborIndex + 3) % 6];
          if (i3 === -1) {
            return;
          }
          const p3 = cells[i3];
          if (p3) {
            return;
          }

          const i4 = originNeighbors[(neighborIndex + 4) % 6];
          if (i4 === -1) {
            return;
          }
          const p4 = cells[i4];
          if (!p4 || p4.playerIndex !== playerToMove) {
            return;
          }

          do {
            const testCell = cells[destIndex];
            if (testCell) {
              if (testCell.playerIndex !== playerToMove) {
                moves.push({
                  type: 'movePiece',
                  fromIndex: originIndex,
                  toIndex: destIndex,
                });
              }

              break;
            } else {
              moves.push({
                type: 'movePiece',
                fromIndex: originIndex,
                toIndex: destIndex,
              });
            }

            destIndex = board[destIndex].neighborIndices[neighborIndex];
          } while (destIndex !== -1);
        },
      );
    }
  });

  return moves;
};

export const enumerateLegalMoves = (boardState: LegacyBoardState): Move[] =>
  enumeratePseudoMoves(boardState).filter((m) => {
    const state_1 = reduceMove(boardState, m);
    return !enumeratePseudoMoves(state_1).some((n) => {
      const state_2 = reduceMove(state_1, n);
      return !state_2.cells.some(
        (c) => c && c.type === 'king' && c.playerIndex === state_2.playerToMove,
      );
    });
  });

export const reduceMove = (
  { variant, players, playerToMove, cells }: LegacyBoardState,
  move: Move,
): LegacyBoardState => {
  switch (move.type) {
    case 'movePiece':
      players = cells[move.fromIndex]!.type === 'king' && cells[move.toIndex]
        ? players.map((p, i) =>
          i === playerToMove ? { ...p, spawnsAvailable: p.spawnsAvailable + 1 } : p
        )
        : players;
      cells = cells.map((c, i) =>
        i === move.fromIndex ? null : i === move.toIndex ? cells[move.fromIndex] : c
      );
      break;

    case 'spawnPiece':
      players = players.map((p, i) =>
        i === playerToMove ? { ...p, spawnsAvailable: p.spawnsAvailable - 1 } : p
      );
      cells = cells.map((c, i) =>
        i === move.toIndex ? { playerIndex: playerToMove, type: 'pawn' } : c
      );
      break;

    case 'pass':
      break;
  }

  return {
    variant,
    players,
    playerToMove: 1 - playerToMove,
    cells,
  };
};

export const isCheckmated = (boardState: LegacyBoardState) =>
  enumerateLegalMoves(boardState).length === 0;

// ---------------------------------------------------------------------------
// End of copied region.
// ---------------------------------------------------------------------------

/**
 * Collapse duplicate moves.
 *
 * The generator above emits the same `(type, fromIndex, toIndex)` twice whenever a bow
 * is live, because the glide ray starts on the cell an ordinary step also reaches. That
 * was invisible in the 2023 build — legality filtered each candidate independently and
 * checkmate only tested for emptiness — but perft counts, so an undeduplicated oracle
 * would bake the bug into the specification. See RULES.md §4.1.
 */
export function dedupe(moves: Move[]): Move[] {
  const seen = new Set<string>();
  const out: Move[] = [];
  for (const m of moves) {
    const k = m.type === 'movePiece' || m.type === 'spawnPiece'
      ? `${m.type}:${m.fromIndex}:${m.toIndex}`
      : m.type;
    if (!seen.has(k)) {
      seen.add(k);
      out.push(m);
    }
  }
  return out;
}

/** Legal moves, deduplicated — the actual specification of "the legal moves here". */
export const legalMoves = (state: LegacyBoardState): Move[] =>
  dedupe(enumerateLegalMoves(state));

/** Pseudo-legal moves, deduplicated. */
export const pseudoMoves = (state: LegacyBoardState): Move[] =>
  dedupe(enumeratePseudoMoves(state));

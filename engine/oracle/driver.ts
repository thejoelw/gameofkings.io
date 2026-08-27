/**
 * Perft driver backed by the 2023 oracle. Test-only.
 */

import { makeCells } from '../formations.ts';
import type { PerftDriver } from '../perft.ts';
import type { Move, Position, Variant } from '../types.ts';
import { type LegacyBoardState, legalMoves, reduceMove } from './legacy_movegen.ts';

/**
 * Convert a `Position` into the oracle's 2023 state shape. Same data, old spelling:
 * `cells[].playerIndex` rather than `.player`, and spawn counts on a `players` array.
 */
export function toLegacy(position: Position): LegacyBoardState {
  return {
    variant: position.variant,
    players: [
      { spawnsAvailable: position.spawnsAvailable[0] },
      { spawnsAvailable: position.spawnsAvailable[1] },
    ],
    playerToMove: position.playerToMove,
    cells: position.cells.map((c) =>
      c === null ? null : { playerIndex: c.player, type: c.type }
    ),
  };
}

export const oracleDriver: PerftDriver<LegacyBoardState> = {
  name: 'oracle (2023)',

  initial(variant: Variant): LegacyBoardState {
    return {
      variant,
      players: [
        { spawnsAvailable: variant.spawnsAvailable },
        { spawnsAvailable: variant.spawnsAvailable },
      ],
      playerToMove: 0,
      // The new formation builder emits `{ player, type }`; the oracle wants
      // `{ playerIndex, type }`. Same data, 2023 spelling.
      cells: makeCells(variant).map((c) =>
        c === null ? null : { playerIndex: c.player, type: c.type }
      ),
    };
  },

  legalMoves(state: LegacyBoardState): Move[] {
    return legalMoves(state);
  },

  apply(state: LegacyBoardState, move: Move): LegacyBoardState {
    return reduceMove(state, move);
  },
};

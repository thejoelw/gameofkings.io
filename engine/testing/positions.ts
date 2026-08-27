/**
 * Hand-built positions that exercise the rules the opening never reaches.
 *
 * Perft from a starting position validates stepping, spawning and legality, but it
 * cannot touch the bow: a bow needs three friendly pieces in an elbow, the formations
 * start with kings only, and the earliest possible bow is ply 5 — deeper than the 2023
 * oracle can be run cheaply. Without these, the game's signature mechanic would be
 * entirely unpinned by the golden suite.
 *
 * Each position isolates one rule. Where a rule has several independent conditions (the
 * bow has three), there is one position per condition so a failure names its cause
 * instead of just saying a count moved.
 *
 * Kings are parked in far corners with no spawns in hand wherever they are not the
 * subject of the test, so counts stay small and a diff points somewhere specific.
 */

import type { PositionSetup } from '../setup.ts';
import type { PieceCode } from '../setup.ts';
import type { Variant } from '../types.ts';

const variant = (radius: number, spawnsAvailable = 0): Variant => ({
  radius,
  formation: 'monarchy',
  spawnsAvailable,
  timeInitialMs: 15 * 60 * 1000,
  timeIncrementMs: 15 * 1000,
  stakes: 1,
});

/**
 * Kings parked out of the way, in opposite corners of a radius-5 board.
 * Ten cells apart, so neither can influence anything happening near the origin.
 */
const PARKED_KINGS: Record<string, PieceCode> = {
  '-5,5,0': 'k0',
  '5,-5,0': 'k1',
};

/**
 * The bow, pointing east from the origin.
 *
 * For direction d = 1 (E), RULES.md §4 requires friendly pieces at (d+2)%6 = SW and
 * (d+4)%6 = NW, and an empty cell at (d+3)%6 = W. The glider then travels east over
 * empty cells and may capture the enemy pawn at the end of the ray — a pawn taking a
 * pawn, which is legal *only* because it is a glide (§4.1).
 */
const BOW_EAST: Record<string, PieceCode> = {
  '0,0,0': 'p0', // the glider, at the elbow's vertex
  '-1,1,0': 'p0', // flank, SW  (d+2)
  '0,-1,1': 'p0', // flank, NW  (d+4)
  // '-1,0,1' — W (d+3), behind the glider, must stay empty
  '4,0,-4': 'p1', // target, four cells east along the ray
};

export interface NamedPosition {
  readonly name: string;
  readonly asserts: string;
  readonly setup: PositionSetup;
}

export const POSITIONS: readonly NamedPosition[] = [
  {
    name: 'bow-fires',
    asserts:
      'A complete bow generates the full glide ray, including a pawn capturing a pawn.',
    setup: {
      variant: variant(5),
      playerToMove: 0,
      spawnsAvailable: [0, 0],
      pieces: { ...PARKED_KINGS, ...BOW_EAST },
    },
  },

  {
    name: 'bow-behind-blocked',
    asserts:
      'Occupying the cell directly behind the glider (d+3) disables the bow, leaving only the ordinary one-cell step.',
    setup: {
      variant: variant(5),
      playerToMove: 0,
      spawnsAvailable: [0, 0],
      pieces: { ...PARKED_KINGS, ...BOW_EAST, '-1,0,1': 'p0' },
    },
  },

  {
    name: 'bow-missing-flank',
    asserts: 'Two pieces are not a bow: removing the (d+4) flank disables it.',
    setup: {
      variant: variant(5),
      playerToMove: 0,
      spawnsAvailable: [0, 0],
      pieces: (() => {
        const p = { ...PARKED_KINGS, ...BOW_EAST };
        delete (p as Record<string, PieceCode>)['0,-1,1'];
        return p;
      })(),
    },
  },

  {
    name: 'bow-enemy-flank',
    asserts: 'An enemy piece cannot serve as a bow flank.',
    setup: {
      variant: variant(5),
      playerToMove: 0,
      spawnsAvailable: [0, 0],
      pieces: { ...PARKED_KINGS, ...BOW_EAST, '0,-1,1': 'p1' },
    },
  },

  {
    name: 'bow-blocked-by-friend-on-ray',
    asserts:
      'A glider stops before a friendly piece: it may neither pass through nor capture it.',
    setup: {
      variant: variant(5),
      playerToMove: 0,
      spawnsAvailable: [0, 0],
      pieces: { ...PARKED_KINGS, ...BOW_EAST, '2,0,-2': 'p0' },
    },
  },

  {
    name: 'pawn-cannot-capture-pawn',
    asserts:
      'A pawn may not step onto an enemy pawn, but may step onto an enemy king; a king may capture either.',
    setup: {
      variant: variant(5),
      playerToMove: 0,
      spawnsAvailable: [0, 0],
      pieces: {
        '-5,5,0': 'k0',
        '0,0,0': 'p0', // adjacent to an enemy pawn and an enemy king
        '1,0,-1': 'p1', // east  — must NOT be capturable by the pawn
        '0,-1,1': 'k1', // north-west — must be capturable by the pawn
        '2,-2,0': 'k0', // a king adjacent to nothing, for contrast
      },
    },
  },

  {
    name: 'king-recruits-on-capture',
    asserts: 'A king capturing any piece gains one spawn (§3).',
    setup: {
      variant: variant(5, 12),
      playerToMove: 0,
      spawnsAvailable: [3, 3],
      pieces: {
        '0,0,0': 'k0',
        '1,0,-1': 'p1',
        '5,-5,0': 'k1',
      },
    },
  },

  {
    name: 'two-kings-one-en-prise',
    asserts:
      'With two kings alive, a move that leaves one capturable is still legal — only the last king is protected (§6).',
    setup: {
      variant: variant(5),
      playerToMove: 0,
      spawnsAvailable: [0, 0],
      pieces: {
        '0,0,0': 'k0',
        '2,-2,0': 'k0', // second king, adjacent to the enemy pawn below
        '3,-2,-1': 'p1', // attacks 2,-2,0
        '5,-5,0': 'k1',
      },
    },
  },

  {
    name: 'one-king-in-check',
    asserts: 'With a single king, moves that leave it capturable are filtered out (§6).',
    setup: {
      variant: variant(5),
      playerToMove: 0,
      spawnsAvailable: [0, 0],
      pieces: {
        '2,-2,0': 'k0', // the only king, attacked by the pawn below
        '3,-2,-1': 'p1',
        '5,-5,0': 'k1',
      },
    },
  },

  {
    name: 'checkmate',
    asserts:
      'No legal moves at all: every escape is attacked, the attacker cannot be safely taken, and passing loses the king. Spawns do not help — an adjacent attacker cannot be blocked.',
    // Taken from the 2023 rules modal, where the caption reads "This is checkmate,
    // because the blue king has no legal moves". Blue is player 0.
    setup: {
      variant: variant(4, 12),
      playerToMove: 0,
      spawnsAvailable: [12, 12],
      pieces: {
        '0,0,0': 'k0',
        '0,1,-1': 'p0',
        '-1,0,1': 'p1',
        '-2,1,1': 'p1',
        '2,-1,-1': 'k1',
      },
    },
  },

  {
    name: 'crowded-midgame',
    asserts:
      'A dense position with live bows on both sides — the broad regression net, where interactions between rules show up.',
    setup: {
      variant: variant(5, 12),
      playerToMove: 0,
      spawnsAvailable: [4, 5],
      pieces: {
        '0,0,0': 'k0',
        '1,-1,0': 'p0',
        '0,-1,1': 'p0',
        '-1,1,0': 'p0',
        '2,-1,-1': 'p0',
        '1,1,-2': 'p1',
        '0,2,-2': 'p1',
        '-1,2,-1': 'p1',
        '-2,3,-1': 'k1',
        '2,-3,1': 'p1',
      },
    },
  },
];

export const positionByName = (name: string): NamedPosition => {
  const found = POSITIONS.find((p) => p.name === name);
  if (!found) throw new Error(`No test position named ${JSON.stringify(name)}`);
  return found;
};

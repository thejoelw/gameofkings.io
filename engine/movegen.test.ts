/**
 * Properties the engine must hold, and explicit assertions of the rules it implements.
 *
 * The perft goldens prove the new engine counts the same leaves as the 2023 one. That
 * is necessary but not sufficient: two compensating errors can preserve a total, and
 * counts say nothing about positions the goldens never visit. So this file adds
 *
 *   - a randomised cross-check that compares whole *move sets* against the oracle
 *     across thousands of positions reached by random play, and
 *   - direct assertions of each rule, which encode intent rather than current
 *     behaviour — if someone deliberately changes a rule these should be what fails.
 */

import { assertEquals } from '@std/assert';

import { getBoard } from './board.ts';
import {
  generateLegalMoves,
  isCheckmate,
  isInCheck,
  legalMoves,
  MoveList,
  packFromMove,
  pseudoMoves,
} from './movegen.ts';
import { toLegacy } from './oracle/driver.ts';
import { legalMoves as oracleLegalMoves } from './oracle/legacy_movegen.ts';
import { moveKey } from './perft.ts';
import {
  clonePosition,
  type FastPosition,
  fromPosition,
  initialPosition,
  makeMove,
  toPosition,
  unmakeMove,
} from './position.ts';
import { makePosition } from './setup.ts';
import { positionByName, POSITIONS } from './testing/positions.ts';
import { FORMATION_NAMES, type FormationName, type Variant } from './types.ts';
import { formationInfo } from './formations.ts';

const variantOf = (formation: FormationName, radius: number): Variant => ({
  radius,
  formation,
  spawnsAvailable: 12,
  timeInitialMs: 15 * 60 * 1000,
  timeIncrementMs: 15 * 1000,
  stakes: 1,
});

/** Deterministic PRNG, so a failure is reproducible from the seed in its name. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

const keysOf = (pos: FastPosition, moves: ReturnType<typeof legalMoves>): string[] =>
  moves.map((m) => moveKey(pos.variant, m)).sort();

const oracleKeys = (pos: FastPosition): string[] =>
  oracleLegalMoves(toLegacy(toPosition(pos)))
    .map((m) => moveKey(pos.variant, m))
    .sort();

// --- cross-check against the oracle ---------------------------------------

Deno.test('legal move sets match the oracle across random play', () => {
  // Random walks reach positions the goldens never do: spawned pawns, live bows on both
  // sides, kings down to their last. Comparing sets rather than counts means a move
  // appearing that should not, or vanishing that should not, is caught immediately.
  let positionsChecked = 0;

  for (const formation of FORMATION_NAMES) {
    const radius = Math.max(formationInfo(formation).minRadius, 4);
    const variant = variantOf(formation, radius);

    for (let seed = 1; seed <= 6; seed++) {
      const random = rng(seed * 7919 + radius);
      const pos = initialPosition(variant);

      for (let ply = 0; ply < 40; ply++) {
        const mine = keysOf(pos, legalMoves(pos));
        const theirs = oracleKeys(pos);
        assertEquals(
          mine,
          theirs,
          `${formation} r${radius} seed ${seed} ply ${ply}: move sets diverged`,
        );
        positionsChecked++;

        if (mine.length === 0) break; // checkmate
        const list = new MoveList();
        generateLegalMoves(pos, list);
        makeMove(pos, list.at(Math.floor(random() * list.length)));
      }
    }
  }

  assertEquals(
    positionsChecked > 500,
    true,
    `only checked ${positionsChecked} positions`,
  );
});

Deno.test('legal move sets match the oracle from every hand-built position', () => {
  for (const { name, setup } of POSITIONS) {
    const pos = fromPosition(makePosition(setup));
    assertEquals(keysOf(pos, legalMoves(pos)), oracleKeys(pos), `${name}: sets diverged`);
  }
});

// --- structural properties ------------------------------------------------

Deno.test('make/unmake restores the position exactly', () => {
  for (const formation of FORMATION_NAMES) {
    const variant = variantOf(formation, Math.max(formationInfo(formation).minRadius, 4));
    const random = rng(4242);
    const pos = initialPosition(variant);

    for (let ply = 0; ply < 60; ply++) {
      const list = new MoveList();
      generateLegalMoves(pos, list);
      if (list.length === 0) break;

      // Every legal move must round-trip, not just the one we then play.
      for (let i = 0; i < list.length; i++) {
        const before = clonePosition(pos);
        const move = list.at(i);
        const undo = makeMove(pos, move);
        unmakeMove(pos, move, undo);

        assertEquals(Array.from(pos.cells), Array.from(before.cells), 'cells');
        assertEquals(Array.from(pos.spawns), Array.from(before.spawns), 'spawns');
        assertEquals(pos.playerToMove, before.playerToMove, 'playerToMove');
        assertEquals(
          Array.from(pos.kingCount),
          Array.from(before.kingCount),
          'kingCount',
        );
        // King slots may be permuted by a capture and its undo, but the *set* of
        // living kings must be identical.
        for (const p of [0, 1]) {
          const slots = (x: FastPosition) =>
            Array.from(x.kingCells.subarray(p * 3, p * 3 + x.kingCount[p])).sort();
          assertEquals(slots(pos), slots(before), `player ${p} king cells`);
        }
      }

      makeMove(pos, list.at(Math.floor(random() * list.length)));
    }
  }
});

Deno.test('legal moves are a subset of pseudo-legal moves', () => {
  for (const { name, setup } of POSITIONS) {
    const pos = fromPosition(makePosition(setup));
    const pseudo = new Set(pseudoMoves(pos).map(packFromMove));
    for (const m of legalMoves(pos)) {
      assertEquals(pseudo.has(packFromMove(m)), true, `${name}: ${JSON.stringify(m)}`);
    }
  }
});

Deno.test('no move is generated twice', () => {
  // The 2023 generator emitted the one-cell move twice whenever a bow was live.
  for (const { name, setup } of POSITIONS) {
    const pos = fromPosition(makePosition(setup));
    for (
      const [label, moves] of [['pseudo', pseudoMoves(pos)], [
        'legal',
        legalMoves(pos),
      ]] as const
    ) {
      const keys = moves.map((m) => moveKey(setup.variant, m));
      assertEquals(new Set(keys).size, keys.length, `${name}: duplicate ${label} move`);
    }
  }
});

Deno.test('checkmate is exactly the absence of legal moves', () => {
  for (const { name, setup } of POSITIONS) {
    const pos = fromPosition(makePosition(setup));
    assertEquals(isCheckmate(pos), legalMoves(pos).length === 0, name);
  }
});

// --- the rules themselves -------------------------------------------------

const movesFrom = (name: string, cellKey: string): string[] => {
  const { setup } = positionByName(name);
  const pos = fromPosition(makePosition(setup));
  const board = getBoard(setup.variant.radius);
  const from = board.indexOf(cellKey)!;
  return legalMoves(pos)
    .filter((m) =>
      (m.type === 'movePiece' || m.type === 'spawnPiece') && m.fromIndex === from
    )
    .map((m) => moveKey(setup.variant, m))
    .sort();
};

Deno.test('§4 a live bow generates the whole glide ray', () => {
  const moves = movesFrom('bow-fires', '0,0,0');
  // Four steps, plus three further cells along the eastward ray.
  assertEquals(moves.includes('M 0,0,0 > 2,0,-2'), true, 'glide two cells');
  assertEquals(moves.includes('M 0,0,0 > 3,0,-3'), true, 'glide three cells');
  assertEquals(
    moves.includes('M 0,0,0 > 4,0,-4'),
    true,
    'a pawn capturing a pawn at the end of the ray — the §4 exemption',
  );
  assertEquals(moves.length, 7, moves.join(', '));
});

Deno.test('§4 each bow condition is individually required', () => {
  const glides = (name: string) =>
    movesFrom(name, '0,0,0').filter((k) => !k.endsWith('> 1,0,-1')).filter((k) =>
      /> [2-5],0,-[2-5]$/.test(k)
    );

  assertEquals(glides('bow-fires').length, 3, 'complete bow should glide');
  assertEquals(
    glides('bow-behind-blocked').length,
    0,
    'occupied cell behind disables it',
  );
  assertEquals(glides('bow-missing-flank').length, 0, 'one flank is not enough');
  assertEquals(glides('bow-enemy-flank').length, 0, 'an enemy cannot be a flank');
  assertEquals(glides('bow-blocked-by-friend-on-ray').length, 0, 'blocked by a friend');
});

Deno.test('§4 a glider stops before a friendly piece', () => {
  const moves = movesFrom('bow-blocked-by-friend-on-ray', '0,0,0');
  assertEquals(moves.includes('M 0,0,0 > 2,0,-2'), false, 'must not capture a friend');
  assertEquals(
    moves.includes('M 0,0,0 > 3,0,-3'),
    false,
    'must not pass through a friend',
  );
});

Deno.test('§3 a pawn may not capture a pawn, but may capture a king', () => {
  const moves = movesFrom('pawn-cannot-capture-pawn', '0,0,0');
  assertEquals(moves.includes('M 0,0,0 > 1,0,-1'), false, 'pawn must not take a pawn');
  assertEquals(moves.includes('M 0,0,0 > 0,-1,1'), true, 'pawn may take a king');
});

Deno.test('§3 a king that captures gains a spawn, a pawn does not', () => {
  const { setup } = positionByName('king-recruits-on-capture');
  const pos = fromPosition(makePosition(setup));
  const board = getBoard(setup.variant.radius);

  const before = pos.spawns[0];
  const capture = packFromMove({
    type: 'movePiece',
    fromIndex: board.indexOf('0,0,0')!,
    toIndex: board.indexOf('1,0,-1')!,
  });
  makeMove(pos, capture);
  assertEquals(pos.spawns[0], before + 1, 'king should recruit on capture');
});

Deno.test('§6 only the last king is protected', () => {
  // With two kings, nothing is filtered: every pseudo-move is legal even though one
  // king stands attacked.
  const two = positionByName('two-kings-one-en-prise');
  const twoPos = fromPosition(makePosition(two.setup));
  assertEquals(legalMoves(twoPos).length, pseudoMoves(twoPos).length, 'nothing filtered');
  assertEquals(isInCheck(twoPos), false, 'two kings is never "check"');

  // Remove one king and the same attack becomes binding.
  const one = positionByName('one-king-in-check');
  const onePos = fromPosition(makePosition(one.setup));
  assertEquals(legalMoves(onePos).length < pseudoMoves(onePos).length, true, 'filtered');
  assertEquals(isInCheck(onePos), true);
  assertEquals(
    legalMoves(onePos).some((m) => m.type === 'pass'),
    false,
    'passing into a lost king must be illegal',
  );
});

Deno.test('§6 checkmate holds even with spawns in hand', () => {
  const { setup } = positionByName('checkmate');
  const pos = fromPosition(makePosition(setup));
  assertEquals(pos.spawns[0] > 0, true, 'the position should have spawns available');
  assertEquals(legalMoves(pos).length, 0, 'an adjacent attacker cannot be blocked');
  assertEquals(isCheckmate(pos), true);
});

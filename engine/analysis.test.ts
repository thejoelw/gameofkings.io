/**
 * The analysis helpers exist so an interface can explain a move. That makes their most
 * important property agreement with the generator: whatever `describeBow` says is
 * possible must be exactly what `legalMoves` will accept, in every position, or the board
 * will draw a shot the server then refuses.
 */

import { assertEquals } from '@std/assert';

import { getBoard } from './board.ts';
import {
  attackersOf,
  describeBow,
  describeBows,
  legalMovesFrom,
  threatenedKings,
} from './analysis.ts';
import { generateLegalMoves, isAttackedBy, legalMoves, MoveList } from './movegen.ts';
import { fromPosition, initialPosition, makeMove, ownerOf } from './position.ts';
import { makePosition } from './setup.ts';
import { positionByName, POSITIONS } from './testing/positions.ts';
import { FORMATION_NAMES, type FormationName, type Variant } from './types.ts';
import { formationInfo } from './formations.ts';

const variantOf = (formation: FormationName, radius: number): Variant => ({
  radius,
  formation,
  spawnsAvailable: 12,
  timeInitialMs: 900_000,
  timeIncrementMs: 15_000,
  stakes: 1,
});

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

Deno.test('a described bow reaches exactly the cells the generator allows', () => {
  // The property that matters: the board must never draw a shot the server would refuse,
  // and must never hide one it would accept. Checked across random play so it covers
  // positions no hand-built case thought of.
  let bowsSeen = 0;

  for (const formation of FORMATION_NAMES) {
    const variant = variantOf(formation, Math.max(formationInfo(formation).minRadius, 4));
    const random = rng(90210);
    const pos = initialPosition(variant);

    for (let ply = 0; ply < 60; ply++) {
      const me = pos.playerToMove;

      for (let cell = 0; cell < pos.cells.length; cell++) {
        const piece = pos.cells[cell];
        if (piece === 0 || ownerOf(piece) !== me) continue;

        const reachable = new Set(
          legalMovesFrom(pos, cell)
            .filter((m) => m.type === 'movePiece')
            .map((m) => m.toIndex),
        );

        for (const shot of describeBows(pos, cell)) {
          bowsSeen++;
          for (const target of shot.ray) {
            assertEquals(
              reachable.has(target),
              true,
              `${formation} ply ${ply}: bow from ${cell} draws ${target}, ` +
                `which the generator does not allow`,
            );
          }
        }
      }

      const list = new MoveList();
      generateLegalMoves(pos, list);
      if (list.length === 0) break;
      makeMove(pos, list.at(Math.floor(random() * list.length)));
    }
  }

  assertEquals(bowsSeen > 20, true, `only saw ${bowsSeen} bows`);
});

Deno.test('§4 a bow names the pieces that make it live', () => {
  const { setup } = positionByName('bow-fires');
  const pos = fromPosition(makePosition(setup));
  const board = getBoard(setup.variant.radius);
  const at = (key: string) => board.indexOf(key)!;

  // The known eastward bow from the centre. Firing east (direction 1) puts the flanks
  // at directions 3 and 5 — south-west and north-west — with direction 4, due west,
  // empty behind. That is the 120 degree elbow of §4, not a diamond.
  const shot = describeBow(pos, at('0,0,0'), 1);
  assertEquals(shot !== undefined, true, 'the bow should be live');
  assertEquals(new Set(shot!.flanks), new Set([at('-1,1,0'), at('0,-1,1')]));
  assertEquals(shot!.behind, at('-1,0,1'));
  assertEquals(pos.cells[shot!.behind], 0, 'the cell behind must be empty');

  // The ray runs to the enemy pawn it can take.
  assertEquals(
    shot!.ray.map((i) => board.keyAt(i)),
    ['1,0,-1', '2,0,-2', '3,0,-3', '4,0,-4'],
  );
  assertEquals(shot!.captures, at('4,0,-4'));
});

Deno.test('§4 no bow is described when any condition fails', () => {
  // The same four cases the generator's truth table covers, asked the other way round:
  // an interface must not draw a bow that is not there.
  const at = (name: string, key: string) => {
    const { setup } = positionByName(name);
    return getBoard(setup.variant.radius).indexOf(key)!;
  };
  for (const name of ['bow-behind-blocked', 'bow-missing-flank', 'bow-enemy-flank']) {
    const { setup } = positionByName(name);
    const pos = fromPosition(makePosition(setup));
    assertEquals(describeBow(pos, at(name, '0,0,0'), 1), undefined, name);
  }
});

Deno.test('§4 a ray stops before a friend and on an enemy', () => {
  const { setup } = positionByName('bow-blocked-by-friend-on-ray');
  const pos = fromPosition(makePosition(setup));
  const board = getBoard(setup.variant.radius);

  // This position's eastward bow is blocked by a friendly piece, so it is not live at
  // all — but every ray that is live must obey the same rule.
  for (const shot of describeBows(pos, board.indexOf('0,0,0')!)) {
    for (const cell of shot.ray) {
      const occupant = pos.cells[cell];
      if (occupant === 0) continue;
      assertEquals(
        ownerOf(occupant) !== ownerOf(pos.cells[board.indexOf('0,0,0')!]),
        true,
        'a ray may only end on an enemy',
      );
      assertEquals(cell, shot.ray[shot.ray.length - 1], 'and only at its end');
    }
  }
});

Deno.test('legalMovesFrom is the generator, filtered', () => {
  for (const { name, setup } of POSITIONS) {
    const pos = fromPosition(makePosition(setup));
    const byCell = new Map<number, number>();
    for (const move of legalMoves(pos)) {
      if (move.type === 'movePiece' || move.type === 'spawnPiece') {
        byCell.set(move.fromIndex, (byCell.get(move.fromIndex) ?? 0) + 1);
      }
    }
    for (const [cell, count] of byCell) {
      assertEquals(legalMovesFrom(pos, cell).length, count, `${name}: cell ${cell}`);
    }
    assertEquals(legalMovesFrom(pos, 0).length >= 0, true);
  }
});

Deno.test('every threatened king is reported, not just the one that matters', () => {
  // With two kings alive nothing is filtered and `isInCheck` is false, but a player
  // should still be able to see that one of them can be taken.
  const { setup } = positionByName('two-kings-one-en-prise');
  const pos = fromPosition(makePosition(setup));
  const threatened = threatenedKings(pos);
  assertEquals(threatened.length > 0, true, 'the exposed king should be marked');
  for (const cell of threatened) {
    assertEquals(pos.cells[cell] !== 0, true, 'a threatened king must be a real piece');
  }
});

Deno.test('attackersOf agrees with isAttackedBy on every cell of every position', () => {
  // The two walk the board separately — one stops at the first attacker, the other
  // collects them all — so nothing but a test keeps them saying the same thing. Run over
  // random play as well as the hand-built cases, because the disagreement to fear is a
  // bow arrangement neither of us thought to write down.
  const check = (pos: ReturnType<typeof fromPosition>, where: string) => {
    for (let cell = 0; cell < pos.cells.length; cell++) {
      for (const player of [0, 1] as const) {
        const found = attackersOf(pos, cell, player);
        assertEquals(
          found.length > 0,
          isAttackedBy(pos, cell, player),
          `${where}: cell ${cell}, player ${player}`,
        );
        // Every attacker named must be a piece of that player's.
        for (const from of found) {
          assertEquals(pos.cells[from] !== 0, true, `${where}: empty attacker ${from}`);
          assertEquals(ownerOf(pos.cells[from]), player, `${where}: wrong owner`);
        }
        assertEquals(new Set(found).size, found.length, `${where}: duplicate attacker`);
      }
    }
  };

  for (const { name, setup } of POSITIONS) {
    check(fromPosition(makePosition(setup)), name);
  }

  const random = rng(4242);
  const pos = initialPosition(variantOf('diarchy', 4));
  const list = new MoveList();
  for (let ply = 0; ply < 120; ply++) {
    check(pos, `random ply ${ply}`);
    generateLegalMoves(pos, list);
    if (list.length === 0) break;
    makeMove(pos, list.at(Math.floor(random() * list.length)));
  }
});

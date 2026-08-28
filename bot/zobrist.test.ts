/**
 * The property that matters for a Zobrist hash is that the cheap way of computing it and
 * the honest way agree. Everything the transposition table does rests on it, and a
 * disagreement does not crash — it makes the search read one position's answer out of
 * another position's slot and play the move that belongs to a game it is not in.
 */

import { assertEquals, assertNotEquals } from '@std/assert';

import {
  FORMATION_NAMES,
  formationInfo,
  type FormationName,
  fromPosition,
  generateLegalMoves,
  initialPosition,
  makeMove,
  makePosition,
  MoveList,
  unmakeMove,
  unpackMove,
  type Variant,
} from '@gok/engine';

import { hashInto, hashPosition, xorMove } from './zobrist.ts';
import { repetitionHistory } from './search.ts';

const variantOf = (formation: FormationName, spawns = 8): Variant => ({
  radius: Math.max(formationInfo(formation).minRadius, 4),
  formation,
  spawnsAvailable: spawns,
  timeInitialMs: 600_000,
  timeIncrementMs: 5_000,
  stakes: 0,
});

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

Deno.test('the incremental hash matches a hash computed from scratch, every ply', () => {
  const scratch = new Int32Array(2);

  for (const formation of FORMATION_NAMES) {
    const variant = variantOf(formation);
    const pos = initialPosition(variant);
    const running = new Int32Array(2);
    hashInto(pos, running);

    const random = rng(20260828);
    const list = new MoveList();

    for (let ply = 0; ply < 200; ply++) {
      generateLegalMoves(pos, list);
      if (list.length === 0) break;

      const move = list.at(Math.floor(random() * list.length));
      xorMove(pos, move, running);
      makeMove(pos, move);

      hashInto(pos, scratch);
      assertEquals(
        [running[0], running[1]],
        [scratch[0], scratch[1]],
        `${formation}: hash drifted at ply ${ply} after ${
          JSON.stringify(unpackMove(move))
        }`,
      );
    }
  }
});

Deno.test('xorMove undoes itself, so unmaking restores the hash exactly', () => {
  // `unmakeMove` has no matching un-hash: the same call that applied the delta is asked
  // to apply it again against the restored position. If those two readings could ever
  // differ, the hash would rot over a search rather than fail at once.
  const variant = variantOf('triarchy', 6);
  const pos = initialPosition(variant);
  const hash = new Int32Array(2);
  hashInto(pos, hash);

  const before = [hash[0], hash[1]];
  const list = new MoveList();
  generateLegalMoves(pos, list);
  assertEquals(list.length > 1, true);

  for (let i = 0; i < list.length; i++) {
    const move = list.at(i);
    xorMove(pos, move, hash);
    const undo = makeMove(pos, move);
    unmakeMove(pos, move, undo);
    xorMove(pos, move, hash);
    assertEquals([hash[0], hash[1]], before, `move ${i} left the hash changed`);
  }
});

Deno.test('spawns in hand are part of the position, and part of the hash', () => {
  // RULES.md §8.1: the same pieces on the same cells with different spawns remaining is a
  // different position. A hash that ignored them would let the table hand back a line
  // that depended on pawns the player no longer has.
  const variant = variantOf('monarchy');
  const pieces = { '0,0,0': 'k0', '2,0,-2': 'k1' } as const;

  const withNine = fromPosition(makePosition({
    variant,
    playerToMove: 0,
    spawnsAvailable: [9, 9],
    pieces,
  }));
  const withTwo = fromPosition(makePosition({
    variant,
    playerToMove: 0,
    spawnsAvailable: [2, 9],
    pieces,
  }));

  assertNotEquals(
    Array.from(hashPosition(withNine)),
    Array.from(hashPosition(withTwo)),
  );
});

Deno.test('the side to move is part of the hash', () => {
  const variant = variantOf('monarchy');
  const build = (playerToMove: 0 | 1) =>
    hashPosition(fromPosition(makePosition({
      variant,
      playerToMove,
      spawnsAvailable: [3, 3],
      pieces: { '0,0,0': 'k0', '2,0,-2': 'k1' },
    })));

  assertNotEquals(Array.from(build(0)), Array.from(build(1)));
});

Deno.test('repetitionHistory reports the positions a game visited, and moves nothing', () => {
  const variant = variantOf('monarchy');
  const pos = initialPosition(variant);
  const cellsBefore = Array.from(pos.cells);

  const random = rng(7);
  const list = new MoveList();
  const moves = [];
  for (let ply = 0; ply < 12; ply++) {
    generateLegalMoves(pos, list);
    const move = list.at(Math.floor(random() * list.length));
    moves.push(unpackMove(move));
    makeMove(pos, move);
  }

  const start = initialPosition(variant);
  const seen = repetitionHistory(start, moves);

  // The opening position plus every position after a move, minus any that recurred.
  assertEquals(seen.size <= moves.length + 1, true);
  assertEquals(seen.size >= 2, true);

  // Replaying must not have left the caller's position somewhere else.
  assertEquals(Array.from(start.cells), cellsBefore);

  // The position the game actually reached is one of them.
  const final = hashPosition(pos);
  assertEquals(seen.get(final[0]), final[1]);
});

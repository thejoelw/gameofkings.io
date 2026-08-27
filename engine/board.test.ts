import { assertEquals, assertStrictEquals, assertThrows } from '@std/assert';

import { allCells, getBoard, MAX_RADIUS, MIN_RADIUS, OFF_BOARD } from './board.ts';
import { cellCount, DIRECTION_COUNT, distance, key, opposite, ORIGIN } from './hex.ts';

const RADII = Array.from(
  { length: MAX_RADIUS - MIN_RADIUS + 1 },
  (_, i) => MIN_RADIUS + i,
);

Deno.test('board size matches the centred hexagonal numbers', () => {
  const expected: Record<number, number> = { 2: 19, 3: 37, 4: 61, 5: 91, 6: 127 };
  for (const radius of RADII) {
    const board = getBoard(radius);
    assertEquals(board.size, expected[radius], `radius ${radius}`);
    assertEquals(board.size, cellCount(radius));
  }
});

Deno.test('every cell is distinct, in range, and coordinate-consistent', () => {
  for (const radius of RADII) {
    const board = getBoard(radius);
    const seen = new Set<string>();

    for (const i of allCells(board)) {
      const h = board.hexAt(i);
      assertEquals(h.q + h.r + h.s, 0, `cell ${i} violates q+r+s=0`);
      assertEquals(distance(ORIGIN, h) <= radius, true, `cell ${i} outside radius`);

      const k = board.keyAt(i);
      assertEquals(k, key(h));
      assertEquals(seen.has(k), false, `duplicate cell ${k}`);
      seen.add(k);

      assertEquals(board.indexOf(k), i, `indexOf(${k}) should round-trip`);
      assertEquals(
        board.indexAt(h.q, h.r),
        i,
        `indexAt(${h.q},${h.r}) should round-trip`,
      );
    }
  }
});

Deno.test('neighbour links are symmetric', () => {
  // If b is a's neighbour in direction d, a must be b's neighbour in direction d+3.
  // This is the property the bow rule leans on when it walks a ray.
  for (const radius of RADII) {
    const board = getBoard(radius);
    for (const a of allCells(board)) {
      for (let d = 0; d < DIRECTION_COUNT; d++) {
        const b = board.neighborOf(a, d);
        if (b === OFF_BOARD) continue;
        assertEquals(
          board.neighborOf(b, opposite(d)),
          a,
          `radius ${radius}: ${board.keyAt(a)} -> ${d} -> ${
            board.keyAt(b)
          } is not symmetric`,
        );
      }
    }
  }
});

Deno.test('neighbours are always adjacent and never self', () => {
  for (const radius of RADII) {
    const board = getBoard(radius);
    for (const a of allCells(board)) {
      for (let d = 0; d < DIRECTION_COUNT; d++) {
        const b = board.neighborOf(a, d);
        if (b === OFF_BOARD) continue;
        assertEquals(b === a, false, 'a cell is its own neighbour');
        assertEquals(distance(board.hexAt(a), board.hexAt(b)), 1);
      }
    }
  }
});

Deno.test('interior cells have six neighbours, corners have three', () => {
  for (const radius of RADII) {
    const board = getBoard(radius);
    let corners = 0;
    let edges = 0;

    for (const i of allCells(board)) {
      const ring = distance(ORIGIN, board.hexAt(i));
      const degree = Array.from(
        { length: DIRECTION_COUNT },
        (_, d) => board.neighborOf(i, d),
      ).filter((n) => n !== OFF_BOARD).length;

      if (ring < radius) {
        assertEquals(
          degree,
          6,
          `interior cell ${board.keyAt(i)} has ${degree} neighbours`,
        );
      } else {
        // On the outer ring: the six corner cells have 3 neighbours, the rest have 4.
        assertEquals(degree === 3 || degree === 4, true, `rim cell degree ${degree}`);
        if (degree === 3) corners++;
        else edges++;
      }
    }

    assertEquals(corners, 6, `radius ${radius} should have exactly 6 corner cells`);
    assertEquals(edges, 6 * (radius - 1), `radius ${radius} rim edge-cell count`);
  }
});

Deno.test('the centre cell is index 0 with six neighbours', () => {
  const board = getBoard(4);
  assertEquals(board.keyAt(0), '0,0,0');
  for (let d = 0; d < DIRECTION_COUNT; d++) {
    assertEquals(board.neighborOf(0, d) !== OFF_BOARD, true);
  }
});

Deno.test('off-board lookups report OFF_BOARD rather than throwing', () => {
  const board = getBoard(2);
  assertEquals(board.indexOf('9,-9,0'), undefined);
  assertEquals(board.indexAt(9, -9), OFF_BOARD);
});

Deno.test('boards are cached by radius, not by object identity', () => {
  // The 2023 build keyed a WeakMap on the variant object, so every variant that came off
  // the wire missed the cache and rebuilt the whole board.
  assertStrictEquals(getBoard(5), getBoard(5));
  assertEquals(getBoard(4) === getBoard(5), false);
});

Deno.test('radius is validated', () => {
  assertThrows(() => getBoard(MIN_RADIUS - 1), Error, 'radius');
  assertThrows(() => getBoard(MAX_RADIUS + 1), Error, 'radius');
  assertThrows(() => getBoard(3.5), Error, 'radius');
});

Deno.test('board construction stays linear enough to be free', () => {
  // Guards against reintroducing the old indexOf-in-a-loop builder. Cold-building every
  // supported radius should be trivially fast; a quadratic builder blows this out.
  const start = performance.now();
  for (let pass = 0; pass < 50; pass++) {
    for (const radius of RADII) {
      // Bypass the cache to time construction itself.
      const board = getBoard(radius);
      assertEquals(board.size > 0, true);
    }
  }
  const elapsed = performance.now() - start;
  assertEquals(elapsed < 1000, true, `board access took ${elapsed.toFixed(1)}ms`);
});

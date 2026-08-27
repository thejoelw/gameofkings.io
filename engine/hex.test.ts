import { assertEquals, assertThrows } from '@std/assert';

import {
  add,
  cellCount,
  CORNERS,
  DIRECTIONS,
  distance,
  hex,
  key,
  neighbor,
  opposite,
  ORIGIN,
  parseKey,
  spiral,
  toPixel,
} from './hex.ts';

Deno.test('directions are unit steps that sum to zero', () => {
  for (const d of DIRECTIONS) {
    assertEquals(d.q + d.r + d.s, 0, `direction ${key(d)} violates q+r+s=0`);
    assertEquals(distance(ORIGIN, d), 1, `direction ${key(d)} is not one cell`);
  }
  const sum = DIRECTIONS.reduce(add, ORIGIN);
  assertEquals(key(sum), '0,0,0', 'the six directions should cancel out');
});

Deno.test('directions are in rotational order', () => {
  // Consecutive directions must be adjacent to each other; this is what makes the
  // `+2 / +3 / +4` offsets in the bow rule mean "120 degrees around".
  for (let d = 0; d < 6; d++) {
    const a = DIRECTIONS[d];
    const b = DIRECTIONS[(d + 1) % 6];
    assertEquals(
      distance(a, b),
      1,
      `directions ${d} and ${(d + 1) % 6} are not adjacent`,
    );
  }
});

Deno.test('opposite is the reverse step', () => {
  for (let d = 0; d < 6; d++) {
    assertEquals(key(add(DIRECTIONS[d], DIRECTIONS[opposite(d)])), '0,0,0');
    assertEquals(opposite(opposite(d)), d);
  }
});

Deno.test('spiral produces the right number of distinct in-range cells', () => {
  for (let radius = 0; radius <= 6; radius++) {
    const cells = [...spiral(radius)];
    assertEquals(cells.length, cellCount(radius), `radius ${radius} cell count`);

    const keys = new Set(cells.map(key));
    assertEquals(keys.size, cells.length, `radius ${radius} produced duplicate cells`);

    for (const c of cells) {
      assertEquals(c.q + c.r + c.s, 0, `${key(c)} violates q+r+s=0`);
      const d = distance(ORIGIN, c);
      assertEquals(d <= radius, true, `${key(c)} is outside radius ${radius}`);
    }
  }
});

Deno.test('spiral is ordered centre-outward', () => {
  let previous = -1;
  for (const c of spiral(5)) {
    const ring = distance(ORIGIN, c);
    assertEquals(ring >= previous, true, `ring order went backwards at ${key(c)}`);
    previous = ring;
  }
});

Deno.test('spiral rejects a negative radius', () => {
  assertThrows(() => [...spiral(-1)]);
});

Deno.test('pixel layout matches the honeycomb geometry the old client used', () => {
  // Regression pins: dumped from the 2023 build before honeycomb-grid was dropped, so
  // existing board artwork and hand-tuned viewBoxes still frame correctly.
  const round = (n: number) => Number(n.toFixed(4));
  assertEquals(toPixel(hex(0, 0)), { x: 0, y: 0 });

  const ne = toPixel(hex(1, -1));
  assertEquals([round(ne.x), round(ne.y)], [0.866, -1.5]);

  const e = toPixel(hex(1, 0));
  assertEquals([round(e.x), round(e.y)], [1.7321, 0]);
});

Deno.test('cells tile without gaps or overlap', () => {
  // Neighbouring centres are exactly one cell apart in pixel space: sqrt(3) for a
  // pointy-top hex of circumradius 1.
  const expected = Math.sqrt(3);
  for (let d = 0; d < 6; d++) {
    const a = toPixel(ORIGIN);
    const b = toPixel(DIRECTIONS[d]);
    const gap = Math.hypot(b.x - a.x, b.y - a.y);
    assertEquals(Number(gap.toFixed(9)), Number(expected.toFixed(9)));
  }
});

Deno.test('corners describe a pointy-top hex of circumradius 1', () => {
  assertEquals(CORNERS.length, 6);
  for (const c of CORNERS) {
    assertEquals(Number(Math.hypot(c.x, c.y).toFixed(9)), 1);
  }
  // Pointy-top: a vertex straight up and a vertex straight down, none straight sideways.
  const ys = CORNERS.map((c) => Number(c.y.toFixed(6)));
  assertEquals(ys.includes(1), true, 'expected a vertex at the top');
  assertEquals(ys.includes(-1), true, 'expected a vertex at the bottom');
});

Deno.test('key and parseKey round-trip', () => {
  for (const c of spiral(3)) {
    assertEquals(parseKey(key(c)), c);
  }
});

Deno.test('parseKey rejects malformed input', () => {
  assertThrows(() => parseKey('1,2'), Error, 'Malformed');
  assertThrows(() => parseKey('1,2,3,4'), Error, 'Malformed');
  assertThrows(() => parseKey('a,b,c'), Error, 'Malformed');
  assertThrows(() => parseKey('1,1,1'), Error, 'q + r + s must be 0');
});

Deno.test('neighbor walks one cell', () => {
  const start = hex(2, -1);
  for (let d = 0; d < 6; d++) {
    assertEquals(distance(start, neighbor(start, d)), 1);
  }
});

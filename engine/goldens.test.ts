/**
 * The new engine against the frozen perft goldens.
 *
 * These counts were generated from the 2023 oracle and committed before this engine
 * existed. If a case here fails, the engine is wrong — do not regenerate the goldens to
 * make it pass. See `engine/tools/gen_goldens.ts`.
 */

import { assertEquals } from '@std/assert';

import { divideFast, perftFast } from './perft_fast.ts';
import { fromPosition, initialPosition } from './position.ts';
import { makePosition } from './setup.ts';
import { POSITIONS } from './testing/positions.ts';
import type { PerftCase, PerftGoldens } from './perft.ts';

const load = async (name: string): Promise<PerftGoldens> =>
  JSON.parse(await Deno.readTextFile(new URL(`./goldens/${name}.json`, import.meta.url)));

type NamedPerftCase = PerftCase & { name: string; asserts: string };

const openings = await load('openings');
const positionCases = (await load('positions')).cases as NamedPerftCase[];

/**
 * Report a mismatch by naming the responsible first move rather than just the total.
 * The difference between "something changed" and "the bow from 1,-2,1 is one move out".
 */
function explain(
  label: string,
  expected: PerftCase,
  actual: number,
  actualDivide: Record<string, number>,
): string {
  const lines = [`${label}: expected ${expected.nodes} nodes, got ${actual}`];
  const keys = [
    ...new Set([...Object.keys(expected.divide), ...Object.keys(actualDivide)]),
  ].sort();
  for (const k of keys) {
    const want = expected.divide[k];
    const got = actualDivide[k];
    if (want !== got) {
      lines.push(
        `    ${k}: expected ${want ?? '(not generated)'}, got ${
          got ?? '(not generated)'
        }`,
      );
    }
  }
  return lines.join('\n');
}

Deno.test('opening perft matches the goldens', () => {
  assertEquals(openings.cases.length > 0, true, 'no opening goldens loaded');

  for (const c of openings.cases) {
    const label = `${c.variant.formation} r${c.variant.radius} depth ${c.depth}`;
    const pos = initialPosition(c.variant);
    const nodes = perftFast(pos, c.depth);

    if (nodes !== c.nodes) {
      throw new Error(
        explain(label, c, nodes, divideFast(initialPosition(c.variant), c.depth)),
      );
    }
  }
});

Deno.test('opening divide matches the goldens move for move', () => {
  // Matching totals with a differing breakdown would mean two compensating errors.
  // Checking the breakdown at the shallow depths rules that out cheaply.
  for (const c of openings.cases.filter((x) => x.depth <= 2)) {
    const label = `${c.variant.formation} r${c.variant.radius} depth ${c.depth}`;
    const actual = divideFast(initialPosition(c.variant), c.depth);
    assertEquals(actual, c.divide, `${label} divide mismatch`);
  }
});

Deno.test('hand-built position perft matches the goldens', () => {
  assertEquals(positionCases.length > 0, true, 'no position goldens loaded');

  const setups = new Map(POSITIONS.map((p) => [p.name, p.setup]));

  for (const c of positionCases) {
    const setup = setups.get(c.name);
    if (!setup) throw new Error(`Golden references unknown position ${c.name}`);

    const label = `${c.name} depth ${c.depth}`;
    const pos = fromPosition(makePosition(setup));
    const nodes = perftFast(pos, c.depth);

    if (nodes !== c.nodes) {
      throw new Error(
        explain(label, c, nodes, divideFast(fromPosition(makePosition(setup)), c.depth)),
      );
    }
  }
});

Deno.test('hand-built position divide matches the goldens move for move', () => {
  const setups = new Map(POSITIONS.map((p) => [p.name, p.setup]));

  for (const c of positionCases.filter((x) => x.depth <= 2)) {
    const setup = setups.get(c.name)!;
    const actual = divideFast(fromPosition(makePosition(setup)), c.depth);
    assertEquals(actual, c.divide, `${c.name} depth ${c.depth} divide mismatch`);
  }
});

Deno.test('every named position is covered by a golden', () => {
  const covered = new Set(positionCases.map((c) => c.name));
  for (const p of POSITIONS) {
    assertEquals(covered.has(p.name), true, `position ${p.name} has no golden`);
  }
});

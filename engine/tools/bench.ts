/**
 * Oracle versus new engine on identical perft workloads. Dev tool.
 *
 *   deno run --allow-read engine/tools/bench.ts
 */

import { oracleDriver } from '../oracle/driver.ts';
import { perft } from '../perft.ts';
import { perftFast } from '../perft_fast.ts';
import { initialPosition } from '../position.ts';
import type { FormationName, Variant } from '../types.ts';

const variantOf = (formation: FormationName, radius: number): Variant => ({
  radius,
  formation,
  spawnsAvailable: 12,
  timeInitialMs: 900_000,
  timeIncrementMs: 15_000,
  stakes: 1,
});

const CASES: [FormationName, number, number][] = [
  ['monarchy', 4, 5],
  ['diarchy', 4, 4],
  ['triarchy', 4, 4],
  ['colonies', 6, 4],
];

const fmt = (n: number) => n.toLocaleString('en-US');

console.log('case                    nodes      oracle        new     speedup');
console.log('-------------------------------------------------------------------');

for (const [formation, radius, depth] of CASES) {
  const variant = variantOf(formation, radius);

  const t0 = performance.now();
  const a = perft(oracleDriver, oracleDriver.initial(variant), depth);
  const oracleMs = performance.now() - t0;

  const t1 = performance.now();
  const b = perftFast(initialPosition(variant), depth);
  const newMs = performance.now() - t1;

  if (a !== b) throw new Error(`${formation}: oracle ${a} != new ${b}`);

  console.log(
    `${formation} r${radius} d${depth}`.padEnd(20) +
      fmt(a).padStart(11) +
      `${oracleMs.toFixed(0)}ms`.padStart(12) +
      `${newMs.toFixed(0)}ms`.padStart(11) +
      `${(oracleMs / newMs).toFixed(1)}x`.padStart(12),
  );
}

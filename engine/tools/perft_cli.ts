/**
 * Perft explorer. Dev tool, not part of the build.
 *
 *   deno task perft                                  # survey every formation
 *   deno task perft --formation monarchy --radius 4 --depth 4
 *   deno task perft --formation diarchy --divide --depth 3
 *   deno task perft --engine new                     # run the new engine instead
 */

import { oracleDriver } from '../oracle/driver.ts';
import { divide, perft, type PerftDriver } from '../perft.ts';
import { FORMATION_NAMES, type FormationName, type Variant } from '../types.ts';
import { formationInfo } from '../formations.ts';

const args = Deno.args;
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? undefined : args[i + 1];
};
const has = (name: string) => args.includes(`--${name}`);

export const variantFor = (
  formation: FormationName,
  radius: number,
  spawns = 12,
): Variant => ({
  radius,
  formation,
  spawnsAvailable: spawns,
  timeInitialMs: 15 * 60 * 1000,
  timeIncrementMs: 15 * 1000,
  stakes: 1,
});

const driver: PerftDriver<unknown> = oracleDriver as PerftDriver<unknown>;

const fmt = (n: number) => n.toLocaleString('en-US');

function run(variant: Variant, depth: number) {
  const state = driver.initial(variant);
  const t0 = performance.now();
  const nodes = perft(driver, state, depth);
  const ms = performance.now() - t0;
  const rate = ms > 0 ? Math.round(nodes / (ms / 1000)) : 0;

  console.log(
    `${variant.formation.padEnd(9)} r${variant.radius}  depth ${depth}  ` +
      `${fmt(nodes).padStart(12)} nodes  ${ms.toFixed(0).padStart(7)} ms  ` +
      `${fmt(rate).padStart(9)} n/s`,
  );
  return { nodes, ms };
}

if (import.meta.main) {
  const formation = flag('formation') as FormationName | undefined;
  const radius = flag('radius') ? Number(flag('radius')) : undefined;
  const maxDepth = Number(flag('depth') ?? 3);
  const spawns = Number(flag('spawns') ?? 12);

  console.log(`driver: ${driver.name}\n`);

  if (has('divide')) {
    const v = variantFor(formation ?? 'monarchy', radius ?? 4, spawns);
    const counts = divide(driver, v, driver.initial(v), maxDepth);
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    for (const [k, n] of Object.entries(counts).sort()) {
      console.log(`  ${k.padEnd(28)} ${fmt(n).padStart(12)}`);
    }
    console.log(`  ${'TOTAL'.padEnd(28)} ${fmt(total).padStart(12)}`);
  } else {
    const formations = formation ? [formation] : FORMATION_NAMES;
    for (const f of formations) {
      const radii = radius ? [radius] : [formationInfo(f).minRadius, 4];
      for (const r of [...new Set(radii)]) {
        if (r < formationInfo(f).minRadius) continue;
        for (let d = 1; d <= maxDepth; d++) {
          const { ms } = run(variantFor(f, r, spawns), d);
          // Stop deepening this variant once a single depth gets slow.
          if (ms > 20_000) {
            console.log(`  (stopping: depth ${d} took ${(ms / 1000).toFixed(1)}s)`);
            break;
          }
        }
        console.log('');
      }
    }
  }
}

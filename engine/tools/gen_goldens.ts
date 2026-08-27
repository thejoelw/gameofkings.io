/**
 * Generate the perft golden files from the 2023 oracle.
 *
 *   deno task goldens
 *
 * Run this ONCE, before the new engine exists, and commit the result. The goldens are
 * the specification made executable: after this point the oracle's job is done and the
 * new engine is validated against the files, not against the old code.
 *
 * Regenerating them later would defeat the entire purpose — if a rewrite changes a
 * count, the count is what should be believed, not the rewrite. The only legitimate
 * reason to regenerate is a deliberate, documented rules change, which must also update
 * RULES.md in the same commit.
 *
 * Depth is chosen adaptively per case against a time budget, so the committed suite runs
 * fast while still going as deep as each position affords.
 */

import { oracleDriver, toLegacy } from '../oracle/driver.ts';
import { divide, perft, type PerftCase, type PerftGoldens } from '../perft.ts';
import { formationInfo } from '../formations.ts';
import { makePosition } from '../setup.ts';
import { POSITIONS } from '../testing/positions.ts';
import { FORMATION_NAMES, type FormationName, type Variant } from '../types.ts';
import type { LegacyBoardState } from '../oracle/legacy_movegen.ts';

/** Stop deepening a case once one depth costs more than this. */
const BUDGET_MS = 1_500;
const MAX_DEPTH = 5;

const openingVariant = (formation: FormationName, radius: number): Variant => ({
  radius,
  formation,
  spawnsAvailable: 12,
  timeInitialMs: 15 * 60 * 1000,
  timeIncrementMs: 15 * 1000,
  stakes: 1,
});

function deepen(
  label: string,
  variant: Variant,
  state: LegacyBoardState,
  emit: (c: PerftCase) => void,
) {
  for (let depth = 1; depth <= MAX_DEPTH; depth++) {
    const t0 = performance.now();
    const nodes = perft(oracleDriver, state, depth);
    const ms = performance.now() - t0;

    emit({
      variant,
      depth,
      nodes,
      divide: divide(oracleDriver, variant, state, depth),
    });

    console.log(
      `  ${label} depth ${depth}: ${nodes.toLocaleString('en-US').padStart(12)} nodes ` +
        `(${ms.toFixed(0)}ms)`,
    );

    if (ms > BUDGET_MS) {
      console.log(`  ${label}: stopping, depth ${depth} cost ${(ms / 1000).toFixed(1)}s`);
      break;
    }
  }
}

// --- openings -------------------------------------------------------------

console.log('openings:');
const openings: PerftCase[] = [];

for (const formation of FORMATION_NAMES) {
  const min = formationInfo(formation).minRadius;
  // Smallest legal board, a mid board, and the largest — board size changes rim
  // degree and ray length, so all three are worth pinning.
  for (const radius of [...new Set([min, 4, 6])]) {
    if (radius < min) continue;
    const variant = openingVariant(formation, radius);
    deepen(
      `${formation} r${radius}`,
      variant,
      oracleDriver.initial(variant),
      (c) => openings.push(c),
    );
  }
}

// --- hand-built positions -------------------------------------------------

console.log('\npositions:');
const positions: (PerftCase & { name: string; asserts: string })[] = [];

for (const { name, asserts, setup } of POSITIONS) {
  const state = toLegacy(makePosition(setup));
  deepen(name, setup.variant, state, (c) => positions.push({ ...c, name, asserts }));
}

// --- write ----------------------------------------------------------------

const header = {
  generatedBy: 'engine/oracle/legacy_movegen.ts (verbatim port of the 2023 build)',
  generatedAt: new Date().toISOString(),
  note:
    'Frozen specification. Do not regenerate to make a failing test pass — if the new ' +
    'engine disagrees with these counts, the engine is wrong. Regenerate only for a ' +
    'deliberate rules change, alongside an update to engine/RULES.md.',
};

const openingGoldens: PerftGoldens = { ...header, cases: openings };
const positionGoldens = { ...header, cases: positions };

await Deno.mkdir('engine/goldens', { recursive: true });
await Deno.writeTextFile(
  'engine/goldens/openings.json',
  JSON.stringify(openingGoldens, null, 2) + '\n',
);
await Deno.writeTextFile(
  'engine/goldens/positions.json',
  JSON.stringify(positionGoldens, null, 2) + '\n',
);

console.log(
  `\nwrote ${openings.length} opening cases and ${positions.length} position cases`,
);

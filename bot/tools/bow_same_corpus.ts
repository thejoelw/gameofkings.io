/**
 * EXPERIMENT BRANCH — do not merge to main.
 *
 * Bow density of the *same* positions under each rule.
 *
 * The main report measures each ruleset over the games that ruleset played, which
 * conflates two different things: what the rule does to a position, and where the rule
 * leads play. Holding the corpus fixed separates them, and the gap between the two turned
 * out to be most of the effect — dropped into baseline positions the variants barely
 * change anything, while play under them reorganises hard.
 *
 *   deno run --allow-read bot/tools/bow_same_corpus.ts
 */
import { type BowBehindRule, setBowBehindRule } from '../../engine/movegen.ts';
import { openingBook, playGame, replayPositions } from './selfplay.ts';
import { positionStats } from './metrics.ts';
import { DEFAULT_CONFIG } from './ruleset_report.ts';
import type { Variant } from '@gok/engine';

const v: Variant = {
  radius: 4,
  formation: 'monarchy',
  spawnsAvailable: 12,
  timeInitialMs: 900_000,
  timeIncrementMs: 15_000,
  stakes: 1,
};

// One fixed corpus, generated under the shipped rules.
setBowBehindRule('empty');
const book = openingBook(v, { count: 10, plies: 6, seed: DEFAULT_CONFIG.seed });
const corpus = [];
for (const o of book) {
  const r = playGame(v, o, [{ label: 'a', maxNodes: 16000 }, {
    label: 'b',
    maxNodes: 16000,
  }], { maxPlies: 400 });
  corpus.push(...replayPositions(v, r, 8, 12));
}
console.log(`corpus: ${corpus.length} positions, all generated under 'empty'\n`);
console.log(
  'rule'.padEnd(10) + 'branching'.padStart(10) + 'bow shots'.padStart(10) +
    'live bows'.padStart(11) + 'has a bow'.padStart(11),
);
for (const rule of ['empty', 'friendly', 'enemy', 'any'] as BowBehindRule[]) {
  setBowBehindRule(rule);
  let moves = 0, glides = 0, bows = 0, withBow = 0;
  for (const p of corpus) {
    const s = positionStats(p);
    moves += s.branching;
    glides += s.glides;
    bows += s.bows;
    if (s.bows > 0) withBow++;
  }
  const n = corpus.length;
  console.log(
    `${rule.padEnd(10)} ${(moves / n).toFixed(1).padStart(10)} ` +
      `${(glides / moves * 100).toFixed(1).padStart(9)}% ${
        (bows / n).toFixed(2).padStart(10)
      } ` +
      `${(withBow / n * 100).toFixed(1).padStart(9)}%`,
  );
}

/**
 * EXPERIMENT BRANCH — do not merge to main.
 *
 * Capture density under each pawn rule, over one fixed corpus generated under the
 * shipped rule, so the rule's effect on a position is separated from where the rule
 * leads play.
 *
 * The duplicate count is the load-bearing column. RULES.md §4.1 requires a move to
 * appear exactly once, and routing both the step branch and the bow branch through a
 * single `stepCaptureAllowed` predicate is what keeps that true whichever pawn rule is
 * set — the bow branch emits precisely what the step branch refused. A non-zero count
 * here means that pairing has come apart.
 *
 *   deno run --allow-read bot/tools/pawn_probe.ts
 */
import {
  generateLegalMoves,
  MoveList,
  type PawnCaptureRule,
  setPawnCaptureRule,
} from '../../engine/movegen.ts';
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

setPawnCaptureRule('restricted');
const book = openingBook(v, { count: 10, plies: 6, seed: DEFAULT_CONFIG.seed });
const corpus = [];
for (const o of book) {
  const r = playGame(v, o, [{ label: 'a', maxNodes: 16000 }, {
    label: 'b',
    maxNodes: 16000,
  }], { maxPlies: 400 });
  corpus.push(...replayPositions(v, r, 8, 12));
}
console.log(`corpus: ${corpus.length} positions, generated under 'restricted'\n`);
console.log(
  'rule'.padEnd(12) + 'branching'.padStart(10) + 'captures'.padStart(10) +
    'bow shots'.padStart(11) + 'dup moves'.padStart(11),
);

for (const rule of ['restricted', 'free', 'supported'] as PawnCaptureRule[]) {
  setPawnCaptureRule(rule);
  let moves = 0, caps = 0, glides = 0, dups = 0;
  const list = new MoveList();
  for (const p of corpus) {
    const s = positionStats(p);
    moves += s.branching;
    caps += s.captures;
    glides += s.glides;
    // RULES.md 4.1: a move must appear exactly once whatever the pawn rule is.
    generateLegalMoves(p, list);
    const seen = new Set<number>();
    for (let i = 0; i < list.length; i++) {
      if (seen.has(list.at(i))) dups++;
      seen.add(list.at(i));
    }
  }
  const n = corpus.length;
  console.log(
    rule.padEnd(12) + (moves / n).toFixed(1).padStart(10) +
      `${(caps / moves * 100).toFixed(2)}%`.padStart(10) +
      `${(glides / moves * 100).toFixed(1)}%`.padStart(11) +
      String(dups).padStart(11),
  );
}

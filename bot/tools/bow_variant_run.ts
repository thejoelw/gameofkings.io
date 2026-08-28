/**
 * EXPERIMENT BRANCH — do not merge to main.
 *
 * Sets the bow behind-cell rule, then runs the report against it. The harness itself
 * stays ignorant of rule variants on purpose (see `ruleset_report.ts`); this is the shim
 * that pairs one engine edit with one `--label`, and it exists only so long as the
 * `setBowBehindRule` switch in `engine/movegen.ts` does.
 *
 *   deno run --allow-read --allow-write bot/tools/bow_variant_run.ts <rule> <out.json>
 *
 * The four reports in `reports/v2/` were produced by:
 *
 *   for r in empty friendly enemy any; do
 *     deno run --allow-read --allow-write \
 *       bot/tools/bow_variant_run.ts $r reports/v2/$r.json &
 *   done
 */
import { type BowBehindRule, setBowBehindRule } from '../../engine/movegen.ts';
import { DEFAULT_CONFIG, formatReport, runReport } from './ruleset_report.ts';

const [rule, out] = Deno.args as [BowBehindRule, string];
setBowBehindRule(rule);

const report = runReport({
  ...DEFAULT_CONFIG,
  label: rule,
  // Sized to put the insight rate's 95% interval near +/-2pp, which needs ~1500
  // positions. Same seed as the first run, so its 30 openings are the leading 30 of
  // these 50 and the earlier result is nested inside this one rather than beside it.
  openings: 50,
  sampleStride: 10,
  // A cap, not a target: the thinning stride is `ceil(corpus / positions)`, so anything
  // below the corpus size halves the sample instead of trimming it. Set high enough
  // that every position the games produced is profiled.
  positions: 3000,
});
console.log(formatReport(report));
Deno.writeTextFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
console.error(`wrote ${out}`);

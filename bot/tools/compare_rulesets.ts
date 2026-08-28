/**
 * Put ruleset reports side by side.
 *
 *     deno task ruleset:compare reports/*.json
 *
 * The first file is the baseline; every other column is read as a change from it. That
 * is the only way these numbers mean anything — an insight rate of 14% is not good or
 * bad on its own, it is higher or lower than the rules you already have.
 *
 * Reports built with different configs are refused rather than compared. Two runs that
 * used different formations, seeds or ladders differ for reasons that have nothing to do
 * with the rules, and a table that lined them up anyway would be actively misleading.
 */

import type { Report } from './ruleset_report.ts';

interface Row {
  readonly name: string;
  readonly of: (r: Report) => number;
  readonly format: (x: number) => string;
  /**
   * Which direction is better, for the arrow. `0` means it is a cost or a neutral
   * descriptor rather than a score — branching is not something to maximise.
   */
  readonly good: 1 | -1 | 0;
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const fix = (d: number) => (x: number) => x.toFixed(d);

const ROWS: readonly Row[] = [
  {
    name: 'branching (mean)',
    of: (r) => r.guardrails.meanBranching,
    format: fix(1),
    good: 0,
  },
  {
    name: 'branching (max)',
    of: (r) => r.guardrails.maxBranching,
    format: fix(0),
    good: 0,
  },
  {
    name: 'captures / moves',
    of: (r) => r.guardrails.captureFraction,
    format: pct,
    good: 0,
  },
  {
    name: 'bow shots / moves',
    of: (r) => r.guardrails.glideFraction,
    format: pct,
    good: 0,
  },
  { name: 'live bows / posn', of: (r) => r.guardrails.meanBows, format: fix(2), good: 0 },
  { name: 'posns with a bow', of: (r) => r.guardrails.bowLiveRate, format: pct, good: 0 },
  { name: 'decisive', of: (r) => r.health.decisiveRate, format: pct, good: 1 },
  { name: 'unfinished', of: (r) => r.health.unfinishedRate, format: pct, good: -1 },
  {
    name: 'first-player score',
    of: (r) => r.health.firstPlayerScore,
    format: fix(3),
    good: 0,
  },
  { name: 'mean game plies', of: (r) => r.health.meanPlies, format: fix(0), good: 0 },
  { name: 'Elo per doubling', of: (r) => r.eloPerDoubling, format: fix(0), good: 1 },
  { name: 'insight rate', of: (r) => r.insight.insightRate, format: pct, good: 1 },
  { name: 'cliff rate', of: (r) => r.insight.cliffRate, format: pct, good: -1 },
  {
    name: 'mean settle depth',
    of: (r) => r.insight.meanSettleDepth,
    format: fix(2),
    good: 0,
  },
  { name: 'mean ramp', of: (r) => r.insight.meanRamp, format: fix(2), good: 1 },
  {
    name: 'median swing (cp)',
    of: (r) => r.insight.medianSwing,
    format: fix(0),
    good: 0,
  },
  // Threshold-free, over every profiled position. `insightRate` and `cliffRate` can
  // both move simply by shuffling positions across a line drawn by hand; these cannot,
  // so where the two disagree these are the ones to believe.
  { name: 'swing p50 (cp)', of: (r) => r.insight.swingP50, format: fix(0), good: 0 },
  { name: 'swing p75 (cp)', of: (r) => r.insight.swingP75, format: fix(0), good: 0 },
  { name: 'swing p90 (cp)', of: (r) => r.insight.swingP90, format: fix(0), good: 0 },
  {
    name: 'depth changed pick',
    of: (r) => r.insight.changedRate,
    format: pct,
    good: 1,
  },
  {
    name: 'ramp when changed',
    of: (r) => r.insight.changedRamp,
    format: fix(2),
    good: 1,
  },
];

/** The config fields that have to match for a comparison to be honest. */
const comparabilityKey = (r: Report): string =>
  JSON.stringify([
    r.config.formation,
    r.config.radius,
    r.config.spawnsAvailable,
    r.config.openings,
    r.config.openingPlies,
    r.config.maxPlies,
    r.config.healthNodes,
    r.config.ladder,
    r.config.positions,
    r.config.seed,
    r.config.insight,
  ]);

export function formatComparison(reports: readonly Report[]): string {
  if (reports.length === 0) throw new Error('Nothing to compare');

  const keys = new Set(reports.map(comparabilityKey));
  if (keys.size > 1) {
    throw new Error(
      'Reports were built with different configurations, so their numbers are not ' +
        'comparable. Re-run them with the same --formation, --radius, --openings, ' +
        '--positions and --seed.',
    );
  }

  const [baseline, ...rest] = reports;
  const width = 22;
  const cell = (s: string) => s.padStart(width);

  const lines: string[] = [];
  lines.push(
    'metric'.padEnd(20) + cell(baseline.label) +
      rest.map((r) => cell(r.label)).join(''),
  );
  lines.push('-'.repeat(20 + width * reports.length));

  for (const row of ROWS) {
    const base = row.of(baseline);
    let line = row.name.padEnd(20) + cell(row.format(base));

    for (const report of rest) {
      const value = row.of(report);
      const delta = value - base;
      // A sign is only meaningful where one direction is actually better; for a cost
      // or a descriptor the magnitude is the whole story.
      const arrow = row.good === 0 || Math.abs(delta) < 1e-9
        ? ' '
        : (delta > 0) === (row.good === 1)
        ? '+'
        : '-';
      line += cell(`${row.format(value)} (${arrow}${row.format(Math.abs(delta))})`);
    }
    lines.push(line);
  }

  lines.push('');
  lines.push(
    'Elo per doubling and insight rate up, cliff rate flat or down, health intact: ' +
      'that is the shape of a good change.',
  );
  return lines.join('\n');
}

if (import.meta.main) {
  if (Deno.args.length === 0) {
    console.error('usage: ruleset:compare <baseline.json> <variant.json>...');
    Deno.exit(1);
  }
  const reports = Deno.args.map((path) =>
    JSON.parse(Deno.readTextFileSync(path)) as Report
  );
  console.log(formatComparison(reports));
}

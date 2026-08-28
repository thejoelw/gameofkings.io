/**
 * Measure one ruleset and write a report.
 *
 *     deno task ruleset:report --label baseline --out reports/baseline.json
 *
 * The tool knows nothing about which rules it is measuring. That is deliberate: a rule
 * experiment is an edit to `engine/`, not a flag, and plumbing speculative rules through
 * `Variant` would drag the wire schema, the match store and the ratings along with them
 * for a change that will probably be thrown away. Edit the engine, run this with a
 * `--label`, and diff the reports with `compare_rulesets.ts`.
 *
 * Three phases, in order, because each one feeds the next:
 *
 *   1. **Health** — equal-strength games. Produces the draw rate, the length distribution
 *      and the first-player score, and doubles as the corpus for phase 3. Positions from
 *      games the engine actually played are the only ones worth profiling; a random
 *      position is a position no player would ever face.
 *   2. **Ladder** — for each rung, N nodes against 2N. The Elo gained per doubling is the
 *      operational form of "does thinking longer keep paying".
 *   3. **Insight** — the depth profile of sampled positions from phase 1.
 *
 * Everything is node-limited and seeded, so two runs of the same ruleset agree exactly
 * and a difference between two reports is a difference between two rulesets.
 */

import { type FormationName, getBoard, type Variant } from '@gok/engine';

import { TranspositionTable } from '../search.ts';
import {
  DEFAULT_INSIGHT,
  health,
  type HealthSummary,
  type InsightConfig,
  insightProfile,
  type InsightRecord,
  type InsightSummary,
  positionStats,
  summarise,
  summariseInsight,
} from './metrics.ts';
import {
  openingBook,
  playGame,
  playMatch,
  replayPositions,
  type Side,
} from './selfplay.ts';

export interface ReportConfig {
  readonly label: string;
  readonly formation: FormationName;
  readonly radius: number;
  readonly spawnsAvailable: number;
  /** Openings in the book. Every match plays each one twice, once per seat. */
  readonly openings: number;
  readonly openingPlies: number;
  /** Give up on a game after this many plies. */
  readonly maxPlies: number;
  readonly healthNodes: number;
  /** Base budgets; each rung plays `base` against `2 * base`. */
  readonly ladder: readonly number[];
  readonly positions: number;
  readonly sampleFrom: number;
  readonly sampleStride: number;
  readonly insight: InsightConfig;
  readonly seed: number;
}

export const DEFAULT_CONFIG: ReportConfig = {
  label: 'unlabelled',
  formation: 'monarchy',
  radius: 4,
  spawnsAvailable: 12,
  openings: 30,
  openingPlies: 6,
  // Self-play games here run 150-400 plies. A cap that cuts them short reports every
  // game as `unfinished`, which wipes out the ladder's signal by scoring everything as
  // a draw — the first thing this harness got wrong.
  maxPlies: 400,
  healthNodes: 16_000,
  // Low rungs on purpose. The top of the curve costs an order of magnitude more per
  // game and buys the least: Elo error falls as 1/sqrt(games), so within a fixed budget
  // more games at a cheaper rung resolve a difference that fewer expensive ones cannot.
  ladder: [1_000, 2_000, 4_000],
  positions: 120,
  sampleFrom: 8,
  sampleStride: 12,
  insight: DEFAULT_INSIGHT,
  seed: 0x5eed,
};

/** Small enough to run in a test, same shape as the real thing. */
export const QUICK_CONFIG: ReportConfig = {
  ...DEFAULT_CONFIG,
  label: 'quick',
  openings: 1,
  openingPlies: 4,
  maxPlies: 24,
  healthNodes: 1_500,
  ladder: [1_000],
  positions: 3,
  sampleFrom: 4,
  sampleStride: 4,
  insight: { ...DEFAULT_INSIGHT, maxDepth: 4 },
};

export interface Guardrails {
  readonly positions: number;
  readonly meanBranching: number;
  readonly maxBranching: number;
  /** Of all legal moves, the share that take something. Tactical volatility. */
  readonly captureFraction: number;
  /** Of all legal moves, the share that are bow shots (RULES.md §4). */
  readonly glideFraction: number;
  /** Live bows per position for the side to move. */
  readonly meanBows: number;
  /** Positions with at least one live bow. If this is near zero, nothing was measured. */
  readonly bowLiveRate: number;
}

export interface LadderRung {
  readonly base: number;
  readonly games: number;
  /** Score for the `2 * base` side. */
  readonly score: number;
  readonly draws: number;
  readonly elo: number;
  readonly margin: number;
}

export interface Report {
  readonly label: string;
  readonly generatedAt: string;
  readonly config: ReportConfig;
  readonly boardCells: number;
  readonly health: HealthSummary;
  readonly guardrails: Guardrails;
  readonly ladder: readonly LadderRung[];
  /** Mean Elo per doubling across the rungs. The headline depth number. */
  readonly eloPerDoubling: number;
  readonly insight: InsightSummary;
  readonly elapsedMs: number;
}

const variantOf = (cfg: ReportConfig): Variant => ({
  radius: cfg.radius,
  formation: cfg.formation,
  spawnsAvailable: cfg.spawnsAvailable,
  timeInitialMs: 900_000,
  timeIncrementMs: 15_000,
  stakes: 1,
});

const log = (line: string) => console.error(line);

export function runReport(cfg: ReportConfig): Report {
  const started = performance.now();
  const variant = variantOf(cfg);
  const book = openingBook(variant, {
    count: cfg.openings,
    plies: cfg.openingPlies,
    seed: cfg.seed,
  });
  const play = { maxPlies: cfg.maxPlies };

  // --- Phase 1: health, and the position corpus ---------------------------
  // One game per opening, not a swapped pair: the whole point is to see how often
  // player 0 wins with both sides played by the same engine, so a swap would average
  // the first-player advantage away instead of measuring it.
  log(`[${cfg.label}] health: ${book.length} games at ${cfg.healthNodes} nodes`);
  const even: Side[] = [
    { label: 'even-a', maxNodes: cfg.healthNodes },
    { label: 'even-b', maxNodes: cfg.healthNodes },
  ];
  const healthGames = book.map((opening) =>
    playGame(variant, opening, [even[0], even[1]], play)
  );
  const healthSummary = health(healthGames);

  // --- Guardrails over the corpus -----------------------------------------
  const corpus = [];
  for (const game of healthGames) {
    corpus.push(...replayPositions(variant, game, cfg.sampleFrom, cfg.sampleStride));
  }

  let moves = 0, captures = 0, glides = 0, bows = 0, withBow = 0, maxBranching = 0;
  for (const pos of corpus) {
    const s = positionStats(pos);
    moves += s.branching;
    captures += s.captures;
    glides += s.glides;
    bows += s.bows;
    if (s.bows > 0) withBow++;
    if (s.branching > maxBranching) maxBranching = s.branching;
  }
  const n = Math.max(1, corpus.length);
  const guardrails: Guardrails = {
    positions: corpus.length,
    meanBranching: moves / n,
    maxBranching,
    captureFraction: moves === 0 ? 0 : captures / moves,
    glideFraction: moves === 0 ? 0 : glides / moves,
    meanBows: bows / n,
    bowLiveRate: withBow / n,
  };

  // --- Phase 2: the depth ladder ------------------------------------------
  const ladder: LadderRung[] = [];
  for (const base of cfg.ladder) {
    log(`[${cfg.label}] ladder: ${base} vs ${base * 2}, ${book.length * 2} games`);
    const weak: Side = { label: `n${base}`, maxNodes: base };
    const strong: Side = { label: `n${base * 2}`, maxNodes: base * 2 };
    const games = playMatch(variant, book, weak, strong, play);
    const s = summarise(games, strong.label);
    ladder.push({
      base,
      games: s.games,
      score: s.score,
      draws: s.draws,
      elo: s.elo,
      margin: s.margin,
    });
  }
  const eloPerDoubling = ladder.length === 0
    ? 0
    : ladder.reduce((a, r) => a + r.elo, 0) / ladder.length;

  // --- Phase 3: insight ----------------------------------------------------
  // Thin the corpus to the target count with a fixed stride rather than a random
  // sample, so the positions profiled are the same ones under every ruleset that
  // produces a corpus of the same shape.
  const stride = Math.max(1, Math.ceil(corpus.length / Math.max(1, cfg.positions)));
  const sampled = corpus.filter((_, i) => i % stride === 0).slice(0, cfg.positions);

  log(
    `[${cfg.label}] insight: ${sampled.length} positions, depth ` +
      `${cfg.insight.minDepth}-${cfg.insight.maxDepth}`,
  );

  const table = new TranspositionTable();
  const records: InsightRecord[] = [];
  for (let i = 0; i < sampled.length; i++) {
    const record = insightProfile(sampled[i], cfg.insight, table);
    if (record) records.push(record);
    if ((i + 1) % 25 === 0) log(`[${cfg.label}]   ${i + 1}/${sampled.length}`);
  }

  return {
    label: cfg.label,
    generatedAt: new Date().toISOString(),
    config: cfg,
    boardCells: getBoard(cfg.radius).size,
    health: healthSummary,
    guardrails,
    ladder,
    eloPerDoubling,
    insight: summariseInsight(records, cfg.insight),
    elapsedMs: performance.now() - started,
  };
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const num = (x: number, d = 2) => x.toFixed(d);

export function formatReport(report: Report): string {
  const lines: string[] = [];
  const { config: cfg, guardrails: g, insight: i, health: h } = report;

  lines.push(`ruleset: ${report.label}`);
  lines.push(
    `  ${cfg.formation} r${cfg.radius} (${report.boardCells} cells), ` +
      `${cfg.spawnsAvailable} spawns, seed ${cfg.seed}, ` +
      `${(report.elapsedMs / 1000).toFixed(0)}s`,
  );
  lines.push('');
  lines.push('  guardrails');
  lines.push(`    branching (mean/max)   ${num(g.meanBranching, 1)} / ${g.maxBranching}`);
  lines.push(`    captures               ${pct(g.captureFraction)} of legal moves`);
  lines.push(`    bow shots              ${pct(g.glideFraction)} of legal moves`);
  lines.push(`    live bows / position   ${num(g.meanBows, 2)}`);
  lines.push(`    positions with a bow   ${pct(g.bowLiveRate)}`);
  lines.push('');
  lines.push('  health');
  lines.push(`    decisive               ${pct(h.decisiveRate)}`);
  lines.push(
    `    draw / repetition      ${pct(h.drawRate)} / ${pct(h.repetitionRate)}`,
  );
  lines.push(`    unfinished             ${pct(h.unfinishedRate)}`);
  lines.push(`    first-player score     ${num(h.firstPlayerScore, 3)}`);
  lines.push(`    plies (mean/median)    ${num(h.meanPlies, 0)} / ${h.medianPlies}`);
  lines.push('');
  lines.push('  depth ladder (Elo for the doubled budget)');
  for (const rung of report.ladder) {
    lines.push(
      `    ${String(rung.base).padStart(6)} -> ${String(rung.base * 2).padEnd(7)} ` +
        `${num(rung.elo, 0).padStart(5)} +/- ${num(rung.margin, 0).padEnd(4)} ` +
        `(score ${num(rung.score, 3)}, ${rung.games} games, ${rung.draws} drawn)`,
    );
  }
  lines.push(`    mean Elo per doubling  ${num(report.eloPerDoubling, 0)}`);
  lines.push('');
  lines.push('  insight profile');
  lines.push(`    positions              ${i.positions}`);
  lines.push(`    insight rate           ${pct(i.insightRate)}`);
  lines.push(`    cliff rate             ${pct(i.cliffRate)}  (lower is fairer)`);
  lines.push(`    mean settle depth      ${num(i.meanSettleDepth, 2)}`);
  lines.push(`    mean ramp              ${num(i.meanRamp, 2)} plies`);
  lines.push(`    median swing           ${num(i.medianSwing, 0)} cp`);
  lines.push('    -- threshold-free --');
  lines.push(
    `    swing p50/p75/p90      ${num(i.swingP50, 0)} / ${num(i.swingP75, 0)} / ` +
      `${num(i.swingP90, 0)} cp`,
  );
  lines.push(`    depth changed choice   ${pct(i.changedRate)}`);
  lines.push(`    ramp when it changed   ${num(i.changedRamp, 2)} plies`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv: readonly string[]): { cfg: ReportConfig; out?: string } {
  let cfg = { ...DEFAULT_CONFIG };
  let out: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${arg} needs a value`);
      return v;
    };
    switch (arg) {
      case '--label':
        cfg = { ...cfg, label: value() };
        break;
      case '--out':
        out = value();
        break;
      case '--formation':
        cfg = { ...cfg, formation: value() as FormationName };
        break;
      case '--radius':
        cfg = { ...cfg, radius: Number(value()) };
        break;
      case '--openings':
        cfg = { ...cfg, openings: Number(value()) };
        break;
      case '--positions':
        cfg = { ...cfg, positions: Number(value()) };
        break;
      case '--seed':
        cfg = { ...cfg, seed: Number(value()) };
        break;
      case '--depth':
        cfg = { ...cfg, insight: { ...cfg.insight, maxDepth: Number(value()) } };
        break;
      case '--quick':
        cfg = { ...QUICK_CONFIG, label: cfg.label };
        break;
      default:
        throw new Error(`Unknown argument ${arg}`);
    }
  }
  return { cfg, out };
}

if (import.meta.main) {
  const { cfg, out } = parseArgs(Deno.args);
  const report = runReport(cfg);
  console.log(formatReport(report));
  if (out) {
    Deno.writeTextFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
    console.error(`\nwrote ${out}`);
  }
}

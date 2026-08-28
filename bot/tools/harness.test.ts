/**
 * The ruleset harness exists to compare two engines that differ by one rule. Every test
 * here protects a property that comparison depends on — mostly determinism, because a
 * measurement that moves on its own cannot detect a rule change that moves it too.
 */

import { assert, assertAlmostEquals, assertEquals, assertThrows } from '@std/assert';

import { Game, initialPosition, type Variant } from '@gok/engine';

import { TranspositionTable } from '../search.ts';
import {
  DEFAULT_INSIGHT,
  health,
  insightProfile,
  positionStats,
  summarise,
  summariseInsight,
} from './metrics.ts';
import { openingBook, playGame, playMatch, replayPositions, rng } from './selfplay.ts';
import {
  DEFAULT_CONFIG,
  formatReport,
  QUICK_CONFIG,
  type Report,
  runReport,
} from './ruleset_report.ts';
import { formatComparison } from './compare_rulesets.ts';

const variant: Variant = {
  radius: 3,
  formation: 'monarchy',
  spawnsAvailable: 6,
  timeInitialMs: 900_000,
  timeIncrementMs: 15_000,
  stakes: 1,
};

Deno.test('the generator is seeded, so a report can be re-run', () => {
  const a = rng(1234);
  const b = rng(1234);
  const c = rng(1235);

  const from = (f: () => number) => Array.from({ length: 8 }, f);
  assertEquals(from(a), from(b));
  assert(from(rng(1234)).join() !== from(c).join(), 'different seeds must diverge');
});

Deno.test('the opening book is reproducible and lands on live positions', () => {
  const first = openingBook(variant, { count: 4, plies: 5, seed: 7 });
  const again = openingBook(variant, { count: 4, plies: 5, seed: 7 });

  assertEquals(first.length, 4);
  assertEquals(JSON.stringify(first), JSON.stringify(again));

  for (const opening of first) {
    assertEquals(opening.moves.length, 5);
    // A book entry that is already over would give a match nothing to play.
    const game = new Game(variant);
    for (const move of opening.moves) game.play(move);
    assert(!game.isOver, 'an opening must still be a game');
    // Passing is excluded, or two of them in a row would end a game before it began.
    assert(opening.moves.every((m) => m.type !== 'pass'));
  }
});

Deno.test('the same match played twice gives the same games', () => {
  const book = openingBook(variant, { count: 2, plies: 4, seed: 11 });
  const sides = [
    { label: 'weak', maxNodes: 400 },
    { label: 'strong', maxNodes: 800 },
  ] as const;
  const opts = { maxPlies: 20 };

  const first = playMatch(variant, book, sides[0], sides[1], opts);
  const second = playMatch(variant, book, sides[0], sides[1], opts);
  assertEquals(JSON.stringify(first), JSON.stringify(second));
});

Deno.test('a match plays each opening from both seats', () => {
  const book = openingBook(variant, { count: 3, plies: 4, seed: 3 });
  const games = playMatch(
    variant,
    book,
    { label: 'a', maxNodes: 300 },
    { label: 'b', maxNodes: 300 },
    { maxPlies: 16 },
  );

  assertEquals(games.length, 6);
  for (let i = 0; i < games.length; i += 2) {
    assertEquals(games[i].opening, games[i + 1].opening);
    // Without the swap, a first-player advantage would be read as playing strength.
    assertEquals(games[i].seats[0], games[i + 1].seats[1]);
    assertEquals(games[i].seats[1], games[i + 1].seats[0]);
  }
});

Deno.test('a game that hits the ply cap is unfinished, not drawn', () => {
  const book = openingBook(variant, { count: 1, plies: 4, seed: 5 });
  const record = playGame(
    variant,
    book[0],
    [{ label: 'a', maxNodes: 200 }, { label: 'b', maxNodes: 200 }],
    { maxPlies: 6 },
  );

  assertEquals(record.status, 'unfinished');
  assertEquals(record.winner, undefined);
  assertEquals(record.log.length, 6);
});

Deno.test('positions are replayed from the log, not stored beside it', () => {
  const book = openingBook(variant, { count: 1, plies: 4, seed: 9 });
  const record = playGame(
    variant,
    book[0],
    [{ label: 'a', maxNodes: 300 }, { label: 'b', maxNodes: 300 }],
    { maxPlies: 14 },
  );

  const positions = replayPositions(variant, record, 0, 1);
  assertEquals(positions.length, record.log.length);
  // The first replayed position is the start of the game, every time.
  assertEquals(
    Array.from(positions[0].cells),
    Array.from(initialPosition(variant).cells),
  );

  const thinned = replayPositions(variant, record, 4, 3);
  assert(thinned.length < positions.length, 'a stride must actually thin the corpus');
});

Deno.test('Elo follows the score, and a sweep stays finite', () => {
  const game = (winner: 0 | 1 | undefined) => ({
    opening: 0,
    seats: ['weak', 'strong'] as const,
    status: 'checkmate' as const,
    winner,
    log: [],
    openingPlies: 0,
  });

  const even = summarise([game(0), game(1)], 'strong');
  assertAlmostEquals(even.score, 0.5, 1e-9);
  assertAlmostEquals(even.elo, 0, 1e-9);

  // 'strong' sits in seat 1, so a seat-1 win is a win for the subject.
  const won = summarise([game(1), game(1), game(1), game(1)], 'strong');
  assertEquals(won.score, 1);
  assert(Number.isFinite(won.elo) && won.elo > 0, 'a sweep must not be infinite Elo');

  const lost = summarise([game(0), game(0), game(0), game(0)], 'strong');
  assert(lost.elo < 0);
});

Deno.test('health separates a draw from a game that never finished', () => {
  const base = { opening: 0, seats: ['a', 'b'] as const, log: [], openingPlies: 0 };
  const summary = health([
    { ...base, status: 'drawn', winner: undefined },
    { ...base, status: 'unfinished', winner: undefined },
    { ...base, status: 'repetition', winner: undefined },
    { ...base, status: 'checkmate', winner: 0 },
  ]);

  assertEquals(summary.drawRate, 0.25);
  assertEquals(summary.unfinishedRate, 0.25);
  assertEquals(summary.repetitionRate, 0.25);
  assertEquals(summary.decisiveRate, 0.25);
});

Deno.test('position stats count bow shots and live bows', () => {
  const pos = initialPosition(variant);
  const stats = positionStats(pos);

  assert(stats.branching > 0);
  // The formations start with kings only, so no elbow exists and nothing can glide.
  // If this ever fires, a rule change made bows available from move one.
  assertEquals(stats.bows, 0);
  assertEquals(stats.glides, 0);
});

Deno.test('an insight profile is ordered and reproducible', () => {
  const book = openingBook(variant, { count: 1, plies: 6, seed: 21 });
  const game = new Game(variant);
  for (const move of book[0].moves) game.play(move);

  const cfg = { ...DEFAULT_INSIGHT, maxDepth: 4 };
  const table = new TranspositionTable();
  const first = insightProfile(game.position, cfg, table);
  const second = insightProfile(game.position, cfg, new TranspositionTable());

  assert(first !== null);
  assertEquals(JSON.stringify(first), JSON.stringify(second));

  // A move cannot become the search's choice before it stops looking bad, which is
  // what makes `ramp` a non-negative number of plies rather than a signed difference.
  assert(first.visibleDepth <= first.settleDepth);
  assertEquals(first.ramp, first.settleDepth - first.visibleDepth);
  assert(first.settleDepth >= cfg.minDepth && first.settleDepth <= cfg.maxDepth);
  assert(first.swing >= 0);
});

Deno.test('insight thresholds decide which positions count', () => {
  const cfg = { ...DEFAULT_INSIGHT, insightDepth: 4, insightSwing: 100 };
  const record = (settleDepth: number, swing: number, ramp: number) => ({
    settleDepth,
    visibleDepth: settleDepth - ramp,
    ramp,
    swing,
    branching: 10,
  });

  const summary = summariseInsight([
    record(6, 300, 0), // deep and costly, no warning — a cliff
    record(6, 300, 2), // deep and costly, with warning — the good kind
    record(6, 20, 0), // deep but the obvious move was nearly as good — not an insight
    record(2, 300, 0), // costly but obvious at a glance — not an insight
  ], cfg);

  assertEquals(summary.positions, 4);
  assertEquals(summary.insightRate, 0.5);
  assertEquals(summary.cliffRate, 0.5);
});

Deno.test('a quick report runs end to end and formats', () => {
  const report = runReport({ ...QUICK_CONFIG, radius: 3, label: 'test' });

  assertEquals(report.label, 'test');
  assertEquals(report.ladder.length, QUICK_CONFIG.ladder.length);
  assert(report.guardrails.positions > 0, 'the corpus must not be empty');
  assert(formatReport(report).includes('Elo per doubling'));
});

Deno.test('comparing reports built differently is refused', () => {
  const stub = (
    label: string,
    config: unknown,
  ): Report => ({
    label,
    config,
    guardrails: {},
    health: {},
    insight: {},
    ladder: [],
  } as never);

  assertThrows(
    () =>
      formatComparison([
        stub('a', { ...DEFAULT_CONFIG, seed: 1 }),
        stub('b', { ...DEFAULT_CONFIG, seed: 2 }),
      ]),
    Error,
    'not comparable',
  );
});

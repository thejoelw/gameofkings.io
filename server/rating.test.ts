import { assertAlmostEquals, assertEquals } from '@std/assert';

import { INITIAL_RATING } from '@gok/shared';
import { rateMatch, updateRating } from './rating.ts';

Deno.test("Glickman's worked example reproduces exactly", () => {
  // Section "Example calculation" of the Glicko-2 paper: a 1500/200/0.06 player who
  // beats a 1400, then loses to a 1550 and a 1700, should come out at 1464.06/151.52.
  // Pinning the published numbers is what makes this file trustworthy without a
  // dependency behind it.
  const after = updateRating({ mean: 1500, rd: 200, vol: 0.06 }, [
    { rating: { mean: 1400, rd: 30, vol: 0.06 }, score: 1 },
    { rating: { mean: 1550, rd: 100, vol: 0.06 }, score: 0 },
    { rating: { mean: 1700, rd: 300, vol: 0.06 }, score: 0 },
  ]);

  assertAlmostEquals(after.mean, 1464.06, 0.01);
  assertAlmostEquals(after.rd, 151.52, 0.01);
  assertAlmostEquals(after.vol, 0.05999, 0.00001);
});

Deno.test('beating a stronger player raises your rating and sharpens it', () => {
  const weak = { mean: 1400, rd: 200, vol: 0.06 };
  const strong = { mean: 1800, rd: 60, vol: 0.06 };

  const [after] = rateMatch(weak, strong, 1, 1);
  assertEquals(after.mean > weak.mean, true, 'an upset should be rewarded');
  assertEquals(after.rd < weak.rd, true, 'and should reduce uncertainty');

  const [afterLoss] = rateMatch(weak, strong, 0, 1);
  assertEquals(
    Math.abs(afterLoss.mean - weak.mean) < Math.abs(after.mean - weak.mean),
    true,
    'losing to a much stronger player should barely move the number',
  );
});

Deno.test('a draw between equals moves nobody', () => {
  const [a, b] = rateMatch(INITIAL_RATING, INITIAL_RATING, 0.5, 1);
  assertAlmostEquals(a.mean, 1500, 0.001);
  assertAlmostEquals(b.mean, 1500, 0.001);
  assertEquals(a.rd < INITIAL_RATING.rd, true, 'but it is still evidence');
});

Deno.test('the result is symmetric', () => {
  const a = { mean: 1600, rd: 120, vol: 0.06 };
  const b = { mean: 1450, rd: 90, vol: 0.06 };
  const [a1, b1] = rateMatch(a, b, 1, 1);
  const [b2, a2] = rateMatch(b, a, 0, 1);
  assertAlmostEquals(a1.mean, a2.mean, 1e-9);
  assertAlmostEquals(b1.mean, b2.mean, 1e-9);
});

Deno.test('stakes of zero leaves both ratings untouched', () => {
  const a = { mean: 1600, rd: 120, vol: 0.06 };
  const b = { mean: 1450, rd: 90, vol: 0.06 };
  assertEquals(rateMatch(a, b, 1, 0), [a, b]);
});

Deno.test('deviation is capped so a long absence cannot make it meaningless', () => {
  let r = INITIAL_RATING;
  for (let i = 0; i < 500; i++) r = updateRating(r, []);
  assertEquals(r.rd, 350);
});

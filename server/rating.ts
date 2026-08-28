/**
 * Glicko-2, implemented directly from Glickman's paper rather than pulled in as a
 * dependency: it is sixty lines, it never changes, and having it here means the worked
 * example from the paper can be a test.
 *
 * `stakes` is carried over from the 2020 build, where a variant could be worth more than
 * one game. It is implemented the way it was there — the result is counted `stakes`
 * times within a single rating period — which is a real deviation from Glicko-2 rather
 * than a refinement of it: repeating an observation shrinks the deviation as if the
 * games were independent, when they were one game. Stakes of 0 means unrated.
 *
 * http://www.glicko.net/glicko/glicko2.pdf
 */

import type { Rating } from '@gok/shared';

/** Ratio between the display scale (1500 ± 350) and Glicko-2's internal one. */
const SCALE = 173.7178;

/** System constant: how much volatility may move in one period. */
const TAU = 0.5;

const CONVERGENCE = 1e-6;
const MAX_ITERATIONS = 100;

/** Outcome from the perspective of the player being rated. */
export type Score = 0 | 0.5 | 1;

export interface Opponent {
  readonly rating: Rating;
  readonly score: Score;
}

const g = (phi: number): number =>
  1 / Math.sqrt(1 + (3 * phi * phi) / (Math.PI * Math.PI));

const expected = (mu: number, muJ: number, phiJ: number): number =>
  1 / (1 + Math.exp(-g(phiJ) * (mu - muJ)));

/**
 * The volatility update: find the root of `f` by the Illinois variant of regula falsi,
 * exactly as the paper's step 5 prescribes.
 */
function newVolatility(phi: number, v: number, delta: number, sigma: number): number {
  const a = Math.log(sigma * sigma);
  const phi2 = phi * phi;
  const delta2 = delta * delta;

  const f = (x: number): number => {
    const ex = Math.exp(x);
    const d = phi2 + v + ex;
    return (ex * (delta2 - d)) / (2 * d * d) - (x - a) / (TAU * TAU);
  };

  let A = a;
  let B: number;
  if (delta2 > phi2 + v) {
    B = Math.log(delta2 - phi2 - v);
  } else {
    let k = 1;
    while (f(a - k * TAU) < 0 && k < MAX_ITERATIONS) k++;
    B = a - k * TAU;
  }

  let fA = f(A);
  let fB = f(B);

  for (let i = 0; i < MAX_ITERATIONS && Math.abs(B - A) > CONVERGENCE; i++) {
    const C = A + ((A - B) * fA) / (fB - fA);
    const fC = f(C);

    if (fC * fB <= 0) {
      A = B;
      fA = fB;
    } else {
      fA /= 2;
    }

    B = C;
    fB = fC;
  }

  return Math.exp(A / 2);
}

/**
 * A player's rating after one rating period. With no games it still decays — deviation
 * grows with time not played, which is what Glicko-2 means by uncertainty.
 */
export function updateRating(rating: Rating, games: readonly Opponent[]): Rating {
  const mu = (rating.mean - 1500) / SCALE;
  const phi = rating.rd / SCALE;

  if (games.length === 0) {
    return {
      ...rating,
      rd: Math.min(350, Math.sqrt(phi * phi + rating.vol * rating.vol) * SCALE),
    };
  }

  let vInv = 0;
  let deltaSum = 0;

  for (const { rating: opp, score } of games) {
    const muJ = (opp.mean - 1500) / SCALE;
    const phiJ = opp.rd / SCALE;
    const gJ = g(phiJ);
    const e = expected(mu, muJ, phiJ);

    vInv += gJ * gJ * e * (1 - e);
    deltaSum += gJ * (score - e);
  }

  const v = 1 / vInv;
  const delta = v * deltaSum;

  const sigma = newVolatility(phi, v, delta, rating.vol);
  const phiStar = Math.sqrt(phi * phi + sigma * sigma);
  const phiPrime = 1 / Math.sqrt(1 / (phiStar * phiStar) + 1 / v);
  const muPrime = mu + phiPrime * phiPrime * deltaSum;

  return {
    mean: muPrime * SCALE + 1500,
    // Cap the deviation at the initial value: past that the number stops meaning
    // anything and just makes the next result swing wildly.
    rd: Math.min(350, phiPrime * SCALE),
    vol: sigma,
  };
}

/**
 * Both players' new ratings after one match. `stakes` repeats the observation; see the
 * note at the top of this file for why that is a deviation and not a feature.
 */
export function rateMatch(
  a: Rating,
  b: Rating,
  scoreForA: Score,
  stakes: number,
): [Rating, Rating] {
  if (stakes <= 0) return [a, b];

  const scoreForB = (1 - scoreForA) as Score;
  const repeat = <T>(value: T): T[] => new Array(stakes).fill(value);

  return [
    updateRating(a, repeat({ rating: b, score: scoreForA })),
    updateRating(b, repeat({ rating: a, score: scoreForB })),
  ];
}

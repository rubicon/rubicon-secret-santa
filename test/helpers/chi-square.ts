// SPDX-License-Identifier: AGPL-3.0-only

// Upper-tail standard normal quantiles z with P(Z > z) = alpha. Only the significance levels
// the tests use are listed, so an unsupported alpha fails loudly instead of being guessed.
const UPPER_NORMAL_QUANTILE = new Map<number, number>([[0.001, 3.090232306167813]]);

/**
 * Critical value c with P(X > c) = alpha for a chi-square variable X with df degrees of
 * freedom, by the Wilson-Hilferty approximation: X/df is close to normal after a cube root.
 */
export function chiSquareCritical(df: number, alpha: number): number {
  if (!Number.isInteger(df) || df < 1) {
    throw new RangeError(`degrees of freedom must be a positive integer, got ${df}`);
  }
  const z = UPPER_NORMAL_QUANTILE.get(alpha);
  if (z === undefined) {
    throw new RangeError(`no normal quantile recorded for alpha ${alpha}`);
  }
  const v = 2 / (9 * df);
  return df * (1 - v + z * Math.sqrt(v)) ** 3;
}

/** Pearson's statistic for observed counts against one common expected count. */
export function chiSquareStatistic(observed: Iterable<number>, expected: number): number {
  let sum = 0;
  for (const o of observed) {
    sum += (o - expected) ** 2 / expected;
  }
  return sum;
}

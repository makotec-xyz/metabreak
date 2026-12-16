export interface WilsonCI {
  rate: number;
  low: number;
  high: number;
  insufficient_evidence: boolean;
}

/**
 * Exact 95% Wilson score confidence interval for strictly binomial counts k / n
 * (n must be a non-negative integer and wins an integer in [0, n] — never fractional).
 * Marks `insufficient_evidence` when n < 30 or half-width > 0.10 (10 percentage points).
 */
export function wilson95(wins: number, n: number): WilsonCI {
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`wilson95 requires non-negative integer n, got n=${n}.`);
  }
  if (!Number.isInteger(wins) || wins < 0 || wins > n) {
    throw new Error(`wilson95 requires integer wins in [0..n], got wins=${wins}, n=${n}.`);
  }
  if (n === 0) {
    return { rate: 0, low: 0, high: 1, insufficient_evidence: true };
  }
  const p = wins / n;
  const z = 1.959963984540054;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n)) / denom;
  const low = Math.max(0, center - half);
  const high = Math.min(1, center + half);
  const insufficient_evidence = n < 30 || half > 0.1;
  return {
    rate: round4(p),
    low: round4(low),
    high: round4(high),
    insufficient_evidence,
  };
}

export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

export function round4(x: number): number {
  return Math.round(x * 10000) / 10000;
}

export function round2(x: number): number {
  return Math.round(x * 100) / 100;
}

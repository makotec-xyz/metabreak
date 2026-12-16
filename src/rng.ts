/**
 * Golden-Vector Mulberry32 PRNG (zero dependencies).
 *
 * Exact cross-runtime specification:
 *   state = (state + 0x6D2B79F5) >>> 0
 *   t = imul(state ^ (state >>> 15), state | 1)
 *   t = (t + imul(t ^ (t >>> 7), t | 61)) ^ t
 *   word = (t ^ (t >>> 14)) >>> 0
 *
 * Index mapping:
 *   if (n <= 1) return 0 without drawing from the RNG.
 *   else return Math.floor((word * n) / 4294967296).
 */
export const GOLDEN_MULBERRY32_VECTORS: ReadonlyArray<{
  seed: number;
  words: readonly [number, number, number, number];
}> = [
  { seed: 0, words: [1144304738, 1416247, 958946056, 627933444] },
  { seed: 1, words: [2693262067, 11749833, 2265367787, 4213581821] },
  { seed: 4294967295, words: [3850105811, 813802916, 3073704848, 4054706436] },
];

/**
 * Exact 32-bit unsigned seed mixing using independent multiplicative avalanche rounds
 * (never self-cancels when seed === salt, and never uses float multiply).
 */
export function mixSeed(seed: number, salt: number): number {
  let h = Math.imul(((seed >>> 0) ^ 0x9e3779b9) >>> 0, 0x85ebca6b) >>> 0;
  h = Math.imul(((h ^ (salt >>> 0)) >>> 0), 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

export class SeededRng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  /** Returns the next unsigned 32-bit integer in [0, 2^32 - 1]. */
  nextWord(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  }

  /** Returns a deterministic float in [0, 1). */
  next(): number {
    return this.nextWord() / 4294967296;
  }

  /**
   * Returns a deterministic integer in [0, max).
   * When max <= 1, returns 0 WITHOUT advancing RNG state.
   */
  int(max: number): number {
    if (max <= 1) return 0;
    return Math.floor((this.nextWord() * max) / 4294967296);
  }
}

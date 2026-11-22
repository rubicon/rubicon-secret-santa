// SPDX-License-Identifier: AGPL-3.0-only

/** A source of independent, uniformly distributed unsigned 32-bit integers. */
export interface Rng {
  nextUint32(): number;
}

const TWO_32 = 4_294_967_296;
const CRYPTO_BUFFER_WORDS = 256;
const cryptoBuffer = new Uint32Array(CRYPTO_BUFFER_WORDS);
let cryptoNext = CRYPTO_BUFFER_WORDS;

/**
 * Production randomness: crypto.getRandomValues, buffered. The buffer is filled lazily on first
 * use, never at module load, because Workers do not allow random values in the global scope.
 */
export const cryptoRng: Rng = {
  nextUint32(): number {
    if (cryptoNext === CRYPTO_BUFFER_WORDS) {
      crypto.getRandomValues(cryptoBuffer);
      cryptoNext = 0;
    }
    const word = cryptoBuffer[cryptoNext] as number;
    cryptoNext += 1;
    return word;
  },
};

/**
 * Uniform integer in [0, n) for an integer n in [1, 2^32]. Words at or above the largest multiple
 * of n that fits in 32 bits are rejected and redrawn, so there is no modulo bias.
 */
export function randomInt(rng: Rng, n: number): number {
  if (!Number.isInteger(n) || n < 1 || n > TWO_32) {
    throw new RangeError(`randomInt needs an integer n in [1, 2^32], got ${n}`);
  }
  const limit = TWO_32 - (TWO_32 % n);
  for (;;) {
    const word = rng.nextUint32();
    if (word < limit) return word % n;
  }
}

/**
 * Uniform bigint in [0, bound) for bound >= 1n. Draws just enough 32-bit words to cover
 * bound - 1, drops the surplus bits, and rejects values at or above bound (no modulo bias).
 */
export function randomBigInt(rng: Rng, bound: bigint): bigint {
  if (bound < 1n) {
    throw new RangeError(`randomBigInt needs a bound of at least 1n, got ${bound}`);
  }
  if (bound === 1n) return 0n;
  const bits = (bound - 1n).toString(2).length;
  const words = Math.ceil(bits / 32);
  const surplus = BigInt(words * 32 - bits);
  for (;;) {
    let value = 0n;
    for (let w = 0; w < words; w++) {
      value = (value << 32n) | BigInt(rng.nextUint32());
    }
    value >>= surplus;
    if (value < bound) return value;
  }
}

/** Fisher-Yates shuffle into a new array; the input is not modified. */
export function shuffle<T>(rng: Rng, items: readonly T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = randomInt(rng, i + 1);
    const held = out[i] as T;
    out[i] = out[j] as T;
    out[j] = held;
  }
  return out;
}

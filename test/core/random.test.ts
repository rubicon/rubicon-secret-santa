// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { cryptoRng, randomBigInt, randomInt, shuffle, type Rng } from "../../src/core/random";
import { seededRng } from "../helpers/seeded-rng";

/** An Rng that replays a fixed script of words, to observe exactly what randomInt consumes. */
function scriptedRng(words: number[]): Rng & { used: number } {
  const rng = {
    used: 0,
    nextUint32(): number {
      const word = words[rng.used];
      if (word === undefined) throw new Error("script exhausted");
      rng.used += 1;
      return word;
    },
  };
  return rng;
}

describe("randomInt", () => {
  it("is uniform over [0, 3) within 3% across 30,000 seeded draws", () => {
    const rng = seededRng(1);
    const counts = [0, 0, 0];
    for (let i = 0; i < 30_000; i++) {
      counts[randomInt(rng, 3)]! += 1;
    }
    for (const count of counts) {
      expect(Math.abs(count - 10_000)).toBeLessThanOrEqual(300);
    }
  });

  it("never returns n or anything outside [0, n)", () => {
    const rng = seededRng(2);
    for (const n of [1, 2, 3, 5, 7, 10, 100, 1000, 2 ** 31 + 1, 2 ** 32 - 1, 2 ** 32]) {
      for (let i = 0; i < 10_000; i++) {
        const x = randomInt(rng, n);
        expect(Number.isInteger(x)).toBe(true);
        expect(x).toBeGreaterThanOrEqual(0);
        expect(x).toBeLessThan(n);
      }
    }
  });

  it("rejects the words that would cause modulo bias instead of reducing them", () => {
    // 2^32 = 3 * 1431655765 + 1, so for n = 3 the single top word 0xFFFFFFFF must be rejected.
    const rng = scriptedRng([0xffffffff, 5]);
    expect(randomInt(rng, 3)).toBe(2);
    expect(rng.used).toBe(2);
    // The largest accepted word for n = 3 is used directly.
    const edge = scriptedRng([0xfffffffe]);
    expect(randomInt(edge, 3)).toBe(0xfffffffe % 3);
    expect(edge.used).toBe(1);
  });

  it("rejects n that is not an integer in [1, 2^32]", () => {
    const rng = seededRng(3);
    for (const n of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 32 + 1]) {
      expect(() => randomInt(rng, n)).toThrow(RangeError);
    }
  });
});

describe("randomBigInt", () => {
  it("is uniform over [0, 3n) within 3% across 30,000 seeded draws", () => {
    const rng = seededRng(4);
    const counts = [0, 0, 0];
    for (let i = 0; i < 30_000; i++) {
      counts[Number(randomBigInt(rng, 3n))]! += 1;
    }
    for (const count of counts) {
      expect(Math.abs(count - 10_000)).toBeLessThanOrEqual(300);
    }
  });

  it("stays below bounds wider than one 32-bit word", () => {
    const rng = seededRng(5);
    for (const bound of [1n, 2n ** 32n, 2n ** 32n + 1n, 2n ** 64n - 1n, 2432902008176640000n]) {
      for (let i = 0; i < 2_000; i++) {
        const x = randomBigInt(rng, bound);
        expect(x >= 0n && x < bound).toBe(true);
      }
    }
  });

  it("rejects a bound below 1n", () => {
    expect(() => randomBigInt(seededRng(6), 0n)).toThrow(RangeError);
    expect(() => randomBigInt(seededRng(6), -5n)).toThrow(RangeError);
  });
});

describe("shuffle", () => {
  it("returns a new array holding a permutation of its input", () => {
    const rng = seededRng(7);
    const input = ["a", "b", "c", "d", "e", "f", "g"];
    const before = [...input];
    for (let i = 0; i < 200; i++) {
      const out = shuffle(rng, input);
      expect(out).not.toBe(input);
      expect([...out].sort()).toEqual(before);
    }
    expect(input).toEqual(before);
  });

  it("handles empty and single-item arrays", () => {
    const rng = seededRng(8);
    expect(shuffle(rng, [])).toEqual([]);
    expect(shuffle(rng, [42])).toEqual([42]);
  });
});

describe("cryptoRng", () => {
  it("yields unsigned 32-bit integers across several buffer refills", () => {
    const seen = new Set<number>();
    for (let i = 0; i < 2_000; i++) {
      const x = cryptoRng.nextUint32();
      expect(Number.isInteger(x)).toBe(true);
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(2 ** 32);
      seen.add(x);
    }
    expect(seen.size).toBeGreaterThan(1_990);
  });
});

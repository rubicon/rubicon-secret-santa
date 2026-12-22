// SPDX-License-Identifier: AGPL-3.0-only
import type { Rng } from "../../src/core/random";

/**
 * A small deterministic generator (a SplitMix32-style mixer) for reproducible tests.
 * Never used in production, where randomness comes from crypto.getRandomValues.
 */
export function seededRng(seed: number): Rng {
  let state = seed >>> 0;
  return {
    nextUint32(): number {
      state = (state + 0x9e3779b9) >>> 0;
      let t = state ^ (state >>> 16);
      t = Math.imul(t, 0x21f0aaad);
      t ^= t >>> 15;
      t = Math.imul(t, 0x735a2d97);
      t ^= t >>> 15;
      return t >>> 0;
    },
  };
}

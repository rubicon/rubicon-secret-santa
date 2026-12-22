// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { draw, type DrawBudget, type DrawInput } from "../../src/core/draw";
import { randomInt, shuffle } from "../../src/core/random";
import { chiSquareCritical, chiSquareStatistic } from "../helpers/chi-square";
import { seededRng } from "../helpers/seeded-rng";

type Pair = readonly [number, number];

/** Budget under which no sampling or search can run, so any verdict must come from a proof. */
const NO_WORK: Partial<DrawBudget> = { sampleAttempts: 0, searchNodes: 0, exactCountMaxN: 0 };

/** Independent reference check of the section 7 rules. Returns the first broken rule, or null. */
function brokenRule(input: DrawInput, recipientOf: readonly number[]): string | null {
  const { n } = input;
  if (recipientOf.length !== n) return "wrong length";
  const received = new Set(recipientOf);
  if (received.size !== n || recipientOf.some((r) => !Number.isInteger(r) || r < 0 || r >= n)) {
    return "not a permutation";
  }
  for (let giver = 0; giver < n; giver++) {
    if (recipientOf[giver] === giver) return `person ${giver} draws themselves`;
  }
  for (const [a, b] of input.excluded) {
    if (recipientOf[a] === b || recipientOf[b] === a) return `excluded pair ${a}, ${b} matched`;
  }
  if (!input.allowMutual) {
    // Toggle off forbids two people drawing each other; this is what rules out n = 2.
    for (let giver = 0; giver < n; giver++) {
      if (recipientOf[recipientOf[giver]!] === giver) return `mutual pair at ${giver}`;
    }
    let at = 0;
    let steps = 0;
    do {
      at = recipientOf[at]!;
      steps += 1;
    } while (at !== 0 && steps <= n);
    if (steps !== n) return "not a single chain";
  }
  return null;
}

const permutationCache = new Map<number, number[][]>();

/** Every permutation of 0..n-1, by Heap's algorithm (cached per n). */
function allPermutations(n: number): number[][] {
  const cached = permutationCache.get(n);
  if (cached !== undefined) return cached;
  const out: number[][] = [];
  const a = Array.from({ length: n }, (_, i) => i);
  const c = new Array<number>(n).fill(0);
  out.push([...a]);
  let i = 0;
  while (i < n) {
    if (c[i]! < i) {
      const j = i % 2 === 0 ? 0 : c[i]!;
      [a[j], a[i]] = [a[i]!, a[j]!];
      out.push([...a]);
      c[i]! += 1;
      i = 0;
    } else {
      c[i] = 0;
      i += 1;
    }
  }
  permutationCache.set(n, out);
  return out;
}

function assignmentKey(recipientOf: readonly number[]): number {
  let key = 0;
  for (let i = recipientOf.length - 1; i >= 0; i--) {
    key = key * recipientOf.length + recipientOf[i]!;
  }
  return key;
}

function validAssignmentKeys(input: DrawInput): number[] {
  return allPermutations(input.n)
    .filter((p) => brokenRule(input, p) === null)
    .map(assignmentKey);
}

function expectUniform(input: DrawInput, seed: number, budget?: Partial<DrawBudget>): void {
  const valid = validAssignmentKeys(input);
  expect(valid.length).toBeGreaterThan(1);
  const counts = new Map<number, number>(valid.map((k) => [k, 0]));
  const rng = seededRng(seed);
  const draws = 20_000 * valid.length;
  for (let i = 0; i < draws; i++) {
    const result = draw(input, rng, budget);
    if (result.kind !== "ok") throw new Error(`draw ${i} returned ${result.kind}`);
    const key = assignmentKey(result.recipientOf);
    const seen = counts.get(key);
    if (seen === undefined) throw new Error(`draw ${i} returned an invalid assignment`);
    counts.set(key, seen + 1);
  }
  const statistic = chiSquareStatistic(counts.values(), 20_000);
  expect(statistic).toBeLessThan(chiSquareCritical(valid.length - 1, 0.001));
}

/** Exclude every pair except the given edges, for the people listed. */
function excludeAllBut(n: number, people: readonly number[], keep: readonly Pair[]): Pair[] {
  const kept = new Set(keep.flatMap(([a, b]) => [a * n + b, b * n + a]));
  const excluded: Pair[] = [];
  for (const a of people) {
    for (let b = 0; b < n; b++) {
      if (b !== a && !kept.has(a * n + b)) excluded.push([a, b]);
    }
  }
  return excluded;
}

/** The Petersen graph: 3-regular and connected on 10 vertices, with no Hamiltonian cycle. */
function petersenEdges(): Pair[] {
  const edges: Pair[] = [];
  for (let i = 0; i < 5; i++) {
    edges.push([i, (i + 1) % 5], [i, i + 5], [i + 5, ((i + 2) % 5) + 5]);
  }
  return edges;
}

const allTen = Array.from({ length: 10 }, (_, i) => i);

describe("the chi-square oracle", () => {
  it("is close to published 0.001 critical values", () => {
    // Published values: df 10 -> 29.588, df 100 -> 149.449.
    expect(Math.abs(chiSquareCritical(10, 0.001) / 29.588 - 1)).toBeLessThan(0.01);
    expect(Math.abs(chiSquareCritical(100, 0.001) / 149.449 - 1)).toBeLessThan(0.001);
  });
});

describe("draw", () => {
  it("every result obeys the rules", { timeout: 60_000 }, () => {
    let checked = 0;
    let crossChecked = 0;
    let impossibleSeen = 0;
    for (let seed = 1; seed <= 50; seed++) {
      for (let n = 2; n <= 30; n++) {
        for (const allowMutual of [true, false]) {
          for (const pairCount of [0, 1, Math.floor(n / 4)]) {
            const pairRng = seededRng(seed * 1_000 + n);
            const excluded: Pair[] = [];
            for (let k = 0; k < pairCount; k++) {
              const a = randomInt(pairRng, n);
              let b = randomInt(pairRng, n - 1);
              if (b >= a) b += 1;
              excluded.push([a, b]);
            }
            const input: DrawInput = { n, excluded, allowMutual };
            const result = draw(input, seededRng(seed));
            if (result.kind === "ok") {
              expect(brokenRule(input, result.recipientOf)).toBeNull();
              checked += 1;
            }
            if (pairCount === 0 && n >= (allowMutual ? 2 : 3)) {
              expect(result.kind).toBe("ok");
            }
            // Small enough to enumerate: "impossible" exactly when no valid assignment exists.
            if (n <= 8) {
              const noneValid = validAssignmentKeys(input).length === 0;
              expect(result.kind === "impossible", JSON.stringify(input)).toBe(noneValid);
              crossChecked += 1;
              if (noneValid) impossibleSeen += 1;
            }
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(8_000);
    expect(crossChecked).toBe(50 * 7 * 2 * 3);
    expect(impossibleSeen).toBeGreaterThan(0);
  });

  it("two people, toggle off, is impossible", () => {
    const input: DrawInput = { n: 2, excluded: [], allowMutual: false };
    expect(draw(input, seededRng(1))).toEqual({ kind: "impossible" });
    expect(draw(input, seededRng(1), NO_WORK)).toEqual({ kind: "impossible" });
  });

  it("two people, toggle on, is the single swap", () => {
    const input: DrawInput = { n: 2, excluded: [], allowMutual: true };
    expect(draw(input, seededRng(1))).toEqual({ kind: "ok", recipientOf: [1, 0] });
  });

  it("three people with one exclusion, toggle off, is impossible", () => {
    const input: DrawInput = { n: 3, excluded: [[0, 1]], allowMutual: false };
    expect(draw(input, seededRng(1))).toEqual({ kind: "impossible" });
    expect(draw(input, seededRng(1), NO_WORK)).toEqual({ kind: "impossible" });
  });

  it("a person excluded from all but one other, toggle off, is impossible", () => {
    const input: DrawInput = {
      n: 6,
      excluded: [
        [0, 1],
        [0, 2],
        [3, 0],
        [0, 4],
      ],
      allowMutual: false,
    };
    expect(draw(input, seededRng(1))).toEqual({ kind: "impossible" });
    expect(draw(input, seededRng(1), NO_WORK)).toEqual({ kind: "impossible" });
  });

  it("duplicate and self exclusions do not lower anyone's degree", () => {
    const input: DrawInput = {
      n: 4,
      excluded: [
        [0, 1],
        [1, 0],
        [0, 1],
        [2, 2],
      ],
      allowMutual: false,
    };
    const result = draw(input, seededRng(1));
    expect(result.kind).toBe("ok");
    if (result.kind === "ok") expect(brokenRule(input, result.recipientOf)).toBeNull();
  });

  it("toggle on, no perfect matching, is impossible", () => {
    const input: DrawInput = {
      n: 4,
      excluded: [
        [0, 1],
        [0, 2],
        [0, 3],
      ],
      allowMutual: true,
    };
    expect(draw(input, seededRng(1))).toEqual({ kind: "impossible" });
    expect(draw(input, seededRng(1), NO_WORK)).toEqual({ kind: "impossible" });
  });

  it("toggle on, every giver has a recipient but Hall's condition fails, is impossible", () => {
    // Givers 0, 1 and 3 may each give only to 2.
    const input: DrawInput = {
      n: 4,
      excluded: [
        [0, 1],
        [0, 3],
        [1, 3],
      ],
      allowMutual: true,
    };
    expect(draw(input, seededRng(1))).toEqual({ kind: "impossible" });
    expect(draw(input, seededRng(1), NO_WORK)).toEqual({ kind: "impossible" });
  });

  it("toggle off, everyone has two partners but no chain exists, is proved by search", () => {
    const excluded = excludeAllBut(10, allTen, petersenEdges());
    const input: DrawInput = { n: 10, excluded, allowMutual: false };
    expect(draw(input, seededRng(1))).toEqual({ kind: "impossible" });
    expect(draw(input, seededRng(1), { sampleAttempts: 0 })).toEqual({ kind: "impossible" });
    // The same instance with a search too small to finish is undecided, never impossible.
    expect(draw(input, seededRng(1), { sampleAttempts: 0, searchNodes: 10 })).toEqual({
      kind: "undecided",
    });
  });

  it("never a false impossible", { timeout: 30_000 }, () => {
    const n = 12;
    const order = shuffle(
      seededRng(99),
      Array.from({ length: n }, (_, i) => i),
    );
    const cycle: Pair[] = order.map((a, i) => [a, order[(i + 1) % n]!] as const);
    const half = Array.from({ length: n / 2 }, (_, i) => i);
    const input: DrawInput = { n, excluded: excludeAllBut(n, half, cycle), allowMutual: false };
    for (let seed = 1; seed <= 5; seed++) {
      const result = draw(input, seededRng(seed));
      expect(["ok", "undecided"]).toContain(result.kind);
      if (result.kind === "ok") expect(brokenRule(input, result.recipientOf)).toBeNull();
    }
    expect(draw(input, seededRng(1), { sampleAttempts: 1, searchNodes: 1 })).toEqual({
      kind: "undecided",
    });
  });

  it("a chain found by search is never returned", () => {
    // Search finds a chain at once, but with no sampling budget the draw must stay undecided.
    const input: DrawInput = { n: 5, excluded: [], allowMutual: false };
    expect(draw(input, seededRng(1), { sampleAttempts: 0 })).toEqual({ kind: "undecided" });
  });

  it("toggle on above the exact-count limit, with sampling exhausted, is undecided", () => {
    const input: DrawInput = { n: 5, excluded: [], allowMutual: true };
    expect(draw(input, seededRng(1), { sampleAttempts: 0, exactCountMaxN: 4 })).toEqual({
      kind: "undecided",
    });
  });

  it("rejects malformed input and budgets", () => {
    const rng = seededRng(1);
    expect(() => draw({ n: -1, excluded: [], allowMutual: true }, rng)).toThrow(RangeError);
    expect(() => draw({ n: 2.5, excluded: [], allowMutual: true }, rng)).toThrow(RangeError);
    expect(() => draw({ n: 3, excluded: [[0, 3]], allowMutual: true }, rng)).toThrow(RangeError);
    expect(() => draw({ n: 3, excluded: [[-1, 0]], allowMutual: true }, rng)).toThrow(RangeError);
    const ok: DrawInput = { n: 3, excluded: [], allowMutual: true };
    expect(() => draw(ok, rng, { sampleAttempts: -1 })).toThrow(RangeError);
    expect(() => draw(ok, rng, { searchNodes: 1.5 })).toThrow(RangeError);
    expect(() => draw(ok, rng, { exactCountMaxN: 21 })).toThrow(RangeError);
    expect(() => draw(ok, rng, { exactCountMaxN: 22 })).toThrow(RangeError);
    expect(() => draw(ok, rng, { exactCountMaxN: 31 })).toThrow(RangeError);
    expect(draw(ok, rng, { exactCountMaxN: 20 }).kind).toBe("ok");
  });

  describe("uniform", () => {
    const exclusionSets: Pair[][] = [[], [[0, 1]]];
    let seed = 1_000;
    for (const n of [4, 5, 6]) {
      for (const allowMutual of [true, false]) {
        for (const excluded of exclusionSets) {
          const caseSeed = (seed += 1);
          const toggle = allowMutual ? "on" : "off";
          const label = `n ${n}, toggle ${toggle}, excluded ${JSON.stringify(excluded)}`;
          it(label, { timeout: 60_000 }, () => {
            expectUniform({ n, excluded, allowMutual }, caseSeed);
          });
        }
      }
    }
  });

  describe("exact fallback is uniform", () => {
    for (const excluded of [[], [[0, 1]]] as Pair[][]) {
      it(`n 5, toggle on, excluded ${JSON.stringify(excluded)}`, { timeout: 60_000 }, () => {
        expectUniform({ n: 5, excluded, allowMutual: true }, 2_000 + excluded.length, {
          sampleAttempts: 0,
        });
      });
    }
  });
});

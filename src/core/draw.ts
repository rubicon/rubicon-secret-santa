// SPDX-License-Identifier: AGPL-3.0-only
import { randomBigInt, randomInt, type Rng } from "./random";

/**
 * Participants are indexes 0..n-1. Exclusions are unordered: a pair blocks both directions.
 * allowMutual is the "allow pairs to draw each other" toggle; off means a single chain.
 */
export interface DrawInput {
  n: number;
  excluded: ReadonlyArray<readonly [number, number]>;
  allowMutual: boolean;
}

/** recipientOf[giver] = recipient. "impossible" is only ever returned with a proof. */
export type DrawResult =
  | { kind: "ok"; recipientOf: number[] }
  | { kind: "impossible" }
  | { kind: "undecided" };

export interface DrawBudget {
  /** Rejection-sampling attempts before falling back (and again after a chain is found). */
  sampleAttempts: number;
  /** Node expansions the toggle-off chain search may make before giving up. */
  searchNodes: number;
  /** Largest n for the exact counting sampler (toggle on); its table has 2^n entries. */
  exactCountMaxN: number;
}

export const DEFAULT_DRAW_BUDGET: Readonly<DrawBudget> = Object.freeze({
  sampleAttempts: 200_000,
  searchNodes: 2_000_000,
  exactCountMaxN: 20,
});

/** The 2^n BigInt table is ~32 MB at n 20 and doubles per step; 21 leaves too little of 128 MB. */
const EXACT_COUNT_HARD_MAX_N = 20;

const IMPOSSIBLE: DrawResult = Object.freeze({ kind: "impossible" });
const UNDECIDED: DrawResult = Object.freeze({ kind: "undecided" });

/**
 * Draw a uniformly random valid assignment (spec section 7). Returns "impossible" only when no
 * valid assignment exists, and "undecided" when the budget runs out before either an assignment
 * or a proof of impossibility is found.
 */
export function draw(input: DrawInput, rng: Rng, budget: Partial<DrawBudget> = {}): DrawResult {
  const limits = resolveBudget(budget);
  const { n } = input;
  if (!Number.isInteger(n) || n < 0) {
    throw new RangeError(`draw needs a non-negative integer n, got ${n}`);
  }
  const allowed = allowedMatrix(n, input.excluded);
  return input.allowMutual
    ? drawAnyAssignment(n, allowed, rng, limits)
    : drawSingleChain(n, allowed, rng, limits);
}

function resolveBudget(budget: Partial<DrawBudget>): DrawBudget {
  const resolved: DrawBudget = {
    sampleAttempts: budget.sampleAttempts ?? DEFAULT_DRAW_BUDGET.sampleAttempts,
    searchNodes: budget.searchNodes ?? DEFAULT_DRAW_BUDGET.searchNodes,
    exactCountMaxN: budget.exactCountMaxN ?? DEFAULT_DRAW_BUDGET.exactCountMaxN,
  };
  for (const [name, value] of Object.entries(resolved)) {
    if (!Number.isInteger(value) || value < 0) {
      throw new RangeError(`draw budget ${name} must be a non-negative integer, got ${value}`);
    }
  }
  if (resolved.exactCountMaxN > EXACT_COUNT_HARD_MAX_N) {
    throw new RangeError(
      `draw budget exactCountMaxN must be at most ${EXACT_COUNT_HARD_MAX_N}, ` +
        `got ${resolved.exactCountMaxN}`,
    );
  }
  return resolved;
}

/** allowed[giver * n + recipient] is 1 when giver may give to recipient. */
function allowedMatrix(n: number, excluded: DrawInput["excluded"]): Uint8Array {
  const allowed = new Uint8Array(n * n).fill(1);
  for (let i = 0; i < n; i++) allowed[i * n + i] = 0;
  for (const [a, b] of excluded) {
    for (const person of [a, b]) {
      if (!Number.isInteger(person) || person < 0 || person >= n) {
        throw new RangeError(`excluded pair [${a}, ${b}] names someone outside 0..${n - 1}`);
      }
    }
    allowed[a * n + b] = 0;
    allowed[b * n + a] = 0;
  }
  return allowed;
}

// ---------------------------------------------------------------------------------------------
// Toggle on: any permutation with no fixed point and no excluded pair.

function drawAnyAssignment(
  n: number,
  allowed: Uint8Array,
  rng: Rng,
  budget: DrawBudget,
): DrawResult {
  if (!hasPerfectMatching(n, allowed)) return IMPOSSIBLE;
  const p = new Array<number>(n);
  for (let attempt = 0; attempt < budget.sampleAttempts; attempt++) {
    if (tryPermutation(n, allowed, rng, p)) return { kind: "ok", recipientOf: p };
  }
  if (n <= budget.exactCountMaxN) return sampleByCounting(n, allowed, rng);
  return UNDECIDED;
}

/**
 * One attempt: a forward Fisher-Yates shuffle into p, abandoned as soon as a placed recipient
 * is not allowed. A run that completes is exactly a uniformly random permutation, and an
 * abandoned run is always one that would have produced an invalid permutation, so an accepted
 * result is uniform over valid assignments. Each attempt restarts from scratch; redrawing only
 * the failing slot would bias the result.
 */
function tryPermutation(n: number, allowed: Uint8Array, rng: Rng, p: number[]): boolean {
  for (let i = 0; i < n; i++) p[i] = i;
  for (let i = 0; i < n; i++) {
    if (i < n - 1) {
      const j = i + randomInt(rng, n - i);
      const held = p[i] as number;
      p[i] = p[j] as number;
      p[j] = held;
    }
    if (allowed[i * n + (p[i] as number)] === 0) return false;
  }
  return true;
}

/** Kuhn's augmenting-path bipartite matching, giver -> allowed recipient. */
function hasPerfectMatching(n: number, allowed: Uint8Array): boolean {
  const giverOf = new Int32Array(n).fill(-1);
  const seen = new Uint8Array(n);
  const augment = (giver: number): boolean => {
    for (let r = 0; r < n; r++) {
      if (allowed[giver * n + r] === 0 || seen[r] === 1) continue;
      seen[r] = 1;
      const holder = giverOf[r] as number;
      if (holder === -1 || augment(holder)) {
        giverOf[r] = giver;
        return true;
      }
    }
    return false;
  };
  for (let giver = 0; giver < n; giver++) {
    seen.fill(0);
    if (!augment(giver)) return false;
  }
  return true;
}

/**
 * Exact sampler. count[mask] is the number of ways to give the recipients outside mask to
 * givers popcount(mask)..n-1, so count[0] is the number of valid assignments. Each giver in turn
 * takes recipient r with probability count[mask | r] / count[mask], which makes every valid
 * assignment equally likely.
 */
function sampleByCounting(n: number, allowed: Uint8Array, rng: Rng): DrawResult {
  const full = 2 ** n - 1;
  const popcount = new Uint8Array(full + 1);
  for (let mask = 1; mask <= full; mask++) {
    popcount[mask] = (popcount[mask >>> 1] as number) + (mask & 1);
  }
  const count = new Array<bigint>(full + 1);
  count[full] = 1n;
  for (let mask = full - 1; mask >= 0; mask--) {
    const row = (popcount[mask] as number) * n;
    let total = 0n;
    for (let r = 0; r < n; r++) {
      const bit = 1 << r;
      if ((mask & bit) === 0 && allowed[row + r] === 1) total += count[mask | bit] as bigint;
    }
    count[mask] = total;
  }
  if (count[0] === 0n) return IMPOSSIBLE;

  const recipientOf = new Array<number>(n);
  let mask = 0;
  for (let giver = 0; giver < n; giver++) {
    let pick = randomBigInt(rng, count[mask] as bigint);
    for (let r = 0; r < n; r++) {
      const bit = 1 << r;
      if ((mask & bit) !== 0 || allowed[giver * n + r] === 0) continue;
      const ways = count[mask | bit] as bigint;
      if (pick < ways) {
        recipientOf[giver] = r;
        mask |= bit;
        break;
      }
      pick -= ways;
    }
  }
  return { kind: "ok", recipientOf };
}

// ---------------------------------------------------------------------------------------------
// Toggle off: a single chain (one cycle through everyone).

function drawSingleChain(
  n: number,
  allowed: Uint8Array,
  rng: Rng,
  budget: DrawBudget,
): DrawResult {
  // Proof: a chain needs n >= 3, and gives everyone two distinct chain partners.
  if (n < 3) return IMPOSSIBLE;
  for (let i = 0; i < n; i++) {
    let partners = 0;
    for (let j = 0; j < n; j++) partners += allowed[i * n + j] as number;
    if (partners < 2) return IMPOSSIBLE;
  }

  const order = new Array<number>(n);
  if (sampleChain(n, allowed, rng, budget.sampleAttempts, order)) return chainResult(order);

  const search = findAnyChain(n, allowed, budget.searchNodes);
  if (search === "none") return IMPOSSIBLE;
  if (search === "out-of-budget") return UNDECIDED;
  // A chain exists, but the one the search found is not a uniform sample, so it is discarded.
  if (sampleChain(n, allowed, rng, budget.sampleAttempts, order)) return chainResult(order);
  return UNDECIDED;
}

/**
 * Fix person 0 first and shuffle everyone else after them (forward Fisher-Yates), abandoning an
 * attempt at the first link that is not allowed. As with tryPermutation, a full restart per
 * attempt keeps accepted chains uniform over all valid chains.
 */
function sampleChain(
  n: number,
  allowed: Uint8Array,
  rng: Rng,
  attempts: number,
  order: number[],
): boolean {
  attempt: for (let attempt = 0; attempt < attempts; attempt++) {
    for (let i = 0; i < n; i++) order[i] = i;
    for (let k = 1; k < n; k++) {
      if (k < n - 1) {
        const j = k + randomInt(rng, n - k);
        const held = order[k] as number;
        order[k] = order[j] as number;
        order[j] = held;
      }
      if (allowed[(order[k - 1] as number) * n + (order[k] as number)] === 0) continue attempt;
    }
    if (allowed[(order[n - 1] as number) * n] === 1) return true;
  }
  return false;
}

function chainResult(order: readonly number[]): DrawResult {
  const n = order.length;
  const recipientOf = new Array<number>(n);
  for (let k = 0; k < n; k++) recipientOf[order[k] as number] = order[(k + 1) % n] as number;
  return { kind: "ok", recipientOf };
}

/**
 * Exhaustive depth-first search for any Hamiltonian cycle through person 0, with no pruning.
 * "none" is returned only when every simple path from 0 was explored, which proves no chain
 * exists. Any refused expansion makes the search non-exhaustive, so it reports "out-of-budget".
 */
function findAnyChain(
  n: number,
  allowed: Uint8Array,
  nodeBudget: number,
): "found" | "none" | "out-of-budget" {
  const path = new Int32Array(n);
  const nextCandidate = new Int32Array(n);
  const onPath = new Uint8Array(n);
  onPath[0] = 1;
  let depth = 0;
  let expansions = 0;
  while (depth >= 0) {
    const at = path[depth] as number;
    if (depth === n - 1) {
      if (allowed[at * n] === 1) return "found";
      onPath[at] = 0;
      depth -= 1;
      continue;
    }
    let next = nextCandidate[depth] as number;
    while (next < n && (onPath[next] === 1 || allowed[at * n + next] === 0)) next += 1;
    if (next === n) {
      onPath[at] = 0;
      depth -= 1;
      continue;
    }
    nextCandidate[depth] = next + 1;
    if (expansions >= nodeBudget) return "out-of-budget";
    expansions += 1;
    depth += 1;
    path[depth] = next;
    nextCandidate[depth] = 0;
    onPath[next] = 1;
  }
  return "none";
}

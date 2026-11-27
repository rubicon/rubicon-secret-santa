// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import {
  isWellFormedEmail,
  normalizeEmail,
  validateDraft,
  type DrawingDraft,
} from "../../src/core/validate";

function draft(overrides: Partial<DrawingDraft> = {}): DrawingDraft {
  return {
    name: "Office exchange",
    mode: "private",
    allowMutual: false,
    exchangeDate: null,
    budget: null,
    participants: [
      { name: "Ann", label: null, email: "ann@example.com" },
      { name: "Bob", label: null, email: "bob@example.com" },
      { name: "Cy", label: null, email: "cy@example.com" },
    ],
    exclusions: [],
    ...overrides,
  };
}

function person(i: number) {
  return { name: `P${i}`, label: null, email: `p${i}@example.com` };
}

const fields = (d: DrawingDraft, max = 50) => validateDraft(d, max).map((e) => e.field);

describe("normalizeEmail", () => {
  it("trims and lowercases", () => {
    expect(normalizeEmail("  Ann@Example.COM ")).toBe("ann@example.com");
  });
});

describe("isWellFormedEmail", () => {
  it("accepts an ordinary address", () => {
    expect(isWellFormedEmail("ann@example.com")).toBe(true);
  });
  it.each([
    "",
    "ann",
    "@example.com",
    "ann@",
    "ann@example",
    "a@b@example.com",
    "an n@example.com",
    "ann@exam ple.com",
    "ann\t@example.com",
    "ann\u0000@example.com",
    "ann@example.com\n",
  ])("rejects %j", (bad) => {
    expect(isWellFormedEmail(bad)).toBe(false);
  });
  it("enforces the 254 character limit", () => {
    const ok = `${"a".repeat(64)}@${"b".repeat(185)}.com`;
    expect(ok.length).toBe(254);
    expect(isWellFormedEmail(ok)).toBe(true);
    expect(isWellFormedEmail(`a${ok}`)).toBe(false);
  });
});

describe("validateDraft", () => {
  it("accepts a valid draft", () => {
    expect(validateDraft(draft(), 50)).toEqual([]);
  });

  it("rejects an empty or over-long name", () => {
    expect(fields(draft({ name: "" }))).toEqual(["name"]);
    expect(fields(draft({ name: "   " }))).toEqual(["name"]);
    expect(fields(draft({ name: "x".repeat(61) }))).toEqual(["name"]);
    expect(fields(draft({ name: "x".repeat(60) }))).toEqual([]);
  });

  it("rejects a budget over 60 characters", () => {
    expect(fields(draft({ budget: "x".repeat(61) }))).toEqual(["budget"]);
    expect(fields(draft({ budget: "x".repeat(60) }))).toEqual([]);
  });

  it("rejects an exchange date that is not YYYY-MM-DD", () => {
    expect(fields(draft({ exchangeDate: "12/25/2026" }))).toEqual(["exchangeDate"]);
    expect(fields(draft({ exchangeDate: "2026-13-01" }))).toEqual(["exchangeDate"]);
    expect(fields(draft({ exchangeDate: "2026-02-30" }))).toEqual(["exchangeDate"]);
    expect(fields(draft({ exchangeDate: "2026-12-25" }))).toEqual([]);
  });

  it("rejects a mode other than private", () => {
    const bad = draft({ mode: "display" as unknown as "private" });
    expect(fields(bad)).toEqual(["mode"]);
  });

  it("requires two participants with pairs on, three with pairs off", () => {
    const one = [person(0)];
    expect(fields(draft({ participants: one, allowMutual: true }))).toEqual(["participants"]);
    expect(fields(draft({ participants: [], allowMutual: true }))).toEqual(["participants"]);
    const two = [person(0), person(1)];
    expect(fields(draft({ participants: two, allowMutual: false }))).toEqual(["participants"]);
    expect(fields(draft({ participants: two, allowMutual: true }))).toEqual([]);
  });

  it("reports a duplicate email on the later index, after normalizing", () => {
    const d = draft({
      participants: [
        { name: "Ann", label: null, email: "Ann@Example.com " },
        { name: "Bob", label: null, email: "ann@example.com" },
        { name: "Cy", label: null, email: "cy@example.com" },
      ],
    });
    expect(fields(d)).toEqual(["participants[1].email"]);
  });

  it("requires a distinguishing label for duplicate display names", () => {
    const same = draft({
      participants: [
        { name: "Sam", label: null, email: "sam1@example.com" },
        { name: "Sam", label: null, email: "sam2@example.com" },
        { name: "Cy", label: null, email: "cy@example.com" },
      ],
    });
    expect(fields(same)).toEqual(["participants[1].label"]);

    const caseOnly = draft({
      participants: [
        { name: "Sam", label: null, email: "sam1@example.com" },
        { name: " sam ", label: "", email: "sam2@example.com" },
        { name: "Cy", label: null, email: "cy@example.com" },
      ],
    });
    expect(fields(caseOnly)).toEqual(["participants[1].label"]);

    const distinct = draft({
      participants: [
        { name: "Sam", label: "Sam (Ohio)", email: "sam1@example.com" },
        { name: "Sam", label: "Sam (Texas)", email: "sam2@example.com" },
        { name: "Cy", label: null, email: "cy@example.com" },
      ],
    });
    expect(validateDraft(distinct, 50)).toEqual([]);
  });

  it("rejects a malformed email at its index", () => {
    const d = draft({
      participants: [
        { name: "Ann", label: null, email: "ann@example.com" },
        { name: "Bob", label: null, email: "not-an-email" },
        { name: "Cy", label: null, email: "cy@example.com" },
      ],
    });
    expect(fields(d)).toEqual(["participants[1].email"]);
  });

  it("rejects out-of-range and self exclusions at their index", () => {
    expect(fields(draft({ exclusions: [[0, 1], [0, 3]] }))).toEqual(["exclusions[1]"]);
    expect(fields(draft({ exclusions: [[-1, 1]] }))).toEqual(["exclusions[0]"]);
    expect(fields(draft({ exclusions: [[1.5, 2]] }))).toEqual(["exclusions[0]"]);
    expect(fields(draft({ exclusions: [[1, 1]] }))).toEqual(["exclusions[0]"]);
    expect(fields(draft({ exclusions: [[0, 1], [1, 2]] }))).toEqual([]);
  });

  it("enforces the participant cap and clamps it to 100", () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => person(i));
    expect(fields(draft({ participants: many(6) }), 5)).toEqual(["participants"]);
    expect(fields(draft({ participants: many(5) }), 5)).toEqual([]);
    expect(fields(draft({ participants: many(101) }), 500)).toEqual(["participants"]);
    expect(fields(draft({ participants: many(100) }), 500)).toEqual([]);
  });
});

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

  it("rejects an exchange date on or after the deletion date, and names that date (review M5)", () => {
    // Deleted at 15:00 UTC on 1 March 2027; dates are shown in UTC.
    const deleteAt = Date.UTC(2027, 2, 1, 15, 0, 0);
    const at = (exchangeDate: string) => validateDraft(draft({ exchangeDate }), 50, deleteAt);
    expect(at("2027-02-28")).toEqual([]);
    const message = "The exchange date must be before the deletion date, March 1, 2027.";
    expect(at("2027-03-01")).toEqual([{ field: "exchangeDate", message }]);
    expect(at("2027-03-02")).toEqual([{ field: "exchangeDate", message }]);
    // A malformed date keeps its own message only.
    expect(at("2027-13-01").map((e) => e.message)).toEqual(["The exchange date must be a real date in YYYY-MM-DD form."]);
    expect(validateDraft(draft({ exchangeDate: null }), 50, deleteAt)).toEqual([]);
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

  it("rejects an empty or over-long participant name, and an over-long label, as the form does (review M8)", () => {
    const withFirst = (change: Record<string, unknown>) => {
      const d = draft();
      d.participants[0] = { ...d.participants[0]!, ...change };
      return d;
    };
    expect(fields(withFirst({ name: "" }))).toEqual(["participants[0].name"]);
    expect(fields(withFirst({ name: "   " }))).toEqual(["participants[0].name"]);
    expect(fields(withFirst({ name: "x".repeat(61) }))).toEqual(["participants[0].name"]);
    expect(fields(withFirst({ name: ` ${"x".repeat(60)} ` }))).toEqual([]);
    expect(fields(withFirst({ label: "x".repeat(61) }))).toEqual(["participants[0].label"]);
    expect(fields(withFirst({ label: ` ${"x".repeat(60)} ` }))).toEqual([]);
    expect(fields(withFirst({ label: "  " }))).toEqual([]);
    const messages = (change: Record<string, unknown>) => validateDraft(withFirst(change), 50).map((e) => e.message);
    expect(messages({ name: " " })).toEqual(["Enter a name."]);
    expect(messages({ name: "x".repeat(61) })).toEqual(["The name can be at most 60 characters."]);
    expect(messages({ label: "x".repeat(61) })).toEqual(["The label can be at most 60 characters."]);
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

  describe("non-conforming shapes", () => {
    const bad = (patch: Record<string, unknown>) =>
      ({ ...draft(), ...patch }) as unknown as DrawingDraft;
    const run = (d: DrawingDraft) => {
      let out: string[] = [];
      expect(() => {
        out = fields(d);
      }).not.toThrow();
      return out;
    };

    it("reports a non-string name", () => {
      expect(run(bad({ name: 42 }))).toEqual(["name"]);
      expect(run(bad({ name: null }))).toEqual(["name"]);
    });
    it("reports a non-string budget and exchangeDate", () => {
      expect(run(bad({ budget: 20 }))).toEqual(["budget"]);
      expect(run(bad({ exchangeDate: 20261225 }))).toEqual(["exchangeDate"]);
    });
    it("reports a non-boolean allowMutual", () => {
      expect(run(bad({ allowMutual: "yes" }))).toEqual(["allowMutual"]);
    });
    it("reports participants that is not an array", () => {
      expect(run(bad({ participants: "ann" }))).toEqual(["participants"]);
      expect(run(bad({ participants: null }))).toEqual(["participants"]);
    });
    it("reports a participant with a bad shape at its index", () => {
      const people = [
        { name: "Ann", label: null, email: "ann@example.com" },
        { name: "Bob", label: null, email: null },
        { name: 7, label: null, email: "cy@example.com" },
        null,
      ];
      expect(run(bad({ participants: people }))).toEqual([
        "participants[1].email",
        "participants[2].name",
        "participants[3]",
      ]);
      const label = [
        { name: "Ann", label: 5, email: "ann@example.com" },
        { name: "Bob", label: null, email: 12 },
        { name: "Cy", label: null, email: "cy@example.com" },
      ];
      expect(run(bad({ participants: label }))).toEqual([
        "participants[0].label",
        "participants[1].email",
      ]);
    });
    it("reports exclusions that is not an array", () => {
      expect(run(bad({ exclusions: "0-1" }))).toEqual(["exclusions"]);
    });
    it("reports a malformed exclusions entry at its index", () => {
      expect(run(bad({ exclusions: [null, [0, 1], "ab", [0], [0, "1"]] }))).toEqual([
        "exclusions[0]",
        "exclusions[2]",
        "exclusions[3]",
        "exclusions[4]",
      ]);
    });
    it("does not throw when the draft itself is not an object", () => {
      expect(() => validateDraft(null as unknown as DrawingDraft, 50)).not.toThrow();
      expect(validateDraft(null as unknown as DrawingDraft, 50).length).toBeGreaterThan(0);
    });
  });
});

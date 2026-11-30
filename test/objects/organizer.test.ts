// SPDX-License-Identifier: AGPL-3.0-only
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { DAY_MS, DEFAULT_CAPS } from "../../src/core/caps";
import { organizerStub } from "../../src/objects/organizer";

function freshStub() {
  return organizerStub(env, `${crypto.randomUUID()}@example.com`);
}

async function usageRows(stub: ReturnType<typeof freshStub>, kind?: "drawing" | "email") {
  return runInDurableObject(stub, (_instance, state) =>
    state.storage.sql
      .exec(
        kind === undefined
          ? "SELECT at FROM usage ORDER BY at"
          : "SELECT at FROM usage WHERE kind = ? ORDER BY at",
        ...(kind === undefined ? [] : [kind]),
      )
      .toArray(),
  );
}

const T0 = Date.UTC(2026, 11, 1, 23, 30, 0);
const DELETE_AFTER = 7_776_000_000;

function entry(n: number, createdAt: number) {
  return { id: `drawing-${n}`, name: `Drawing ${n}`, createdAt, deleteAt: createdAt + DELETE_AFTER };
}

describe("organizerStub", () => {
  it("keys the object by the normalized email", async () => {
    const email = `${crypto.randomUUID()}@example.com`;
    await organizerStub(env, email).setDisplayName("Alex");
    expect(await organizerStub(env, `  ${email.toUpperCase()} `).getProfile()).toEqual({
      displayName: "Alex",
    });
  });

  it("gives different organizers separate state", async () => {
    const a = freshStub();
    const b = freshStub();
    await a.setDisplayName("Alex");
    expect(await b.getProfile()).toEqual({ displayName: null });
  });
});

describe("display name", () => {
  it("is null until set, then round-trips trimmed", async () => {
    const stub = freshStub();
    expect(await stub.getProfile()).toEqual({ displayName: null });
    await stub.setDisplayName("  Alex Organizer  ");
    expect(await stub.getProfile()).toEqual({ displayName: "Alex Organizer" });
    await stub.setDisplayName("Sam");
    expect(await stub.getProfile()).toEqual({ displayName: "Sam" });
  });

  it("accepts 1 and 60 characters", async () => {
    const stub = freshStub();
    await stub.setDisplayName("A");
    expect(await stub.getProfile()).toEqual({ displayName: "A" });
    await stub.setDisplayName("B".repeat(60));
    expect(await stub.getProfile()).toEqual({ displayName: "B".repeat(60) });
  });

  it("refuses an empty, blank or 61-character name and keeps the old one", async () => {
    const stub = freshStub();
    await stub.setDisplayName("Alex");
    const refused = { ok: false, error: "The name must be 1 to 60 characters." };
    expect(await stub.setDisplayName("")).toEqual(refused);
    expect(await stub.setDisplayName("   ")).toEqual(refused);
    expect(await stub.setDisplayName("C".repeat(61))).toEqual(refused);
    expect(await stub.getProfile()).toEqual({ displayName: "Alex" });
  });

  it("reports success when the name is stored", async () => {
    expect(await freshStub().setDisplayName("Alex")).toEqual({ ok: true });
  });
});

describe("saved people", () => {
  it("adds, lists in insertion order, and removes", async () => {
    const stub = freshStub();
    expect(await stub.listPeople()).toEqual([]);
    const a = await stub.addPerson("  Ann  ", "Ann@Example.com", DEFAULT_CAPS.maxSavedPeople);
    const b = await stub.addPerson("Bob", "bob@example.com", DEFAULT_CAPS.maxSavedPeople);
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(await stub.listPeople()).toEqual([
      { id: a.id, name: "Ann", email: "ann@example.com" },
      { id: b.id, name: "Bob", email: "bob@example.com" },
    ]);
    await stub.removePerson(a.id);
    expect(await stub.listPeople()).toEqual([{ id: b.id, name: "Bob", email: "bob@example.com" }]);
  });

  it("refuses a duplicate email that differs only in case or spacing", async () => {
    const stub = freshStub();
    await stub.addPerson("Ann", "ann@example.com", DEFAULT_CAPS.maxSavedPeople);
    expect(await stub.addPerson("Ann Again", "  ANN@Example.COM ", DEFAULT_CAPS.maxSavedPeople)).toEqual({
      ok: false,
      error: "This person is already in your list.",
    });
    expect(await stub.listPeople()).toHaveLength(1);
  });

  it("refuses a malformed email and an empty name", async () => {
    const stub = freshStub();
    expect(await stub.addPerson("Ann", "not-an-email", DEFAULT_CAPS.maxSavedPeople)).toEqual({
      ok: false,
      error: "Enter a valid email address.",
    });
    expect(await stub.addPerson("   ", "ann@example.com", DEFAULT_CAPS.maxSavedPeople)).toEqual({
      ok: false,
      error: "Enter a name.",
    });
    expect(await stub.listPeople()).toEqual([]);
  });

  it("holds at most the saved-people cap: the 200th is added, the 201st refused", async () => {
    const stub = freshStub();
    expect(DEFAULT_CAPS.maxSavedPeople).toBe(200);
    await runInDurableObject(stub, (_i, state) => {
      for (let i = 1; i <= 199; i++) {
        state.storage.sql.exec("INSERT INTO people (name, email) VALUES (?, ?)", `Person ${i}`, `p${i}@example.com`);
      }
    });
    expect(await stub.addPerson("Two Hundred", "p200@example.com", DEFAULT_CAPS.maxSavedPeople)).toMatchObject({ ok: true });
    expect(await stub.addPerson("One Too Many", "p201@example.com", DEFAULT_CAPS.maxSavedPeople)).toEqual({
      ok: false,
      error: "Your list already has 200 people, the most allowed. Remove someone before adding another.",
    });
    expect(await stub.listPeople()).toHaveLength(200);
  });

  it("refuses an add when the cap is not a non-negative integer (fails closed)", async () => {
    const stub = freshStub();
    expect(await stub.addPerson("Ann", "ann@example.com", Number.NaN)).toEqual({
      ok: false,
      error: "No one can be added: the settings of this app are incomplete. Tell the person who runs it.",
    });
    expect(await stub.listPeople()).toEqual([]);
  });

  it("frees the email slot when a person is removed", async () => {
    const stub = freshStub();
    const first = await stub.addPerson("Ann", "ann@example.com", DEFAULT_CAPS.maxSavedPeople);
    if (!first.ok) throw new Error("setup failed");
    await stub.removePerson(first.id);
    const again = await stub.addPerson("Ann", "ann@example.com", DEFAULT_CAPS.maxSavedPeople);
    expect(again.ok).toBe(true);
  });

  it("ignores removing an id that does not exist", async () => {
    const stub = freshStub();
    await stub.addPerson("Ann", "ann@example.com", DEFAULT_CAPS.maxSavedPeople);
    await stub.removePerson(9999);
    expect(await stub.listPeople()).toHaveLength(1);
  });
});

describe("drawing index and caps", () => {
  it("records and lists drawings, newest first, and forgets one", async () => {
    const stub = freshStub();
    expect(await stub.reserveDrawing(entry(1, T0), DEFAULT_CAPS)).toEqual({ ok: true });
    expect(await stub.reserveDrawing(entry(2, T0 + 1000), DEFAULT_CAPS)).toEqual({ ok: true });
    expect(await stub.listDrawings()).toEqual([entry(2, T0 + 1000), entry(1, T0)]);
    await stub.forgetDrawing("drawing-2");
    expect(await stub.listDrawings()).toEqual([entry(1, T0)]);
  });

  it("refuses the 11th active drawing", async () => {
    const stub = freshStub();
    for (let n = 1; n <= 10; n++) {
      expect(await stub.reserveDrawing(entry(n, T0 + n), DEFAULT_CAPS)).toEqual({ ok: true });
    }
    expect(await stub.reserveDrawing(entry(11, T0 + 11), DEFAULT_CAPS)).toEqual({
      ok: false,
      error: "active_cap",
    });
    expect(await stub.listDrawings()).toHaveLength(10);
  });

  it("refuses the 11th creation in 24 hours even after one is forgotten", async () => {
    const stub = freshStub();
    for (let n = 1; n <= 10; n++) {
      await stub.reserveDrawing(entry(n, T0 + n), DEFAULT_CAPS);
    }
    await stub.forgetDrawing("drawing-1");
    expect(await stub.reserveDrawing(entry(11, T0 + 11), DEFAULT_CAPS)).toEqual({
      ok: false,
      error: "daily_cap",
    });
    expect(await stub.listDrawings()).toHaveLength(9);
  });

  it("allows another creation 24 hours after the first, but not one millisecond earlier", async () => {
    const stub = freshStub();
    for (let n = 1; n <= 10; n++) {
      await stub.reserveDrawing(entry(n, T0 + (n - 1) * 1000), DEFAULT_CAPS);
    }
    for (let n = 1; n <= 10; n++) await stub.forgetDrawing(`drawing-${n}`);
    expect(await stub.reserveDrawing(entry(11, T0 + DAY_MS - 1), DEFAULT_CAPS)).toEqual({
      ok: false,
      error: "daily_cap",
    });
    expect(await stub.reserveDrawing(entry(11, T0 + DAY_MS), DEFAULT_CAPS)).toEqual({ ok: true });
  });

  it("uses the caps it is given", async () => {
    const stub = freshStub();
    const caps = { ...DEFAULT_CAPS, maxActiveDrawings: 1, maxDrawingsPerDay: 5 };
    expect(await stub.reserveDrawing(entry(1, T0), caps)).toEqual({ ok: true });
    expect(await stub.reserveDrawing(entry(2, T0 + 1), caps)).toEqual({
      ok: false,
      error: "active_cap",
    });
  });

  it("does not count a drawing already past its delete_at as active", async () => {
    const stub = freshStub();
    const caps = { ...DEFAULT_CAPS, maxActiveDrawings: 1 };
    const old = { id: "old", name: "Old", createdAt: T0 - 2 * DAY_MS, deleteAt: T0 - DAY_MS };
    expect(await stub.reserveDrawing(old, caps)).toEqual({ ok: true });
    expect(await stub.reserveDrawing(entry(1, T0), caps)).toEqual({ ok: true });
  });

  it("fails closed on an invalid maxActiveDrawings, and records nothing", async () => {
    const stub = freshStub();
    const bad = [Number.NaN, undefined, null, -1, 1.5, Number.POSITIVE_INFINITY, "10"];
    for (const value of bad) {
      const caps = { ...DEFAULT_CAPS, maxActiveDrawings: value as unknown as number };
      expect(await stub.reserveDrawing(entry(1, T0), caps)).toEqual({
        ok: false,
        error: "active_cap",
      });
    }
    const missing: Partial<typeof DEFAULT_CAPS> = { ...DEFAULT_CAPS };
    delete missing.maxActiveDrawings;
    expect(await stub.reserveDrawing(entry(1, T0), missing as typeof DEFAULT_CAPS)).toEqual({
      ok: false,
      error: "active_cap",
    });
    expect(await stub.listDrawings()).toEqual([]);
    expect(await usageRows(stub)).toEqual([]);
  });

  it("fails closed on an invalid maxDrawingsPerDay, and records nothing", async () => {
    const stub = freshStub();
    const bad = [Number.NaN, undefined, null, -1, 1.5, Number.POSITIVE_INFINITY, "10"];
    for (const value of bad) {
      const caps = { ...DEFAULT_CAPS, maxDrawingsPerDay: value as unknown as number };
      expect(await stub.reserveDrawing(entry(1, T0), caps)).toEqual({
        ok: false,
        error: "daily_cap",
      });
    }
    const missing: Partial<typeof DEFAULT_CAPS> = { ...DEFAULT_CAPS };
    delete missing.maxDrawingsPerDay;
    expect(await stub.reserveDrawing(entry(1, T0), missing as typeof DEFAULT_CAPS)).toEqual({
      ok: false,
      error: "daily_cap",
    });
    expect(await stub.listDrawings()).toEqual([]);
    expect(await usageRows(stub)).toEqual([]);
  });

  it("checks maxActiveDrawings before maxDrawingsPerDay", async () => {
    const stub = freshStub();
    const caps = { ...DEFAULT_CAPS, maxActiveDrawings: Number.NaN, maxDrawingsPerDay: Number.NaN };
    expect(await stub.reserveDrawing(entry(1, T0), caps)).toEqual({ ok: false, error: "active_cap" });
  });

  it("fails closed when the caps object itself is missing", async () => {
    const stub = freshStub();
    expect(await stub.reserveDrawing(entry(1, T0), undefined as unknown as typeof DEFAULT_CAPS)).toEqual({
      ok: false,
      error: "active_cap",
    });
    expect(await stub.listDrawings()).toEqual([]);
  });

  it("refuses a createdAt that is not a finite integer, and records nothing", async () => {
    const stub = freshStub();
    for (const createdAt of [Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
      const result = await stub.reserveDrawing(
        { id: "x", name: "X", createdAt, deleteAt: T0 + DELETE_AFTER },
        DEFAULT_CAPS,
      );
      expect(result.ok).toBe(false);
    }
    expect(await stub.listDrawings()).toEqual([]);
    expect(await usageRows(stub)).toEqual([]);
  });

  it("a far-future createdAt does not erase email history", async () => {
    const stub = freshStub();
    expect(await stub.reserveEmails(300, T0, 300)).toBe(true);
    expect(await stub.reserveDrawing(entry(1, T0 + 100 * DAY_MS), DEFAULT_CAPS)).toEqual({ ok: true });
    expect(await usageRows(stub, "email")).toEqual([{ at: T0 }]);
  });

  it("two concurrent reservations at the cap grant exactly one", async () => {
    const stub = freshStub();
    const caps = { ...DEFAULT_CAPS, maxActiveDrawings: 1 };
    const first = stub.reserveDrawing(entry(1, T0), caps);
    const second = stub.reserveDrawing(entry(2, T0), caps);
    const results = await Promise.all([first, second]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(await stub.listDrawings()).toHaveLength(1);
  });

  it("deletes usage rows older than 24 hours in the same step that reads them", async () => {
    const stub = freshStub();
    await stub.reserveDrawing(entry(1, T0), DEFAULT_CAPS);
    await stub.reserveDrawing(entry(2, T0 + DAY_MS), DEFAULT_CAPS);
    const rows = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql.exec("SELECT at FROM usage WHERE kind = 'drawing' ORDER BY at").toArray(),
    );
    expect(rows).toEqual([{ at: T0 + DAY_MS }]);
  });
});

describe("reserveEmails", () => {
  it("grants up to the cap and then refuses", async () => {
    const stub = freshStub();
    expect(await stub.reserveEmails(300, T0, 300)).toBe(true);
    expect(await stub.reserveEmails(1, T0 + 1, 300)).toBe(false);
  });

  it("refuses 301 against a cap of 300 and leaves the count unchanged", async () => {
    const stub = freshStub();
    expect(await stub.reserveEmails(301, T0, 300)).toBe(false);
    expect(await stub.reserveEmails(300, T0, 300)).toBe(true);
  });

  it("is all or nothing: a refused request records nothing", async () => {
    const stub = freshStub();
    expect(await stub.reserveEmails(200, T0, 300)).toBe(true);
    expect(await stub.reserveEmails(150, T0 + 1, 300)).toBe(false);
    expect(await stub.reserveEmails(100, T0 + 2, 300)).toBe(true);
    expect(await stub.reserveEmails(1, T0 + 3, 300)).toBe(false);
  });

  it("uses a rolling window: 300 sent at 23:30 UTC still block at 00:30 UTC next day", async () => {
    const stub = freshStub();
    const at2330 = Date.UTC(2026, 11, 1, 23, 30, 0);
    const at0030 = Date.UTC(2026, 11, 2, 0, 30, 0);
    expect(await stub.reserveEmails(300, at2330, 300)).toBe(true);
    expect(await stub.reserveEmails(1, at0030, 300)).toBe(false);
    expect(await stub.reserveEmails(1, at2330 + DAY_MS - 1, 300)).toBe(false);
    expect(await stub.reserveEmails(1, at2330 + DAY_MS, 300)).toBe(true);
  });

  it("two concurrent reservations of 200 against a cap of 300 grant exactly one", async () => {
    const stub = freshStub();
    const first = stub.reserveEmails(200, T0, 300);
    const second = stub.reserveEmails(200, T0, 300);
    const results = await Promise.all([first, second]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("refuses a zero, negative, fractional or NaN count and records nothing", async () => {
    const stub = freshStub();
    for (const count of [0, -1, 1.5, Number.NaN]) {
      expect(await stub.reserveEmails(count, T0, 300)).toBe(false);
    }
    expect(await stub.reserveEmails(300, T0, 300)).toBe(true);
  });

  it("fails closed on a cap that is not a non-negative integer, and records nothing", async () => {
    const stub = freshStub();
    for (const cap of [Number.NaN, undefined, null, -1, 1.5, Number.POSITIVE_INFINITY, "300"]) {
      expect(await stub.reserveEmails(10, T0, cap as unknown as number)).toBe(false);
    }
    expect(await usageRows(stub)).toEqual([]);
    expect(await stub.reserveEmails(300, T0, 300)).toBe(true);
  });

  it("refuses a now that is not a finite integer, and records nothing", async () => {
    const stub = freshStub();
    for (const now of [Number.NaN, Number.POSITIVE_INFINITY, 1.5, undefined, "1"]) {
      expect(await stub.reserveEmails(10, now as unknown as number, 300)).toBe(false);
    }
    expect(await usageRows(stub)).toEqual([]);
  });

  it("a far-future now does not erase drawing-creation history", async () => {
    const stub = freshStub();
    await stub.reserveDrawing(entry(1, T0), DEFAULT_CAPS);
    expect(await stub.reserveEmails(1, T0 + 100 * DAY_MS, 300)).toBe(true);
    expect(await usageRows(stub, "drawing")).toEqual([{ at: T0 }]);
  });

  it("keeps email and drawing usage separate", async () => {
    const stub = freshStub();
    expect(await stub.reserveEmails(300, T0, 300)).toBe(true);
    expect(await stub.reserveDrawing(entry(1, T0), DEFAULT_CAPS)).toEqual({ ok: true });
  });

  it("drawing usage does not count toward the email cap", async () => {
    const stub = freshStub();
    for (let n = 1; n <= 10; n++) {
      expect(await stub.reserveDrawing(entry(n, T0 + n), DEFAULT_CAPS)).toEqual({ ok: true });
    }
    expect(await stub.reserveEmails(300, T0 + 11, 300)).toBe(true);
  });
});

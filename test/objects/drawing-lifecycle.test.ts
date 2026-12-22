// SPDX-License-Identifier: AGPL-3.0-only
import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Caller } from "../../src/core/authz";
import { DEFAULT_CAPS } from "../../src/core/caps";
import type { DrawingDraft } from "../../src/core/validate";
import { RETENTION_MS, drawingStub, type Drawing } from "../../src/objects/drawing";
import { organizerStub } from "../../src/objects/organizer";
import { registryStub } from "../../src/objects/registry";

const ADMIN: Caller = { email: "admin@example.com", isAdmin: true };

function organizer(): Caller {
  return { email: `${crypto.randomUUID()}@example.com`, isAdmin: false };
}

function draft(overrides: Partial<DrawingDraft> = {}): DrawingDraft {
  return {
    name: "Family drawing",
    mode: "private",
    allowMutual: false,
    exchangeDate: "2026-12-24",
    budget: "$30",
    participants: [
      { name: "Ana", label: null, email: "ana@example.com" },
      { name: "Ben", label: "cousin", email: "Ben@Example.com " },
      { name: "Cy", label: null, email: "cy@example.com" },
      { name: "Di", label: null, email: "di@example.com" },
      { name: "Ed", label: null, email: "ed@example.com" },
    ],
    exclusions: [[0, 1]],
    ...overrides,
  };
}

/** The default draft with its first participant changed. */
function withFirst(change: Partial<DrawingDraft["participants"][number]>): DrawingDraft {
  const d = draft();
  d.participants[0] = { ...d.participants[0]!, ...change };
  return d;
}

type Stub = NonNullable<ReturnType<typeof drawingStub>>;

function newStub(): { id: string; stub: Stub } {
  const id = env.DRAWING.newUniqueId().toString();
  return { id, stub: drawingStub(env, id)! };
}

async function created(owner: Caller, d: DrawingDraft = draft(), now = Date.now()) {
  const { id, stub } = newStub();
  const result = await stub.create({
    draft: d,
    organizer: owner.email,
    organizerName: "Organizer",
    caps: DEFAULT_CAPS,
    now,
  });
  expect(result).toEqual({ ok: true });
  return { id, stub };
}

/**
 * A drawing in the organizer's index but with no registry row: the create flow stopped between
 * create and registration (review I1, window 2).
 */
async function indexedOnly(owner: Caller) {
  const now = Date.now();
  const { id, stub } = await created(owner, draft(), now);
  const entry = { id, name: "Family drawing", createdAt: now, deleteAt: now + RETENTION_MS };
  expect(await organizerStub(env, owner.email).reserveDrawing(entry, DEFAULT_CAPS)).toEqual({ ok: true });
  return { id, stub };
}

/** Register the drawing the way the create route will: organizer index, then registry. */
async function registered(owner: Caller) {
  const now = Date.now();
  const { id, stub } = await created(owner, draft(), now);
  const entry = { id, name: "Family drawing", createdAt: now, deleteAt: now + RETENTION_MS };
  expect(await organizerStub(env, owner.email).reserveDrawing(entry, DEFAULT_CAPS)).toEqual({ ok: true });
  expect(await registryStub(env).registerDrawing({ ...entry, organizer: owner.email })).toEqual({ ok: true });
  return { id, stub };
}

const DRAWING_TABLES = "('meta', 'participants', 'exclusions', 'assignment', 'links', 'sends', 'resend_log')";

async function drawingTables(stub: Stub): Promise<string[]> {
  return runInDurableObject(stub, (_i, state) =>
    state.storage.sql
      .exec<{ name: string }>(`SELECT name FROM sqlite_master WHERE name IN ${DRAWING_TABLES}`)
      .toArray()
      .map((r) => r.name),
  );
}

async function alarmOf(stub: Stub): Promise<number | null> {
  return runInDurableObject(stub, (_i, state) => state.storage.getAlarm());
}

async function expire(stub: Stub) {
  await runInDurableObject(stub, (_i, state) => {
    state.storage.sql.exec("UPDATE meta SET delete_at = ?", Date.now() - 1000);
  });
}

async function registryHas(id: string): Promise<boolean> {
  return runInDurableObject(registryStub(env), (_i, state) =>
    state.storage.sql.exec("SELECT id FROM drawings WHERE id = ?", id).toArray().length === 1,
  );
}

async function indexHas(owner: Caller, id: string): Promise<boolean> {
  return (await organizerStub(env, owner.email).listDrawings()).some((d) => d.id === id);
}

async function snapshot(stub: Stub) {
  return runInDurableObject(stub, (_i, state) => {
    const sql = state.storage.sql;
    return {
      meta: sql.exec("SELECT * FROM meta").toArray(),
      assignment: sql.exec("SELECT * FROM assignment ORDER BY giver").toArray(),
      sends: sql.exec("SELECT * FROM sends ORDER BY id").toArray(),
    };
  });
}

/** Every object key anywhere in a JSON-serializable value. */
function allKeys(value: unknown, out: Set<string> = new Set()): Set<string> {
  if (Array.isArray(value)) {
    for (const v of value) allKeys(v, out);
  } else if (typeof value === "object" && value !== null) {
    for (const [k, v] of Object.entries(value)) {
      out.add(k);
      allKeys(v, out);
    }
  }
  return out;
}

function expectNoPairing(view: unknown) {
  const keys = allKeys(JSON.parse(JSON.stringify(view)));
  for (const forbidden of ["assignment", "recipient", "recipientOf", "giver"]) {
    expect(keys.has(forbidden)).toBe(false);
  }
}

describe("create and organizerView", () => {
  it("lists the participants before the draw, with no pairing anywhere", async () => {
    const owner = organizer();
    const now = Date.now();
    const { stub } = await created(owner, draft(), now);

    const view = await stub.organizerView(owner);

    expect(view).toEqual({
      kind: "view",
      name: "Family drawing",
      mode: "private",
      drawn: false,
      exchangeDate: "2026-12-24",
      budget: "$30",
      deleteAt: now + RETENTION_MS,
      participants: [
        { id: 1, name: "Ana", label: null, email: "ana@example.com", delivery: "not_sent", failure: null },
        { id: 2, name: "Ben", label: "cousin", email: "ben@example.com", delivery: "not_sent", failure: null },
        { id: 3, name: "Cy", label: null, email: "cy@example.com", delivery: "not_sent", failure: null },
        { id: 4, name: "Di", label: null, email: "di@example.com", delivery: "not_sent", failure: null },
        { id: 5, name: "Ed", label: null, email: "ed@example.com", delivery: "not_sent", failure: null },
      ],
      organizerEmails: "none",
    });
    expectNoPairing(view);
  });

  it("keeps delete_at at 90 days after creation and sets the alarm for it", async () => {
    expect(RETENTION_MS).toBe(7_776_000_000);
    const now = Date.now();
    const { stub } = await created(organizer(), draft(), now);
    const meta = await runInDurableObject(stub, (_i, state) =>
      state.storage.sql.exec<{ created_at: number; delete_at: number }>("SELECT created_at, delete_at FROM meta").one(),
    );
    expect(meta).toEqual({ created_at: now, delete_at: now + RETENTION_MS });
    expect(await alarmOf(stub)).toBe(now + RETENTION_MS);
  });

  it("answers not_found to another organizer and the view to the admin", async () => {
    const owner = organizer();
    const { stub } = await created(owner);
    expect(await stub.organizerView(organizer())).toEqual({ kind: "not_found" });
    expect(await stub.organizerView(ADMIN)).toMatchObject({ kind: "view", name: "Family drawing" });
  });

  it("matches the organizer email case-insensitively", async () => {
    const owner = organizer();
    const { stub } = await created({ ...owner, email: owner.email.toUpperCase() });
    expect(await stub.organizerView(owner)).toMatchObject({ kind: "view" });
  });

  it("answers not_found for a drawing that was never created, and stores nothing", async () => {
    const { stub } = newStub();
    expect(await stub.organizerView(ADMIN)).toEqual({ kind: "not_found" });
    expect(await stub.drawNames(ADMIN, "key")).toEqual({ kind: "not_found" });
    expect(await stub.deleteNow(ADMIN)).toBe("not_found");
    expect(await drawingTables(stub)).toEqual([]);
  });

  it("refuses a second create and keeps the first", async () => {
    const owner = organizer();
    const { stub } = await created(owner);
    const again = await stub.create({
      draft: draft({ name: "Other" }),
      organizer: owner.email,
      organizerName: "Organizer",
      caps: DEFAULT_CAPS,
      now: Date.now(),
    });
    expect(again).toEqual({ ok: false, error: "exists" });
    expect(await stub.organizerView(owner)).toMatchObject({ name: "Family drawing" });
  });

  it.each([
    ["an invalid draft", { draft: draft({ participants: [] }) }],
    ["a participant cap that is not an integer", { caps: { ...DEFAULT_CAPS, maxParticipants: NaN } }],
    ["a draft over the participant cap", { caps: { ...DEFAULT_CAPS, maxParticipants: 4 } }],
    ["a malformed organizer email", { organizer: "not-an-email" }],
    ["a time that is not an integer", { now: NaN }],
    ["a time of 0", { now: 0 }],
    ["a time an hour ahead", { now: Date.now() + 60 * 60 * 1000 }],
    ["a time past the last valid alarm date", { now: 8.64e15 }],
    ["a time six minutes ago", { now: Date.now() - 6 * 60 * 1000 }],
    // Review M8: the object enforces the form's participant name and label rules itself.
    ["an empty participant name", { draft: withFirst({ name: "" }) }],
    ["a participant name of spaces", { draft: withFirst({ name: "   " }) }],
    ["a participant name over 60 characters", { draft: withFirst({ name: "x".repeat(61) }) }],
    ["a participant label over 60 characters", { draft: withFirst({ label: "x".repeat(61) }) }],
    // Review M5: an exchange date on or after delete_at.
    [
      "an exchange date after the deletion date",
      { draft: draft({ exchangeDate: new Date(Date.now() + RETENTION_MS + 2 * 86_400_000).toISOString().slice(0, 10) }) },
    ],
  ])("refuses %s and stores nothing", async (_label, override) => {
    const { stub } = newStub();
    const result = await stub.create({
      draft: draft(),
      organizer: organizer().email,
      organizerName: "Organizer",
      caps: DEFAULT_CAPS,
      now: Date.now(),
      ...override,
    });
    expect(result).toEqual({ ok: false, error: "invalid" });
    expect(await drawingTables(stub)).toEqual([]);
    expect(await alarmOf(stub)).toBeNull();
  });
});

describe("drawNames", () => {
  it("draws once for a repeated key and writes one pending Santa send per participant", async () => {
    const owner = organizer();
    const { stub } = await created(owner);

    expect(await stub.drawNames(owner, "key-1")).toEqual({ kind: "drawn" });
    // The sends run in the alarm, so the draw must set it to fire now, not at delete_at.
    const alarm = await alarmOf(stub);
    expect(alarm).not.toBeNull();
    expect(alarm!).toBeLessThanOrEqual(Date.now());
    const first = await snapshot(stub);
    expect(await stub.drawNames(owner, "key-1")).toEqual({ kind: "drawn" });
    expect(await snapshot(stub)).toEqual(first);

    const giverToRecipient = new Map(
      first.assignment.map((r) => [r.giver as number, r.recipient as number]),
    );
    expect([...giverToRecipient.keys()].sort()).toEqual([1, 2, 3, 4, 5]);
    expect([...giverToRecipient.values()].sort()).toEqual([1, 2, 3, 4, 5]);
    for (const [giver, recipient] of giverToRecipient) expect(giver).not.toBe(recipient);
    // Ana (1) and Ben (2) are excluded from each other.
    expect(giverToRecipient.get(1)).not.toBe(2);
    expect(giverToRecipient.get(2)).not.toBe(1);
    // Toggle off: a single chain through everyone.
    let at = 1;
    const seen = new Set<number>();
    do {
      seen.add(at);
      at = giverToRecipient.get(at)!;
    } while (at !== 1);
    expect(seen.size).toBe(5);

    expect(first.meta).toHaveLength(1);
    expect(first.meta[0]).toMatchObject({ version: 1, drawn: 1, operation: null, op_key: "key-1" });
    expect(first.sends).toEqual(
      [1, 2, 3, 4, 5].map((participant, i) => ({
        id: i + 1,
        kind: "santa",
        participant,
        version: 1,
        state: "pending",
        code: null,
        attempts: 0,
        next_at: null,
        // The raw link token is held only while the record is pending or sending.
        token: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
        origin: "draw",
      })),
    );
    expect(new Set(first.sends.map((s) => s.token)).size).toBe(5);
  });

  it("refuses a second draw with a different key and leaves the assignment alone", async () => {
    const owner = organizer();
    const { stub } = await created(owner);
    expect(await stub.drawNames(owner, "key-1")).toEqual({ kind: "drawn" });
    const first = await snapshot(stub);
    expect(await stub.drawNames(owner, "key-2")).toEqual({ kind: "busy" });
    expect(await snapshot(stub)).toEqual(first);
  });

  it("produces exactly one draw from two concurrent requests", async () => {
    const owner = organizer();
    const { stub } = await created(owner);
    const results = await Promise.all([stub.drawNames(owner, "a"), stub.drawNames(owner, "b")]);
    expect(results.map((r) => r.kind).sort()).toEqual(["busy", "drawn"]);
    const after = await snapshot(stub);
    expect(after.assignment).toHaveLength(5);
    expect(after.sends).toHaveLength(5);
    expect(after.meta[0]).toMatchObject({ version: 1 });
  });

  it("reports impossible and writes nothing", async () => {
    const owner = organizer();
    const { stub } = await created(
      owner,
      draft({
        participants: [
          { name: "Ana", label: null, email: "ana@example.com" },
          { name: "Ben", label: null, email: "ben@example.com" },
          { name: "Cy", label: null, email: "cy@example.com" },
        ],
        exclusions: [[0, 1]],
      }),
    );
    const before = await snapshot(stub);
    const alarmBefore = await alarmOf(stub);

    expect(await stub.drawNames(owner, "key-1")).toEqual({ kind: "impossible" });
    expect(await stub.drawNames(owner, "key-1")).toEqual({ kind: "impossible" });

    expect(await snapshot(stub)).toEqual(before);
    expect(before.assignment).toEqual([]);
    expect(before.sends).toEqual([]);
    expect(await alarmOf(stub)).toBe(alarmBefore);
  });

  it("answers not_found to another organizer and draws nothing", async () => {
    const { stub } = await created(organizer());
    const before = await snapshot(stub);
    expect(await stub.drawNames(organizer(), "key-1")).toEqual({ kind: "not_found" });
    expect(await snapshot(stub)).toEqual(before);
  });

  it("lets the admin draw", async () => {
    const { stub } = await created(organizer());
    expect(await stub.drawNames(ADMIN, "key-1")).toEqual({ kind: "drawn" });
  });

  it("refuses an empty key", async () => {
    const owner = organizer();
    const { stub } = await created(owner);
    const before = await snapshot(stub);
    expect(await stub.drawNames(owner, "")).toEqual({ kind: "busy" });
    expect(await snapshot(stub)).toEqual(before);
  });

  it("shows the drawn view with no pairing anywhere", async () => {
    const owner = organizer();
    const { stub } = await created(owner);
    await stub.drawNames(owner, "key-1");
    const view = await stub.organizerView(owner);
    expect(view).toMatchObject({ kind: "view", drawn: true, organizerEmails: "none" });
    if (view.kind !== "view") throw new Error("expected a view");
    expect(view.participants.map((p) => p.delivery)).toEqual(Array(5).fill("sending"));
    expectNoPairing(view);
    expectNoPairing(await stub.organizerView(ADMIN));
  });

  it("schedules the alarm, whose runs send everything and set the next alarm back to delete_at", async () => {
    const owner = organizer();
    const now = Date.now();
    const { stub } = await created(owner, draft(), now);
    await stub.drawNames(owner, "key-1");
    // The draw sets the alarm to fire now. The first run sends the Santa emails and queues the
    // organizer confirmations, so its next alarm is due now too; the second run sends those.
    await runDurableObjectAlarm(stub);
    await runDurableObjectAlarm(stub);
    expect(await alarmOf(stub)).toBe(now + RETENTION_MS);
    expect((await snapshot(stub)).assignment).toHaveLength(5);
  });
});

describe("the delete_at boundary", () => {
  // Date.now() does not advance in the Workers runtime until I/O happens, so inside one
  // runInDurableObject callback the method sees exactly the time written as delete_at.
  it("treats a request at exactly delete_at as due", async () => {
    const owner = organizer();
    const { stub } = await created(owner);
    const result = await runInDurableObject(stub, (instance: Drawing, state) => {
      state.storage.sql.exec("UPDATE meta SET delete_at = ?", Date.now());
      return instance.organizerView(owner);
    });
    expect(result).toEqual({ kind: "not_found" });
    expect(await drawingTables(stub)).toEqual([]);
  });

  it("treats an alarm at exactly delete_at as due", async () => {
    const { stub } = await created(organizer());
    await runInDurableObject(stub, (instance: Drawing, state) => {
      state.storage.sql.exec("UPDATE meta SET delete_at = ?", Date.now());
      return instance.alarm();
    });
    expect(await drawingTables(stub)).toEqual([]);
  });

  // A one-minute margin: a 1 ms margin flaked when the clock advanced during the call.
  it("is not due shortly before delete_at", async () => {
    const owner = organizer();
    const { stub } = await created(owner);
    const result = await runInDurableObject(stub, (instance: Drawing, state) => {
      state.storage.sql.exec("UPDATE meta SET delete_at = ?", Date.now() + 60_000);
      return instance.organizerView(owner);
    });
    expect(result).toMatchObject({ kind: "view" });
  });
});

describe("expiry on access", () => {
  const calls: Array<[string, (stub: Stub, owner: Caller) => Promise<unknown>, unknown]> = [
    ["organizerView", (s, o) => s.organizerView(o), { kind: "not_found" }],
    ["drawNames", (s, o) => s.drawNames(o, "key-1"), { kind: "not_found" }],
    ["deleteNow", (s, o) => s.deleteNow(o), "not_found"],
  ];

  it.each(calls)("%s past delete_at deletes the drawing and answers not_found", async (_name, call, expected) => {
    const owner = organizer();
    const { id, stub } = await registered(owner);
    await expire(stub);

    expect(await call(stub, owner)).toEqual(expected);

    expect(await drawingTables(stub)).toEqual([]);
    expect(await alarmOf(stub)).toBeNull();
    expect(await registryHas(id)).toBe(false);
    expect(await indexHas(owner, id)).toBe(false);
  });

  it("create on an expired drawing deletes it and refuses", async () => {
    const owner = organizer();
    const { stub } = await created(owner);
    await expire(stub);
    const result = await stub.create({
      draft: draft(),
      organizer: owner.email,
      organizerName: "Organizer",
      caps: DEFAULT_CAPS,
      now: Date.now(),
    });
    expect(result).toEqual({ ok: false, error: "exists" });
    expect(await drawingTables(stub)).toEqual([]);
  });
});

describe("alarm deletion", () => {
  it("past delete_at, empties storage and removes the registry and index entries", async () => {
    const owner = organizer();
    const { id, stub } = await registered(owner);
    await stub.drawNames(owner, "key-1");
    await runDurableObjectAlarm(stub);
    await expire(stub);

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    expect(await drawingTables(stub)).toEqual([]);
    expect(await alarmOf(stub)).toBeNull();
    expect(await registryHas(id)).toBe(false);
    expect(await indexHas(owner, id)).toBe(false);
  });

  it("finishes a deletion whose first cleanup fails on the next alarm run", async () => {
    const owner = organizer();
    const { id, stub } = await registered(owner);
    await expire(stub);
    // A NULL organizer makes the registry's cleanup fail for real (no mocks).
    await runInDurableObject(registryStub(env), (_i, state) => {
      state.storage.sql.exec("UPDATE drawings SET organizer = NULL WHERE id = ?", id);
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    expect(await drawingTables(stub)).toEqual([]);
    expect(await registryHas(id)).toBe(true);
    expect(await indexHas(owner, id)).toBe(true);
    const retry = await alarmOf(stub);
    expect(retry).not.toBeNull();
    expect(retry!).toBeGreaterThan(Date.now());

    await runInDurableObject(registryStub(env), (_i, state) => {
      state.storage.sql.exec("UPDATE drawings SET organizer = ? WHERE id = ?", owner.email, id);
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    expect(await registryHas(id)).toBe(false);
    expect(await indexHas(owner, id)).toBe(false);
    expect(await drawingTables(stub)).toEqual([]);
    expect(await alarmOf(stub)).toBeNull();
  });

  it("removes the organizer's index entry even when the drawing has no registry row (review I1, probe A)", async () => {
    const owner = organizer();
    const { id, stub } = await indexedOnly(owner);
    expect(await registryHas(id)).toBe(false);
    await expire(stub);

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    expect(await drawingTables(stub)).toEqual([]);
    expect(await indexHas(owner, id)).toBe(false);
    expect(await alarmOf(stub)).toBeNull();
  });
});

describe("deleteNow", () => {
  it("by its organizer empties storage and removes the registry and index entries", async () => {
    const owner = organizer();
    const { id, stub } = await registered(owner);
    await stub.drawNames(owner, "key-1");

    expect(await stub.deleteNow(owner)).toBe("deleted");

    expect(await drawingTables(stub)).toEqual([]);
    expect(await alarmOf(stub)).toBeNull();
    expect(await registryHas(id)).toBe(false);
    expect(await indexHas(owner, id)).toBe(false);
    expect(await stub.organizerView(owner)).toEqual({ kind: "not_found" });
  });

  it("answers not_found to another organizer and keeps everything", async () => {
    const owner = organizer();
    const { id, stub } = await registered(owner);
    const before = await snapshot(stub);

    expect(await stub.deleteNow(organizer())).toBe("not_found");

    expect(await snapshot(stub)).toEqual(before);
    expect(await registryHas(id)).toBe(true);
    expect(await indexHas(owner, id)).toBe(true);
  });

  it("by the admin deletes any drawing", async () => {
    const owner = organizer();
    const { id, stub } = await registered(owner);
    expect(await stub.deleteNow(ADMIN)).toBe("deleted");
    expect(await drawingTables(stub)).toEqual([]);
    expect(await registryHas(id)).toBe(false);
  });

  it("still deletes when the registry cleanup fails, and leaves a retry alarm", async () => {
    const owner = organizer();
    const { id, stub } = await registered(owner);
    await runInDurableObject(registryStub(env), (_i, state) => {
      state.storage.sql.exec("UPDATE drawings SET organizer = NULL WHERE id = ?", id);
    });

    expect(await stub.deleteNow(owner)).toBe("deleted");

    expect(await drawingTables(stub)).toEqual([]);
    // markDueNow ran first, so the registry's own alarm will also retry this entry.
    const row = await runInDurableObject(registryStub(env), (_i, state) =>
      state.storage.sql.exec<{ delete_at: number }>("SELECT delete_at FROM drawings WHERE id = ?", id).one(),
    );
    expect(row.delete_at).toBeLessThanOrEqual(Date.now());
    expect(await alarmOf(stub)).not.toBeNull();

    await runInDurableObject(registryStub(env), (_i, state) => {
      state.storage.sql.exec("UPDATE drawings SET organizer = ? WHERE id = ?", owner.email, id);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await registryHas(id)).toBe(false);
    expect(await indexHas(owner, id)).toBe(false);
    expect(await alarmOf(stub)).toBeNull();
  });

  it("deletes a drawing that was never registered", async () => {
    const owner = organizer();
    const { stub } = await created(owner);
    expect(await stub.deleteNow(owner)).toBe("deleted");
    expect(await drawingTables(stub)).toEqual([]);
    expect(await alarmOf(stub)).toBeNull();
  });

  it("removes the organizer's index entry of a drawing that was never registered (review I1, probe A2)", async () => {
    const owner = organizer();
    const { id, stub } = await indexedOnly(owner);
    expect(await stub.deleteNow(owner)).toBe("deleted");
    expect(await drawingTables(stub)).toEqual([]);
    expect(await indexHas(owner, id)).toBe(false);
    expect(await registryHas(id)).toBe(false);
  });
});

describe("purge", () => {
  it("empties a created drawing and is safe on an empty one", async () => {
    const { stub } = await created(organizer());
    expect(await stub.purge()).toBe("empty");
    expect(await drawingTables(stub)).toEqual([]);
    expect(await alarmOf(stub)).toBeNull();
    expect(await stub.purge()).toBe("empty");
    expect(await drawingTables(stub)).toEqual([]);
  });
});

// SPDX-License-Identifier: AGPL-3.0-only
import { env } from "cloudflare:workers";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { DAY_MS, DEFAULT_CAPS } from "../../src/core/caps";
import { DEFAULT_TEMPLATES } from "../../src/core/templates";
import { drawingStub } from "../../src/objects/drawing";
import { organizerStub } from "../../src/objects/organizer";
import { registryStub } from "../../src/objects/registry";

// Each test gets its own Registry object so state never leaks between tests.
function freshRegistry() {
  return env.REGISTRY.get(env.REGISTRY.idFromName(`registry-${crypto.randomUUID()}`));
}

type Stub = ReturnType<typeof freshRegistry>;

function organizerEmail(): string {
  return `${crypto.randomUUID()}@example.com`;
}

function newDrawingId(): string {
  return env.DRAWING.newUniqueId().toString();
}

async function registryRows(stub: Stub) {
  return runInDurableObject(stub, (_i, state) =>
    state.storage.sql
      .exec<{ id: string; attempts: number; last_attempt_at: number | null; delete_at: number }>(
        "SELECT id, attempts, last_attempt_at, delete_at FROM drawings ORDER BY delete_at, id",
      )
      .toArray(),
  );
}

// A row whose organizer is NULL makes confirmDeleted throw a real TypeError (no mocks).
async function breakOrganizer(stub: Stub, id: string) {
  await runInDurableObject(stub, (_i, state) => {
    state.storage.sql.exec("UPDATE drawings SET organizer = NULL WHERE id = ?", id);
  });
}

function entry(id: string, organizer: string, deleteAt: number) {
  return { id, name: "Drawing", organizer, createdAt: deleteAt - 1000, deleteAt };
}

async function putInDrawing(id: string) {
  const stub = drawingStub(env, id)!;
  await runInDurableObject(stub, async (_i, state) => {
    state.storage.sql.exec("CREATE TABLE secret (v TEXT)");
    state.storage.sql.exec("INSERT INTO secret (v) VALUES ('x')");
    await state.storage.put("k", "v");
    await state.storage.setAlarm(Date.now() + 1000 * DAY_MS);
  });
}

async function drawingIsEmpty(id: string): Promise<boolean> {
  const stub = drawingStub(env, id)!;
  return runInDurableObject(stub, async (_i, state) => {
    const keys = await state.storage.list();
    const tables = state.storage.sql
      .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%'")
      .toArray();
    return keys.size === 0 && tables.length === 0 && (await state.storage.getAlarm()) === null;
  });
}

describe("registryStub", () => {
  it("addresses one fixed registry", async () => {
    const id = newDrawingId();
    await registryStub(env).registerDrawing(entry(id, organizerEmail(), Date.now() + DAY_MS));
    const rows = await runInDurableObject(registryStub(env), (_i, state) =>
      state.storage.sql.exec("SELECT id FROM drawings WHERE id = ?", id).toArray(),
    );
    expect(rows).toHaveLength(1);
    await registryStub(env).confirmDeleted(id);
  });
});

describe("templates and caps", () => {
  it("returns the defaults on a fresh registry", async () => {
    const stub = freshRegistry();
    expect(await stub.getTemplates()).toEqual(DEFAULT_TEMPLATES);
    expect(await stub.getCaps()).toEqual(DEFAULT_CAPS);
  });

  it("lays stored template overrides over the defaults", async () => {
    const stub = freshRegistry();
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec(
        "INSERT INTO templates (kind, subject, body) VALUES ('all_sent', 'Done', 'All done.')",
      );
    });
    expect(await stub.getTemplates()).toEqual({
      ...DEFAULT_TEMPLATES,
      all_sent: { subject: "Done", body: "All done." },
    });
  });

  it("ignores a stored template of an unknown kind", async () => {
    const stub = freshRegistry();
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec("INSERT INTO templates (kind, subject, body) VALUES ('bogus', 'a', 'b')");
    });
    expect(await stub.getTemplates()).toEqual(DEFAULT_TEMPLATES);
  });

  it("lays stored cap overrides over the defaults", async () => {
    const stub = freshRegistry();
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec("INSERT INTO caps (key, value) VALUES ('maxDrawingsPerDay', 3), ('maxActiveDrawings', 0)");
    });
    expect(await stub.getCaps()).toEqual({
      ...DEFAULT_CAPS,
      maxDrawingsPerDay: 3,
      maxActiveDrawings: 0,
    });
  });

  it("ignores a stored cap that is not a non-negative integer and uses the default", async () => {
    const stub = freshRegistry();
    await runInDurableObject(stub, (_i, state) => {
      const sql = state.storage.sql;
      sql.exec("INSERT INTO caps (key, value) VALUES ('maxParticipants', -1)");
      sql.exec("INSERT INTO caps (key, value) VALUES ('maxActiveDrawings', 'ten')");
      sql.exec("INSERT INTO caps (key, value) VALUES ('maxDrawingsPerDay', 2.5)");
      sql.exec("INSERT INTO caps (key, value) VALUES ('maxOrganizerEmailsPerDay', NULL)");
      sql.exec("INSERT INTO caps (key, value) VALUES ('notACap', 7)");
      sql.exec("INSERT INTO caps (key, value) VALUES ('selfResendPerDrawingFactor', 4)");
    });
    const caps = await stub.getCaps();
    expect(caps).toEqual({ ...DEFAULT_CAPS, selfResendPerDrawingFactor: 4 });
    for (const v of Object.values(caps)) expect(Number.isInteger(v)).toBe(true);
  });
});

describe("drawingStub", () => {
  it("returns a stub for a real drawing id", () => {
    expect(drawingStub(env, newDrawingId())).not.toBeNull();
  });

  it("returns null for an id that is not a valid object id", () => {
    expect(drawingStub(env, "not-a-valid-id")).toBeNull();
    expect(drawingStub(env, "")).toBeNull();
  });

  it("returns null for an id that belongs to another namespace", () => {
    const registryId = env.REGISTRY.idFromName("x").toString();
    expect(drawingStub(env, registryId)).toBeNull();
  });
});

describe("registerDrawing, markDueNow and confirmDeleted", () => {
  it("records an entry with zero attempts", async () => {
    const stub = freshRegistry();
    const id = newDrawingId();
    const deleteAt = Date.now() + 1000 * DAY_MS;
    await stub.registerDrawing({ id, name: "Party", organizer: organizerEmail(), createdAt: 5, deleteAt });
    expect(await registryRows(stub)).toEqual([
      { id, attempts: 0, last_attempt_at: null, delete_at: deleteAt },
    ]);
  });

  it("markDueNow sets delete_at to the given time", async () => {
    const stub = freshRegistry();
    const id = newDrawingId();
    await stub.registerDrawing(entry(id, organizerEmail(), Date.now() + 1000 * DAY_MS));
    await stub.markDueNow(id, 1234);
    expect((await registryRows(stub))[0]!.delete_at).toBe(1234);
  });

  it("confirmDeleted removes the registry entry and the organizer's index entry", async () => {
    const stub = freshRegistry();
    const email = organizerEmail();
    const id = newDrawingId();
    const deleteAt = Date.now() + 1000 * DAY_MS;
    expect(
      await organizerStub(env, email).reserveDrawing(
        { id, name: "Drawing", createdAt: deleteAt - 1000, deleteAt },
        DEFAULT_CAPS,
      ),
    ).toEqual({ ok: true });
    await stub.registerDrawing(entry(id, email, deleteAt));
    expect(await organizerStub(env, email).listDrawings()).toHaveLength(1);

    await stub.confirmDeleted(id);

    expect(await organizerStub(env, email).listDrawings()).toEqual([]);
    expect(await registryRows(stub)).toEqual([]);
  });

  it("confirmDeleted on an unknown id does nothing and reports ok", async () => {
    const stub = freshRegistry();
    expect(await stub.confirmDeleted(newDrawingId())).toEqual({ ok: true });
    expect(await registryRows(stub)).toEqual([]);
  });

  it("confirmDeleted reports ok once both entries are removed", async () => {
    const stub = freshRegistry();
    const id = newDrawingId();
    await stub.registerDrawing(entry(id, organizerEmail(), Date.now() + DAY_MS));
    expect(await stub.confirmDeleted(id)).toEqual({ ok: true });
    expect(await registryRows(stub)).toEqual([]);
  });

  it("confirmDeleted reports a failure instead of throwing and keeps the entry", async () => {
    const stub = freshRegistry();
    const id = newDrawingId();
    await stub.registerDrawing(entry(id, organizerEmail(), Date.now() + DAY_MS));
    await breakOrganizer(stub, id);
    expect(await stub.confirmDeleted(id)).toEqual({ ok: false, error: "failed" });
    expect(await registryRows(stub)).toHaveLength(1);
  });
});

describe("alarm", () => {
  it("is set when the registry is created", async () => {
    const stub = freshRegistry();
    await stub.getCaps();
    const alarm = await runInDurableObject(stub, (_i, state) => state.storage.getAlarm());
    expect(alarm).not.toBeNull();
    expect(Math.abs(alarm! - (Date.now() + DAY_MS))).toBeLessThan(60_000);
  });

  it("purges a due drawing, removes its entries and sets the alarm again", async () => {
    const stub = freshRegistry();
    const email = organizerEmail();
    const id = newDrawingId();
    const deleteAt = Date.now() - 1000;
    await putInDrawing(id);
    expect(await drawingIsEmpty(id)).toBe(false);
    await organizerStub(env, email).reserveDrawing(
      { id, name: "Drawing", createdAt: deleteAt - 1000, deleteAt: Date.now() + DAY_MS },
      DEFAULT_CAPS,
    );
    await stub.registerDrawing(entry(id, email, deleteAt));

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    expect(await registryRows(stub)).toEqual([]);
    expect(await drawingIsEmpty(id)).toBe(true);
    expect(await organizerStub(env, email).listDrawings()).toEqual([]);
    const alarm = await runInDurableObject(stub, (_i, state) => state.storage.getAlarm());
    expect(Math.abs(alarm! - (Date.now() + DAY_MS))).toBeLessThan(60_000);
  });

  it("removes the entries of a drawing that was reserved and registered but never created (review I1)", async () => {
    const stub = freshRegistry();
    const email = organizerEmail();
    const id = newDrawingId();
    const now = Date.now();
    await organizerStub(env, email).reserveDrawing(
      { id, name: "Drawing", createdAt: now, deleteAt: now + DAY_MS },
      DEFAULT_CAPS,
    );
    await stub.registerDrawing(entry(id, email, now + DAY_MS));
    await stub.markDueNow(id, now);

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    // The purge of the never-created drawing wrote nothing, and both entries are gone.
    expect(await drawingIsEmpty(id)).toBe(true);
    expect(await registryRows(stub)).toEqual([]);
    expect(await organizerStub(env, email).listDrawings()).toEqual([]);
  });

  it("removes an entry that was registered but never reserved or created (review I1, residual 1)", async () => {
    // A create that stopped after registration, or whose reservation was refused or threw.
    const stub = freshRegistry();
    const email = organizerEmail();
    const id = newDrawingId();
    const now = Date.now();
    await stub.registerDrawing(entry(id, email, now + 90 * DAY_MS));
    await stub.markDueNow(id, now);

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    // The purge wrote nothing, the forget of the absent index entry did nothing, and the row is gone.
    expect(await drawingIsEmpty(id)).toBe(true);
    expect(await registryRows(stub)).toEqual([]);
    expect(await organizerStub(env, email).listDrawings()).toEqual([]);
  });

  it("confirmDeleted with no entry still forgets the index entry of the organizer it is given (review I1)", async () => {
    const stub = freshRegistry();
    const email = organizerEmail();
    const id = newDrawingId();
    await organizerStub(env, email).reserveDrawing(
      { id, name: "Drawing", createdAt: Date.now(), deleteAt: Date.now() + DAY_MS },
      DEFAULT_CAPS,
    );
    expect(await stub.confirmDeleted(id, email)).toEqual({ ok: true });
    expect(await organizerStub(env, email).listDrawings()).toEqual([]);
  });

  it("leaves a drawing that is not yet due alone", async () => {
    const stub = freshRegistry();
    const id = newDrawingId();
    await putInDrawing(id);
    await stub.registerDrawing(entry(id, organizerEmail(), Date.now() + DAY_MS));

    await runDurableObjectAlarm(stub);

    expect(await registryRows(stub)).toHaveLength(1);
    expect(await drawingIsEmpty(id)).toBe(false);
  });

  it("counts an invalid id as a failed attempt, keeps the entry and sets the alarm again", async () => {
    const stub = freshRegistry();
    const before = Date.now();
    await stub.registerDrawing(entry("not-a-valid-id", organizerEmail(), before - 1000));

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const rows = await registryRows(stub);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.attempts).toBe(1);
    expect(rows[0]!.last_attempt_at).toBeGreaterThanOrEqual(before);
    const alarm = await runInDurableObject(stub, (_i, state) => state.storage.getAlarm());
    expect(alarm).not.toBeNull();
    expect(Math.abs(alarm! - (Date.now() + DAY_MS))).toBeLessThan(60_000);
  });

  it("increments attempts on each run", async () => {
    const stub = freshRegistry();
    await stub.registerDrawing(entry("not-a-valid-id", organizerEmail(), Date.now() - 1000));
    await runDurableObjectAlarm(stub);
    await runDurableObjectAlarm(stub);
    expect((await registryRows(stub))[0]!.attempts).toBe(2);
  });

  it("one failing entry never blocks the next", async () => {
    const stub = freshRegistry();
    const good = newDrawingId();
    const email = organizerEmail();
    await putInDrawing(good);
    // The failing entry is due earlier, so it is handled first.
    await stub.registerDrawing(entry("not-a-valid-id", email, Date.now() - 2000));
    await stub.registerDrawing(entry(good, email, Date.now() - 1000));

    await runDurableObjectAlarm(stub);

    const rows = await registryRows(stub);
    expect(rows.map((r) => r.id)).toEqual(["not-a-valid-id"]);
    expect(rows[0]!.attempts).toBe(1);
    expect(await drawingIsEmpty(good)).toBe(true);
    const alarm = await runInDurableObject(stub, (_i, state) => state.storage.getAlarm());
    expect(alarm).not.toBeNull();
  });
});

describe("listOverdue", () => {
  it("returns only entries more than 24 hours past due", async () => {
    const stub = freshRegistry();
    const email = organizerEmail();
    const now = 10 * DAY_MS;
    const overdue = newDrawingId();
    const exactlyDay = newDrawingId();
    const recent = newDrawingId();
    const future = newDrawingId();
    await stub.registerDrawing({ id: overdue, name: "Overdue", organizer: email, createdAt: 1, deleteAt: now - DAY_MS - 1 });
    await stub.registerDrawing(entry(exactlyDay, email, now - DAY_MS));
    await stub.registerDrawing(entry(recent, email, now - 1000));
    await stub.registerDrawing(entry(future, email, now + 1000));

    expect(await stub.listOverdue(now)).toEqual([
      { id: overdue, name: "Overdue", organizer: email, deleteAt: now - DAY_MS - 1 },
    ]);
  });

  it("is empty on a fresh registry", async () => {
    expect(await freshRegistry().listOverdue(Date.now())).toEqual([]);
  });
});

describe("alarm error handling", () => {
  it("catches a throwing entry, keeps it with its attempt recorded, and still processes the others", async () => {
    const stub = freshRegistry();
    const email = organizerEmail();
    const bad = newDrawingId();
    const good = newDrawingId();
    await putInDrawing(bad);
    await putInDrawing(good);
    await stub.registerDrawing(entry(bad, email, Date.now() - 2000));
    await stub.registerDrawing(entry(good, email, Date.now() - 1000));
    await breakOrganizer(stub, bad);

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const rows = await registryRows(stub);
    expect(rows.map((r) => r.id)).toEqual([bad]);
    expect(rows[0]!.attempts).toBe(1);
    expect(rows[0]!.last_attempt_at).not.toBeNull();
    expect(await drawingIsEmpty(good)).toBe(true);
    const alarm = await runInDurableObject(stub, (_i, state) => state.storage.getAlarm());
    expect(Math.abs(alarm! - (Date.now() + DAY_MS))).toBeLessThan(60_000);
  });

  it("keeps the registry entry on the work list when the organizer cleanup fails", async () => {
    const stub = freshRegistry();
    const id = newDrawingId();
    await stub.registerDrawing(entry(id, organizerEmail(), Date.now() - 1000));
    await breakOrganizer(stub, id);

    await runDurableObjectAlarm(stub);

    const rows = await registryRows(stub);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.attempts).toBe(1);
  });
});

describe("constructor alarm", () => {
  it("leaves an alarm that is already set unchanged when the object is created again", async () => {
    const stub = freshRegistry();
    await stub.getCaps();
    const known = Date.now() + 3 * 60 * 60 * 1000;
    await runInDurableObject(stub, (_i, state) => state.storage.setAlarm(known));

    // evictDurableObject tears down the instance; the next call runs the constructor again.
    await evictDurableObject(stub);
    await stub.getCaps();

    expect(await runInDurableObject(stub, (_i, state) => state.storage.getAlarm())).toBe(known);
  });
});

describe("markDueNow never extends delete_at", () => {
  it("keeps an already overdue entry overdue", async () => {
    const stub = freshRegistry();
    const email = organizerEmail();
    const id = newDrawingId();
    const now = 100 * DAY_MS;
    const deleteAt = now - 5 * DAY_MS;
    await stub.registerDrawing({ id, name: "Stuck", organizer: email, createdAt: 1, deleteAt });

    await stub.markDueNow(id, now);

    expect(await stub.listOverdue(now)).toEqual([{ id, name: "Stuck", organizer: email, deleteAt }]);
  });

  it("does not move a due time later even when given a later now", async () => {
    const stub = freshRegistry();
    const id = newDrawingId();
    await stub.registerDrawing(entry(id, organizerEmail(), 5000));
    await stub.markDueNow(id, 9_000_000);
    expect((await registryRows(stub))[0]!.delete_at).toBe(5000);
  });
});

describe("refuses non-integer timestamps", () => {
  const base = () => ({ id: newDrawingId(), name: "D", organizer: organizerEmail(), createdAt: 1000, deleteAt: 5000 });

  it.each([
    ["NaN createdAt", { createdAt: NaN }],
    ["NaN deleteAt", { deleteAt: NaN }],
    ["Infinity deleteAt", { deleteAt: Infinity }],
    ["fractional deleteAt", { deleteAt: 5000.5 }],
    ["deleteAt before createdAt", { deleteAt: 999 }],
    ["empty id", { id: "" }],
    ["empty organizer", { organizer: "   " }],
  ])("registerDrawing refuses %s without storing anything", async (_label, override) => {
    const stub = freshRegistry();
    expect(await stub.registerDrawing({ ...base(), ...override })).toEqual({ ok: false, error: "invalid" });
    expect(await registryRows(stub)).toEqual([]);
  });

  it("registerDrawing accepts a valid entry and reports ok", async () => {
    const stub = freshRegistry();
    expect(await stub.registerDrawing(base())).toEqual({ ok: true });
    expect(await registryRows(stub)).toHaveLength(1);
  });

  it("registerDrawing stores the organizer lowercase and trimmed", async () => {
    const stub = freshRegistry();
    const e = base();
    await stub.registerDrawing({ ...e, organizer: `  ${e.organizer.toUpperCase()} ` });
    const rows = await runInDurableObject(stub, (_i, state) =>
      state.storage.sql.exec<{ organizer: string }>("SELECT organizer FROM drawings").toArray(),
    );
    expect(rows[0]!.organizer).toBe(e.organizer);
  });

  it("markDueNow refuses a NaN time and leaves the entry unchanged", async () => {
    const stub = freshRegistry();
    const e = base();
    await stub.registerDrawing(e);
    expect(await stub.markDueNow(e.id, NaN)).toEqual({ ok: false, error: "invalid" });
    expect((await registryRows(stub))[0]!.delete_at).toBe(5000);
  });

  it("markDueNow reports ok for a valid time", async () => {
    const stub = freshRegistry();
    const e = base();
    await stub.registerDrawing(e);
    expect(await stub.markDueNow(e.id, 10)).toEqual({ ok: true });
    expect((await registryRows(stub))[0]!.delete_at).toBe(10);
  });
});

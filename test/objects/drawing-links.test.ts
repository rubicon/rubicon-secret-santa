// SPDX-License-Identifier: AGPL-3.0-only
import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Caller } from "../../src/core/authz";
import { DAY_MS, DEFAULT_CAPS, type Caps } from "../../src/core/caps";
import { hashToken } from "../../src/core/token";
import type { DrawingDraft } from "../../src/core/validate";
import { drawingStub, type Drawing } from "../../src/objects/drawing";
import { organizerStub } from "../../src/objects/organizer";

// Distinctive names, so a substring check cannot match ordinary template words by accident.
const PEOPLE = [
  { name: "Alderney Quist", label: null, email: "alderney@example.com" },
  { name: "Bramwell Ostrander", label: "cousin", email: "bramwell@example.com" },
  { name: "Calloway Pirtle", label: null, email: "calloway@example.com" },
  { name: "Delphine Marchetti", label: null, email: "delphine@example.com" },
  { name: "Evander Thistlewood", label: null, email: "evander@example.com" },
];

const NOT_FOUND = { kind: "not_found" };

/** Caps whose drawing-wide self-resend ceiling (10 x 5 = 50) stays out of the way. */
const WIDE_CAPS: Caps = { ...DEFAULT_CAPS, selfResendPerDrawingFactor: 10 };

function organizer(): Caller {
  return { email: `${crypto.randomUUID()}@example.com`, isAdmin: false };
}

function draft(): DrawingDraft {
  return {
    name: "Winter exchange",
    mode: "private",
    allowMutual: false,
    exchangeDate: "2026-12-24",
    budget: "$30",
    participants: PEOPLE.map((p) => ({ ...p })),
    exclusions: [],
  };
}

type Stub = NonNullable<ReturnType<typeof drawingStub>>;

interface SendRow {
  id: number;
  kind: string;
  participant: number | null;
  version: number;
  state: string;
  code: string | null;
  attempts: number;
  next_at: number | null;
  token: string | null;
  origin: string | null;
}

interface LinkRow {
  id: number;
  participant: number;
  hash: string;
  state: string;
  send_id: number;
}

async function drawn(caps: Caps = DEFAULT_CAPS, owner: Caller = organizer()) {
  const stub = drawingStub(env, env.DRAWING.newUniqueId().toString())!;
  expect(
    await stub.create({ draft: draft(), organizer: owner.email, organizerName: "Pat Organizer", caps, now: Date.now() }),
  ).toEqual({ ok: true });
  expect(await stub.drawNames(owner, "key-1")).toEqual({ kind: "drawn" });
  return { stub, owner };
}

/** Drawn, with every first-draw email and both confirmations sent. */
async function settled(caps: Caps = DEFAULT_CAPS, owner: Caller = organizer()) {
  const d = await drawn(caps, owner);
  await runUntilQuiet(d.stub);
  return d;
}

async function sends(stub: Stub): Promise<SendRow[]> {
  return runInDurableObject(stub, (_i, state) =>
    state.storage.sql.exec<SendRow & Record<string, SqlStorageValue>>("SELECT * FROM sends ORDER BY id").toArray(),
  );
}

async function santaRows(stub: Stub, participant: number): Promise<SendRow[]> {
  return (await sends(stub)).filter((r) => r.kind === "santa" && r.participant === participant);
}

async function links(stub: Stub): Promise<LinkRow[]> {
  return runInDurableObject(stub, (_i, state) =>
    state.storage.sql.exec<LinkRow & Record<string, SqlStorageValue>>("SELECT * FROM links ORDER BY id").toArray(),
  );
}

async function linksOf(stub: Stub, participant: number): Promise<LinkRow[]> {
  return (await links(stub)).filter((l) => l.participant === participant);
}

async function liveHash(stub: Stub, participant: number): Promise<string> {
  const live = (await linksOf(stub, participant)).filter((l) => l.state === "live");
  expect(live).toHaveLength(1);
  return live[0]!.hash;
}

async function pendingHash(stub: Stub, participant: number): Promise<string> {
  const pending = (await linksOf(stub, participant)).filter((l) => l.state === "pending");
  expect(pending).toHaveLength(1);
  return pending[0]!.hash;
}

/** The participant's latest Santa row. */
async function latest(stub: Stub, participant: number): Promise<SendRow> {
  const rows = await santaRows(stub, participant);
  expect(rows.length).toBeGreaterThan(0);
  return rows[rows.length - 1]!;
}

async function alarmOf(stub: Stub): Promise<number | null> {
  return runInDurableObject(stub, (_i, state) => state.storage.getAlarm());
}

async function setSending(stub: Stub, sendId: number) {
  await runInDurableObject(stub, (_i, state) => {
    state.storage.sql.exec("UPDATE sends SET state = 'sending' WHERE id = ?", sendId);
  });
}

/** Claim a record and record an outcome for it, as the alarm would after a send. */
async function finish(stub: Stub, sendId: number, outcome: Parameters<Drawing["recordOutcome"]>[1]) {
  await setSending(stub, sendId);
  await runInDurableObject(stub, (instance: Drawing) => {
    instance.recordOutcome(sendId, outcome, Date.now());
  });
}

async function runUntilQuiet(stub: Stub): Promise<number> {
  for (let runs = 1; runs <= 10; runs++) {
    await runDurableObjectAlarm(stub);
    if (!(await sends(stub)).some((r) => r.state === "pending")) return runs;
  }
  throw new Error("pending sends remained after 10 alarm runs");
}

async function view(stub: Stub, owner: Caller) {
  const v = await stub.organizerView(owner);
  if (v.kind !== "view") throw new Error("expected a view");
  return v;
}

async function emailUsage(email: string): Promise<number> {
  return runInDurableObject(organizerStub(env, email), (_i, state) =>
    state.storage.sql
      .exec<{ n: number }>("SELECT COALESCE(SUM(count), 0) AS n FROM usage WHERE kind = 'email'")
      .one().n,
  );
}

async function assignment(stub: Stub): Promise<Map<number, number>> {
  return runInDurableObject(stub, (_i, state) =>
    new Map(
      state.storage.sql
        .exec<{ giver: number; recipient: number }>("SELECT giver, recipient FROM assignment")
        .toArray()
        .map((r) => [r.giver, r.recipient]),
    ),
  );
}

async function expire(stub: Stub) {
  await runInDurableObject(stub, (_i, state) => {
    state.storage.sql.exec("UPDATE meta SET delete_at = ?", Date.now() - 1000);
  });
}

async function tableCount(stub: Stub): Promise<number> {
  return runInDurableObject(stub, (_i, state) =>
    state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'").one().n,
  );
}

function displayName(p: (typeof PEOPLE)[number]): string {
  return p.label === null ? p.name : `${p.name} (${p.label})`;
}

/** At most one live and one pending link, and at most one non-terminal Santa row, per participant. */
async function expectInvariants(stub: Stub) {
  const allLinks = await links(stub);
  const allSends = await sends(stub);
  for (let p = 1; p <= PEOPLE.length; p++) {
    const own = allLinks.filter((l) => l.participant === p);
    expect(own.length).toBeLessThanOrEqual(2);
    expect(own.filter((l) => l.state === "live").length).toBeLessThanOrEqual(1);
    expect(own.filter((l) => l.state === "pending").length).toBeLessThanOrEqual(1);
    const open = allSends.filter(
      (r) => r.kind === "santa" && r.participant === p && (r.state === "pending" || r.state === "sending"),
    );
    expect(open.length).toBeLessThanOrEqual(1);
  }
}

describe("lookupMatch", () => {
  it("returns only the drawing details and that participant's recipient, with exactly five keys", async () => {
    const { stub } = await settled();
    const recipients = await assignment(stub);

    for (let p = 1; p <= PEOPLE.length; p++) {
      const result = await stub.lookupMatch(await liveHash(stub, p));
      const recipient = PEOPLE[recipients.get(p)! - 1]!;
      expect(result).toEqual({
        kind: "match",
        drawingName: "Winter exchange",
        exchangeDate: "2026-12-24",
        budget: "$30",
        recipientName: displayName(recipient),
      });
      expect(Object.keys(result).sort()).toEqual(["budget", "drawingName", "exchangeDate", "kind", "recipientName"]);
    }
  });

  it("works for a first-draw link before its email is sent (valid at once)", async () => {
    const { stub } = await drawn();
    expect(await stub.lookupMatch(await liveHash(stub, 1))).toMatchObject({ kind: "match" });
  });

  it("answers the identical not_found for an unknown hash, a removed link, malformed input, and after delete_at", async () => {
    const { stub } = await settled(WIDE_CAPS);
    const old = await liveHash(stub, 1);
    expect(await stub.selfResend(old, Date.now())).toEqual({ kind: "queued" });
    await runDurableObjectAlarm(stub);

    expect(await stub.lookupMatch("0".repeat(64))).toEqual(NOT_FOUND);
    expect(await stub.lookupMatch(old)).toEqual(NOT_FOUND);
    expect(await stub.lookupMatch("not a hash")).toEqual(NOT_FOUND);
    expect(await stub.lookupMatch(undefined as unknown as string)).toEqual(NOT_FOUND);
    expect(await stub.selfResend("0".repeat(64), Date.now())).toEqual(NOT_FOUND);
    expect(await stub.selfResend(old, Date.now())).toEqual(NOT_FOUND);

    const current = await liveHash(stub, 1);
    expect(await stub.lookupMatch(current)).toMatchObject({ kind: "match" });
    await expire(stub);
    expect(await stub.lookupMatch(current)).toEqual(NOT_FOUND);
    expect(await tableCount(stub)).toBe(0);
  });

  it("answers not_found for every hash on a drawing that was never created", async () => {
    const stub = drawingStub(env, env.DRAWING.newUniqueId().toString())!;
    expect(await stub.lookupMatch("0".repeat(64))).toEqual(NOT_FOUND);
    expect(await stub.selfResend("0".repeat(64), Date.now())).toEqual(NOT_FOUND);
    expect(await tableCount(stub)).toBe(0);
  });

  it("selfResend after delete_at deletes the drawing and answers not_found", async () => {
    const { stub } = await settled();
    const hash = await liveHash(stub, 1);
    await expire(stub);
    expect(await stub.selfResend(hash, Date.now())).toEqual(NOT_FOUND);
    expect(await tableCount(stub)).toBe(0);
  });
});

describe("self-resend and the link rules", () => {
  it("issues a pending link valid at once; once its email is sent the new link works and the old one does not", async () => {
    const { stub } = await settled();
    const old = await liveHash(stub, 1);

    expect(await stub.selfResend(old, Date.now())).toEqual({ kind: "queued" });

    const fresh = await pendingHash(stub, 1);
    expect(await stub.lookupMatch(fresh)).toMatchObject({ kind: "match" });
    expect(await stub.lookupMatch(old)).toMatchObject({ kind: "match" });
    const row = await latest(stub, 1);
    expect(row).toMatchObject({ state: "pending" });
    expect(await hashToken(row.token!)).toBe(fresh);
    // The alarm is moved up to send it now, not left at delete_at.
    expect((await alarmOf(stub))!).toBeLessThanOrEqual(Date.now());

    await runDurableObjectAlarm(stub);

    expect(await latest(stub, 1)).toMatchObject({ state: "sent", token: null });
    expect(await stub.lookupMatch(fresh)).toMatchObject({ kind: "match" });
    expect(await stub.lookupMatch(old)).toEqual(NOT_FOUND);
    expect(await linksOf(stub, 1)).toEqual([expect.objectContaining({ hash: fresh, state: "live" })]);
  });

  it("on a failed resend keeps the old link and drops the new one", async () => {
    const { stub } = await settled();
    const old = await liveHash(stub, 1);
    expect(await stub.selfResend(old, Date.now())).toEqual({ kind: "queued" });
    const fresh = await pendingHash(stub, 1);

    await finish(stub, (await latest(stub, 1)).id, { state: "failed", code: "E_X" });

    expect(await stub.lookupMatch(old)).toMatchObject({ kind: "match" });
    expect(await stub.lookupMatch(fresh)).toEqual(NOT_FOUND);
  });

  it("on an unknown resend keeps both links; a self-resend from the uncertain link makes it the live one (Ruling R)", async () => {
    const { stub } = await settled();
    const old = await liveHash(stub, 1);
    expect(await stub.selfResend(old, Date.now())).toEqual({ kind: "queued" });
    const uncertain = await pendingHash(stub, 1);

    await finish(stub, (await latest(stub, 1)).id, { state: "unknown" });

    expect(await stub.lookupMatch(old)).toMatchObject({ kind: "match" });
    expect(await stub.lookupMatch(uncertain)).toMatchObject({ kind: "match" });

    // Presenting the uncertain link proves its email arrived: it becomes live, the older live link
    // is voided, and the page's "keeps working" is true.
    expect(await stub.selfResend(uncertain, Date.now())).toEqual({ kind: "queued" });
    const fresh = await pendingHash(stub, 1);
    expect(await stub.lookupMatch(uncertain)).toMatchObject({ kind: "match" });
    expect(await stub.lookupMatch(old)).toEqual(NOT_FOUND);
    expect(await liveHash(stub, 1)).toBe(uncertain);
    await expectInvariants(stub);

    await runDurableObjectAlarm(stub);

    expect(await linksOf(stub, 1)).toEqual([expect.objectContaining({ hash: fresh, state: "live" })]);
    expect(await stub.lookupMatch(fresh)).toMatchObject({ kind: "match" });
    expect(await stub.lookupMatch(uncertain)).toEqual(NOT_FOUND);
  });

  it("a self-resend from the uncertain link keeps that link working when the new email fails (Ruling R)", async () => {
    const { stub } = await settled();
    const old = await liveHash(stub, 1);
    expect(await stub.selfResend(old, Date.now())).toEqual({ kind: "queued" });
    const uncertain = await pendingHash(stub, 1);
    await finish(stub, (await latest(stub, 1)).id, { state: "unknown" });

    expect(await stub.selfResend(uncertain, Date.now())).toEqual({ kind: "queued" });
    expect(await stub.lookupMatch(uncertain)).toMatchObject({ kind: "match" });
    const fresh = await pendingHash(stub, 1);

    await finish(stub, (await latest(stub, 1)).id, { state: "failed", code: "E_X" });

    expect(await stub.lookupMatch(uncertain)).toMatchObject({ kind: "match" });
    expect(await stub.lookupMatch(fresh)).toEqual(NOT_FOUND);
    expect(await linksOf(stub, 1)).toEqual([expect.objectContaining({ hash: uncertain, state: "live" })]);
    await expectInvariants(stub);
  });

  it("a self-resend from the older live link after an unknown resend replaces the uncertain link (Ruling R)", async () => {
    const { stub } = await settled();
    const old = await liveHash(stub, 1);
    expect(await stub.selfResend(old, Date.now())).toEqual({ kind: "queued" });
    const uncertain = await pendingHash(stub, 1);
    await finish(stub, (await latest(stub, 1)).id, { state: "unknown" });

    expect(await stub.selfResend(old, Date.now())).toEqual({ kind: "queued" });

    expect(await stub.lookupMatch(uncertain)).toEqual(NOT_FOUND);
    expect(await stub.lookupMatch(old)).toMatchObject({ kind: "match" });
    expect(await liveHash(stub, 1)).toBe(old);
    expect(await pendingHash(stub, 1)).not.toBe(uncertain);
    await expectInvariants(stub);
  });

  it("an organizer resend after an unknown resend replaces the uncertain link and keeps the live one (Ruling R)", async () => {
    const { stub, owner } = await settled();
    const old = await liveHash(stub, 1);
    expect(await stub.selfResend(old, Date.now())).toEqual({ kind: "queued" });
    const uncertain = await pendingHash(stub, 1);
    await finish(stub, (await latest(stub, 1)).id, { state: "unknown" });

    expect(await stub.organizerResend(owner, { participant: 1 })).toEqual({ kind: "queued", count: 1 });

    const fresh = await pendingHash(stub, 1);
    expect(fresh).not.toBe(uncertain);
    expect(await stub.lookupMatch(uncertain)).toEqual(NOT_FOUND);
    expect(await stub.lookupMatch(old)).toMatchObject({ kind: "match" });
    expect(await liveHash(stub, 1)).toBe(old);
    await expectInvariants(stub);
  });

  it("keeps an uncertain link when the participant has no other link, until a newer email is sent", async () => {
    const { stub, owner } = await drawn();
    // The first-draw email fails, so participant 1 has no link at all.
    await finish(stub, (await latest(stub, 1)).id, { state: "failed", code: "E_X" });
    expect(await linksOf(stub, 1)).toEqual([]);
    expect(await stub.organizerResend(owner, { participant: 1 })).toEqual({ kind: "queued", count: 1 });
    const uncertain = await pendingHash(stub, 1);
    await finish(stub, (await latest(stub, 1)).id, { state: "unknown" });

    expect(await stub.organizerResend(owner, { participant: 1 })).toEqual({ kind: "queued", count: 1 });

    // The uncertain email may have arrived, and it carries the only other link, so it stays.
    expect(await stub.lookupMatch(uncertain)).toMatchObject({ kind: "match" });
    const fresh = await pendingHash(stub, 1);
    expect(await linksOf(stub, 1)).toHaveLength(2);

    // A failed newer email leaves the uncertain link working.
    await finish(stub, (await latest(stub, 1)).id, { state: "failed", code: "E_X" });
    expect(await stub.lookupMatch(uncertain)).toMatchObject({ kind: "match" });
    expect(await stub.lookupMatch(fresh)).toEqual(NOT_FOUND);
    await expectInvariants(stub);
  });

  it("never holds more than two links per participant across 10 alternating resends and outcomes", async () => {
    const { stub } = await settled(WIDE_CAPS);
    const outcomes = ["alarm", "unknown", "alarm", "failed", "unknown", "unknown", "alarm", "failed", "alarm", "alarm"];

    for (const step of outcomes) {
      const working = (await linksOf(stub, 1))[0]!.hash;
      expect(await stub.selfResend(working, Date.now())).toEqual({ kind: "queued" });
      await expectInvariants(stub);
      if (step === "alarm") await runDurableObjectAlarm(stub);
      else if (step === "unknown") await finish(stub, (await latest(stub, 1)).id, { state: "unknown" });
      else await finish(stub, (await latest(stub, 1)).id, { state: "failed", code: "E_X" });
      await expectInvariants(stub);
      const own = await linksOf(stub, 1);
      expect(own.length).toBeGreaterThanOrEqual(1);
      for (const l of own) expect(await stub.lookupMatch(l.hash)).toMatchObject({ kind: "match" });
    }
    // The last step sent, so exactly one link remains.
    expect(await linksOf(stub, 1)).toHaveLength(1);
  });

  it("does not create a second open row while the first-draw email waits out a retry backoff", async () => {
    const { stub, owner } = await drawn();
    const first = await latest(stub, 1);
    await setSending(stub, first.id);
    await runInDurableObject(stub, (instance: Drawing) => {
      instance.recordOutcome(first.id, { state: "retry", code: "E_RATE_LIMIT_EXCEEDED" }, Date.now());
    });
    const waiting = await latest(stub, 1);
    expect(waiting).toMatchObject({ state: "pending", attempts: 1 });
    const hash = await liveHash(stub, 1);

    expect(await stub.selfResend(hash, Date.now())).toEqual({ kind: "queued" });
    expect(await stub.organizerResend(owner, { participant: 1 })).toEqual({ kind: "queued", count: 1 });

    // Nothing new: the waiting row keeps its token, its backoff and its live link.
    expect(await santaRows(stub, 1)).toEqual([waiting]);
    expect(await linksOf(stub, 1)).toEqual([expect.objectContaining({ hash, state: "live", send_id: waiting.id })]);
    await expectInvariants(stub);

    // Whichever email arrives, its link works: the only email left to send carries this token.
    expect(await hashToken(waiting.token!)).toBe(hash);
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec("UPDATE sends SET next_at = 0 WHERE id = ?", waiting.id);
    });
    await runDurableObjectAlarm(stub);
    expect(await latest(stub, 1)).toMatchObject({ id: waiting.id, state: "sent" });
    expect(await stub.lookupMatch(hash)).toMatchObject({ kind: "match" });
  });

  it("replaces a pending resend's link and token in place, keeping one open row", async () => {
    const { stub } = await settled(WIDE_CAPS);
    const old = await liveHash(stub, 1);
    expect(await stub.selfResend(old, Date.now())).toEqual({ kind: "queued" });
    const firstPending = await pendingHash(stub, 1);
    const before = await latest(stub, 1);

    expect(await stub.selfResend(old, Date.now())).toEqual({ kind: "queued" });

    const after = await latest(stub, 1);
    expect(after.id).toBe(before.id);
    expect(after.token).not.toBe(before.token);
    expect((await santaRows(stub, 1)).filter((r) => r.state === "pending")).toHaveLength(1);
    const replaced = await pendingHash(stub, 1);
    expect(replaced).not.toBe(firstPending);
    expect(await hashToken(after.token!)).toBe(replaced);
    expect(await stub.lookupMatch(firstPending)).toEqual(NOT_FOUND);
    expect(await stub.lookupMatch(replaced)).toMatchObject({ kind: "match" });
    expect(await stub.lookupMatch(old)).toMatchObject({ kind: "match" });
    await expectInvariants(stub);
  });

  it("creates nothing while the resend is being sent", async () => {
    const { stub, owner } = await settled();
    const old = await liveHash(stub, 1);
    expect(await stub.selfResend(old, Date.now())).toEqual({ kind: "queued" });
    await setSending(stub, (await latest(stub, 1)).id);
    const sendsBefore = await sends(stub);
    const linksBefore = await links(stub);

    expect(await stub.selfResend(old, Date.now())).toEqual({ kind: "queued" });
    expect(await sends(stub)).toEqual(sendsBefore);
    expect(await stub.organizerResend(owner, { participant: 1 })).toEqual({ kind: "queued", count: 1 });

    // The email in flight becomes the organizer's (Ruling K); nothing is created.
    const inFlight = sendsBefore[sendsBefore.length - 1]!;
    expect(await sends(stub)).toEqual([...sendsBefore.slice(0, -1), { ...inFlight, origin: "organizer" }]);
    expect(await links(stub)).toEqual(linksBefore);
  });
});

describe("self-resend caps", () => {
  it("refuses the 21st within 24 hours, and lets the first age out exactly 24 hours later", async () => {
    const { stub } = await settled(WIDE_CAPS);
    const hash = await liveHash(stub, 1);
    const t0 = Date.now();
    for (let i = 0; i < 20; i++) expect(await stub.selfResend(hash, t0)).toEqual({ kind: "queued" });

    const tokenBefore = (await latest(stub, 1)).token;
    expect(await stub.selfResend(hash, t0 + DAY_MS - 1)).toEqual({ kind: "limited" });
    // A refused request changes nothing.
    expect((await latest(stub, 1)).token).toBe(tokenBefore);

    expect(await stub.selfResend(hash, t0 + DAY_MS)).toEqual({ kind: "queued" });
    // The aged-out rows were pruned in the same transaction.
    const logged = await runInDurableObject(stub, (_i, state) =>
      state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM resend_log").one().n,
    );
    expect(logged).toBe(1);
  });

  it("caps the whole drawing at twice its participant count", async () => {
    const { stub } = await settled();
    const hashes: string[] = [];
    for (let p = 1; p <= PEOPLE.length; p++) hashes.push(await liveHash(stub, p));
    const now = Date.now();

    for (const hash of hashes) {
      expect(await stub.selfResend(hash, now)).toEqual({ kind: "queued" });
      expect(await stub.selfResend(hash, now)).toEqual({ kind: "queued" });
    }
    // 2 x 5 = 10 used; the 11th, from anyone, is refused.
    for (const hash of hashes) expect(await stub.selfResend(hash, now)).toEqual({ kind: "limited" });
  });

  it("lets exactly one of two concurrent self-resends at count 19 through", async () => {
    const { stub } = await settled(WIDE_CAPS);
    const hash = await liveHash(stub, 1);
    const now = Date.now();
    for (let i = 0; i < 19; i++) expect(await stub.selfResend(hash, now)).toEqual({ kind: "queued" });

    const results = await Promise.all([stub.selfResend(hash, now), stub.selfResend(hash, now)]);

    expect(results.map((r) => r.kind).sort()).toEqual(["limited", "queued"]);
  });

  it("counts self-resends against neither the organizer email cap nor anything organizer resends use", async () => {
    const owner = organizer();
    const { stub } = await settled(DEFAULT_CAPS, owner);
    const usage = await emailUsage(owner.email);

    expect(await stub.selfResend(await liveHash(stub, 1), Date.now())).toEqual({ kind: "queued" });
    await runUntilQuiet(stub);
    expect(await latest(stub, 1)).toMatchObject({ state: "sent" });
    expect(await emailUsage(owner.email)).toBe(usage);

    expect(await stub.organizerResend(owner, { participant: 2 })).toEqual({ kind: "queued", count: 1 });
    expect(await latest(stub, 2)).toMatchObject({ state: "pending", next_at: null });
    await runUntilQuiet(stub);
    expect(await latest(stub, 2)).toMatchObject({ state: "sent" });
    expect(await emailUsage(owner.email)).toBe(usage + 1);
    const logged = await runInDurableObject(stub, (_i, state) =>
      state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM resend_log").one().n,
    );
    expect(logged).toBe(1);
  });

  it("fails an organizer resend refused by the organizer email cap, and keeps the old link", async () => {
    const owner = organizer();
    const { stub } = await settled(DEFAULT_CAPS, owner);
    const old = await liveHash(stub, 1);
    const used = await emailUsage(owner.email);
    expect(await organizerStub(env, owner.email).reserveEmails(300 - used, Date.now(), 300)).toBe(true);

    expect(await stub.organizerResend(owner, { participant: 1 })).toEqual({ kind: "queued", count: 1 });
    await runUntilQuiet(stub);

    expect(await latest(stub, 1)).toMatchObject({ state: "failed", code: "E_ORGANIZER_DAILY_CAP" });
    expect(await linksOf(stub, 1)).toEqual([expect.objectContaining({ hash: old, state: "live" })]);
  });
});

describe("organizerResend", () => {
  it("answers not_found to another organizer, and for a bad or unknown target", async () => {
    const { stub, owner } = await settled();
    const before = await sends(stub);

    expect(await stub.organizerResend(organizer(), { participant: 1 })).toEqual(NOT_FOUND);
    expect(await stub.organizerResend(organizer(), "failed_or_uncertain")).toEqual(NOT_FOUND);
    expect(await stub.organizerResend(owner, { participant: 99 })).toEqual(NOT_FOUND);
    expect(await stub.organizerResend(owner, { participant: 1.5 })).toEqual(NOT_FOUND);
    expect(await stub.organizerResend(owner, "everyone" as "failed_or_uncertain")).toEqual(NOT_FOUND);
    expect(await sends(stub)).toEqual(before);
  });

  it("lets the admin resend", async () => {
    const { stub } = await settled();
    const admin: Caller = { email: "admin@example.com", isAdmin: true };
    expect(await stub.organizerResend(admin, { participant: 1 })).toEqual({ kind: "queued", count: 1 });
  });

  it("answers not_found before the draw and after delete_at", async () => {
    const owner = organizer();
    const stub = drawingStub(env, env.DRAWING.newUniqueId().toString())!;
    expect(
      await stub.create({ draft: draft(), organizer: owner.email, organizerName: "Pat", caps: DEFAULT_CAPS, now: Date.now() }),
    ).toEqual({ ok: true });
    expect(await stub.organizerResend(owner, { participant: 1 })).toEqual(NOT_FOUND);
    expect(await stub.organizerResend(owner, "failed_or_uncertain")).toEqual(NOT_FOUND);

    const d = await settled();
    await expire(d.stub);
    expect(await d.stub.organizerResend(d.owner, { participant: 1 })).toEqual(NOT_FOUND);
    expect(await tableCount(d.stub)).toBe(0);
  });

  it("queues only participants whose latest Santa send is failed or unknown, and reports their count", async () => {
    const owner = organizer();
    const { stub } = await drawn(DEFAULT_CAPS, owner);
    await finish(stub, (await latest(stub, 1)).id, { state: "failed", code: "E_RECIPIENT_SUPPRESSED" });
    await finish(stub, (await latest(stub, 2)).id, { state: "unknown" });
    await runUntilQuiet(stub);
    const before = await sends(stub);
    const usage = await emailUsage(owner.email);

    expect(await stub.organizerResend(owner, "failed_or_uncertain")).toEqual({ kind: "queued", count: 2 });

    const added = (await sends(stub)).slice(before.length);
    expect(added.map((r) => [r.kind, r.participant, r.state, r.next_at])).toEqual([
      ["santa", 1, "pending", null],
      ["santa", 2, "pending", null],
    ]);
    expect((await alarmOf(stub))!).toBeLessThanOrEqual(Date.now());

    await runUntilQuiet(stub);

    expect((await latest(stub, 1)).state).toBe("sent");
    expect((await latest(stub, 2)).state).toBe("sent");
    expect(await emailUsage(owner.email)).toBe(usage + 2 + 1); // two resends, then all_sent
    expect(await stub.organizerResend(owner, "failed_or_uncertain")).toEqual({ kind: "queued", count: 0 });
  });

  it("counts each participant once for all_sent and the sent count", async () => {
    const owner = organizer();
    const { stub } = await drawn(DEFAULT_CAPS, owner);
    await finish(stub, (await latest(stub, 1)).id, { state: "failed", code: "E_X" });
    await runUntilQuiet(stub);
    expect((await sends(stub)).some((r) => r.kind === "all_sent")).toBe(false);

    // Participant 3 now has two sent rows; participant 1's failed row is followed by a sent one.
    expect(await stub.selfResend(await liveHash(stub, 3), Date.now())).toEqual({ kind: "queued" });
    expect(await stub.organizerResend(owner, "failed_or_uncertain")).toEqual({ kind: "queued", count: 1 });
    await runUntilQuiet(stub);

    expect((await sends(stub)).filter((r) => r.kind === "all_sent").map((r) => r.state)).toEqual(["sent"]);
    const drawPrivate = (await sends(stub)).find((r) => r.kind === "draw_private")!;
    const msg = await runInDurableObject(stub, (instance: Drawing) => instance.buildMessage(drawPrivate.id));
    expect(msg.text).toContain("5 of 5");
  });

  it("shows an organizer resend on that person's row and leaves everyone else's status unchanged", async () => {
    const owner = organizer();
    const { stub } = await drawn(DEFAULT_CAPS, owner);
    await finish(stub, (await latest(stub, 2)).id, { state: "failed", code: "E_X" });
    await finish(stub, (await latest(stub, 4)).id, { state: "unknown" });
    await runUntilQuiet(stub);
    const before = (await view(stub, owner)).participants;
    expect(before.map((p) => p.delivery)).toEqual(["sent", "failed", "sent", "uncertain", "sent"]);
    const version = await runInDurableObject(stub, (_i, state) =>
      state.storage.sql.exec<{ version: number }>("SELECT version FROM meta").one().version,
    );

    expect(await stub.organizerResend(owner, { participant: 2 })).toEqual({ kind: "queued", count: 1 });
    const queued = (await view(stub, owner)).participants;
    expect(queued[1]).toMatchObject({ delivery: "sending", failure: null });
    expect(queued.filter((p) => p.id !== 2)).toEqual(before.filter((p) => p.id !== 2));

    await runUntilQuiet(stub);
    const after = (await view(stub, owner)).participants;
    expect(after[1]).toMatchObject({ delivery: "sent" });
    expect(after.filter((p) => p.id !== 2)).toEqual(before.filter((p) => p.id !== 2));
    // A resend is not a redraw.
    expect(
      await runInDurableObject(stub, (_i, state) =>
        state.storage.sql.exec<{ version: number }>("SELECT version FROM meta").one().version,
      ),
    ).toBe(version);
  });
});

describe("resends and the operation flag", () => {
  it("refuses both resends, and creates nothing, while another operation is in progress", async () => {
    const { stub, owner } = await settled();
    const hash = await liveHash(stub, 1);
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec("UPDATE meta SET operation = 'edit'");
    });
    const sendsBefore = await sends(stub);
    const linksBefore = await links(stub);

    expect(await stub.selfResend(hash, Date.now())).toEqual({ kind: "limited" });
    expect(await stub.organizerResend(owner, { participant: 1 })).toEqual({ kind: "limited" });
    expect(await stub.organizerResend(owner, "failed_or_uncertain")).toEqual({ kind: "limited" });

    expect(await sends(stub)).toEqual(sendsBefore);
    expect(await links(stub)).toEqual(linksBefore);
    const logged = await runInDurableObject(stub, (_i, state) =>
      state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM resend_log").one().n,
    );
    expect(logged).toBe(0);
  });

  it("queues a resend while the send batch holds the flag, and the next alarm sends it", async () => {
    const { stub } = await settled();
    const hash = await liveHash(stub, 1);
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec("UPDATE meta SET operation = 'send'");
    });

    expect(await stub.selfResend(hash, Date.now())).toEqual({ kind: "queued" });

    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec("UPDATE meta SET operation = NULL");
    });
    await runDurableObjectAlarm(stub);
    expect(await latest(stub, 1)).toMatchObject({ state: "sent" });
    expect(await stub.lookupMatch(hash)).toEqual(NOT_FOUND);
  });
});

describe("organizer-facing delivery ignores self-resends", () => {
  async function selectedCount(stub: Stub, owner: Caller): Promise<number> {
    const result = await stub.organizerResend(owner, "failed_or_uncertain");
    if (result.kind !== "queued") throw new Error("expected queued");
    return result.count;
  }

  it("records who triggered each Santa row", async () => {
    const owner = organizer();
    const { stub } = await settled(DEFAULT_CAPS, owner);
    expect(await stub.selfResend(await liveHash(stub, 1), Date.now())).toEqual({ kind: "queued" });
    expect(await stub.organizerResend(owner, { participant: 2 })).toEqual({ kind: "queued", count: 1 });
    const origins = await runInDurableObject(stub, (_i, state) =>
      state.storage.sql
        .exec<{ kind: string; participant: number | null; origin: string | null }>(
          "SELECT kind, participant, origin FROM sends ORDER BY id",
        )
        .toArray()
        .map((r) => [r.kind, r.participant, r.origin]),
    );
    expect(origins).toEqual([
      ...PEOPLE.map((_p, i) => ["santa", i + 1, "draw"]),
      ["draw_private", null, null],
      ["all_sent", null, null],
      ["santa", 1, "self"],
      ["santa", 2, "organizer"],
    ]);
  });

  it("P1: a delivered participant's self-resend, sent or failed, changes neither the view nor failed_or_uncertain", async () => {
    const owner = organizer();
    const { stub } = await settled(WIDE_CAPS, owner);
    const before = await view(stub, owner);
    const hash = await liveHash(stub, 1);

    expect(await stub.selfResend(hash, Date.now())).toEqual({ kind: "queued" });
    expect(await view(stub, owner)).toEqual(before);
    await finish(stub, (await latest(stub, 1)).id, { state: "failed", code: "E_X" });
    expect(await view(stub, owner)).toEqual(before);
    expect(await selectedCount(stub, owner)).toBe(0);

    expect(await stub.selfResend(hash, Date.now())).toEqual({ kind: "queued" });
    await finish(stub, (await latest(stub, 1)).id, { state: "unknown" });
    expect(await view(stub, owner)).toEqual(before);
    expect(await selectedCount(stub, owner)).toBe(0);

    expect(await stub.selfResend(hash, Date.now())).toEqual({ kind: "queued" });
    await runUntilQuiet(stub);
    expect(await latest(stub, 1)).toMatchObject({ state: "sent" });
    expect(await view(stub, owner)).toEqual(before);
    expect(await selectedCount(stub, owner)).toBe(0);
  });

  it("P2: queues all_sent once every draw row is sent, even if a later self-resend failed", async () => {
    const { stub } = await drawn();
    const second = await latest(stub, 2);
    await setSending(stub, second.id);
    await runInDurableObject(stub, (instance: Drawing) => {
      instance.recordOutcome(second.id, { state: "retry", code: "E_RATE_LIMIT_EXCEEDED" }, Date.now());
    });
    await runDurableObjectAlarm(stub); // everyone else; draw_private is queued

    expect(await stub.selfResend(await liveHash(stub, 1), Date.now())).toEqual({ kind: "queued" });
    await finish(stub, (await latest(stub, 1)).id, { state: "failed", code: "E_X" });
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec("UPDATE sends SET next_at = 0 WHERE id = ?", second.id);
    });
    await runUntilQuiet(stub);

    expect((await sends(stub)).filter((r) => r.kind === "all_sent").map((r) => r.state)).toEqual(["sent"]);
  });

  it("P3: the draw confirmation counts each participant's own delivery, not a self-resend", async () => {
    const { stub } = await drawn();
    await runDurableObjectAlarm(stub); // every Santa email; draw_private is queued
    const drawPrivate = (await sends(stub)).find((r) => r.kind === "draw_private")!;
    const text = async () =>
      (await runInDurableObject(stub, (instance: Drawing) => instance.buildMessage(drawPrivate.id))).text;

    expect(await stub.selfResend(await liveHash(stub, 1), Date.now())).toEqual({ kind: "queued" });
    expect(await text()).toContain("5 of 5");
    await finish(stub, (await latest(stub, 1)).id, { state: "failed", code: "E_X" });
    expect(await text()).toContain("5 of 5");
  });

  it("keeps an uncertain first email uncertain after a self-resend is sent", async () => {
    const owner = organizer();
    const { stub } = await drawn(DEFAULT_CAPS, owner);
    await finish(stub, (await latest(stub, 1)).id, { state: "unknown" });
    await runUntilQuiet(stub);

    expect(await stub.selfResend(await liveHash(stub, 1), Date.now())).toEqual({ kind: "queued" });
    await runUntilQuiet(stub);

    expect(await latest(stub, 1)).toMatchObject({ state: "sent" });
    expect((await view(stub, owner)).participants[0]).toMatchObject({ delivery: "uncertain" });
    expect((await sends(stub)).some((r) => r.kind === "all_sent")).toBe(false);
    expect(await selectedCount(stub, owner)).toBe(1);
  });

  it("shows sent for a participant whose draw email failed and whose organizer resend was sent", async () => {
    const owner = organizer();
    const { stub } = await drawn(DEFAULT_CAPS, owner);
    await finish(stub, (await latest(stub, 1)).id, { state: "failed", code: "E_X" });
    await runUntilQuiet(stub);
    expect((await view(stub, owner)).participants[0]).toMatchObject({ delivery: "failed", failure: "E_X" });
    const drawPrivate = (await sends(stub)).find((r) => r.kind === "draw_private")!;
    const text = async () =>
      (await runInDurableObject(stub, (instance: Drawing) => instance.buildMessage(drawPrivate.id))).text;
    expect(await text()).toContain("4 of 5");

    expect(await stub.organizerResend(owner, { participant: 1 })).toEqual({ kind: "queued", count: 1 });
    await runUntilQuiet(stub);

    expect((await view(stub, owner)).participants[0]).toMatchObject({ delivery: "sent", failure: null });
    expect(await text()).toContain("5 of 5");
    // A later failed self-resend does not undo it.
    expect(await stub.selfResend(await liveHash(stub, 1), Date.now())).toEqual({ kind: "queued" });
    await finish(stub, (await latest(stub, 1)).id, { state: "failed", code: "E_X" });
    expect((await view(stub, owner)).participants[0]).toMatchObject({ delivery: "sent", failure: null });
  });

  it("turns a pending self-resend into the organizer's resend when the organizer coalesces onto it", async () => {
    const owner = organizer();
    const { stub } = await settled(DEFAULT_CAPS, owner);
    const usage = await emailUsage(owner.email);
    expect(await stub.selfResend(await liveHash(stub, 1), Date.now())).toEqual({ kind: "queued" });
    const selfRow = await latest(stub, 1);

    expect(await stub.organizerResend(owner, { participant: 1 })).toEqual({ kind: "queued", count: 1 });

    const row = await runInDurableObject(stub, (_i, state) =>
      state.storage.sql
        .exec<{ id: number; origin: string; next_at: number | null }>(
          "SELECT id, origin, next_at FROM sends WHERE id = ?",
          selfRow.id,
        )
        .one(),
    );
    // A takeover rewrites only origin: the email is already counted against the self caps.
    expect(row).toEqual({ id: selfRow.id, origin: "organizer", next_at: selfRow.next_at });
    // Participant 1's draw email was sent, so their row stays sent (Ruling K: any sent row).
    expect((await view(stub, owner)).participants[0]).toMatchObject({ delivery: "sent" });
    await runUntilQuiet(stub);
    expect(await latest(stub, 1)).toMatchObject({ id: selfRow.id, state: "sent" });
    expect(await emailUsage(owner.email)).toBe(usage);
  });

  it("never fails a queued self-resend when an organizer at the cap resends the same participant", async () => {
    const owner = organizer();
    const { stub } = await settled(DEFAULT_CAPS, owner);
    const used = await emailUsage(owner.email);
    expect(await organizerStub(env, owner.email).reserveEmails(300 - used, Date.now(), 300)).toBe(true);
    expect(await stub.selfResend(await liveHash(stub, 1), Date.now())).toEqual({ kind: "queued" });
    const selfRow = await latest(stub, 1);

    expect(await stub.organizerResend(owner, { participant: 1 })).toEqual({ kind: "queued", count: 1 });
    await runUntilQuiet(stub);

    expect(await santaRows(stub, 1)).toHaveLength(2);
    expect(await latest(stub, 1)).toMatchObject({ id: selfRow.id, state: "sent", code: null, origin: "organizer" });
    expect(await emailUsage(owner.email)).toBe(300);
  });

  it("keeps an uncertain participant's row unchanged through their own self-resends, at every step", async () => {
    const owner = organizer();
    const { stub } = await drawn(DEFAULT_CAPS, owner);
    await finish(stub, (await latest(stub, 1)).id, { state: "unknown" });
    await runUntilQuiet(stub);
    const before = await view(stub, owner);
    expect(before.participants[0]).toMatchObject({ delivery: "uncertain", failure: null });
    const hash = await liveHash(stub, 1);

    // No organizerResend between the steps: it would take the self row over.
    expect(await stub.selfResend(hash, Date.now())).toEqual({ kind: "queued" });
    expect(await latest(stub, 1)).toMatchObject({ origin: "self", state: "pending" });
    expect(await view(stub, owner)).toEqual(before);

    const first = await latest(stub, 1);
    await setSending(stub, first.id);
    expect(await view(stub, owner)).toEqual(before);

    await runInDurableObject(stub, (instance: Drawing) => {
      instance.recordOutcome(first.id, { state: "failed", code: "E_X" }, Date.now());
    });
    expect(await latest(stub, 1)).toMatchObject({ state: "failed" });
    expect(await view(stub, owner)).toEqual(before);

    expect(await stub.selfResend(hash, Date.now())).toEqual({ kind: "queued" });
    await finish(stub, (await latest(stub, 1)).id, { state: "unknown" });
    expect(await latest(stub, 1)).toMatchObject({ origin: "self", state: "unknown" });
    expect(await view(stub, owner)).toEqual(before);

    expect(await selectedCount(stub, owner)).toBe(1);
  });
});

describe("self-resend caps fail closed", () => {
  const broken: Array<[string, Partial<Caps>]> = [
    ["a missing per-participant cap", { maxSelfResendPerParticipantPerDay: undefined }],
    ["a NaN per-participant cap", { maxSelfResendPerParticipantPerDay: Number.NaN }],
    ["a fractional per-participant cap", { maxSelfResendPerParticipantPerDay: 1.5 }],
    ["a missing per-drawing factor", { selfResendPerDrawingFactor: undefined }],
    ["a NaN per-drawing factor", { selfResendPerDrawingFactor: Number.NaN }],
    ["a negative per-drawing factor", { selfResendPerDrawingFactor: -1 }],
  ];

  for (const [label, override] of broken) {
    it(`refuses with ${label}, and writes nothing`, async () => {
      const { stub } = await settled({ ...DEFAULT_CAPS, ...override } as Caps);
      const sendsBefore = await sends(stub);
      const linksBefore = await links(stub);

      expect(await stub.selfResend(await liveHash(stub, 1), Date.now())).toEqual({ kind: "limited" });

      expect(await sends(stub)).toEqual(sendsBefore);
      expect(await links(stub)).toEqual(linksBefore);
      const logged = await runInDurableObject(stub, (_i, state) =>
        state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM resend_log").one().n,
      );
      expect(logged).toBe(0);
    });
  }
});

describe("the origin column", () => {
  it("rejects a Santa row without an origin, and an organizer-addressed row with one", async () => {
    const { stub } = await drawn();
    const errors = await runInDurableObject(stub, (_i, state) => {
      const sql = state.storage.sql;
      const attempt = (statement: string): string | null => {
        try {
          sql.exec(statement);
          return null;
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      };
      return [
        attempt("INSERT INTO sends (kind, participant, version, state) VALUES ('santa', 1, 1, 'pending')"),
        attempt("INSERT INTO sends (kind, participant, version, state, origin) VALUES ('draw_private', NULL, 1, 'pending', 'draw')"),
        attempt("INSERT INTO sends (kind, participant, version, state, origin) VALUES ('all_sent', NULL, 1, 'pending', 'organizer')"),
        attempt("UPDATE sends SET origin = NULL WHERE kind = 'santa'"),
      ];
    });
    for (const message of errors) expect(message).toMatch(/CHECK constraint failed/);
    // Nothing was written by the refused statements.
    expect((await sends(stub)).map((r) => [r.kind, r.origin])).toEqual(PEOPLE.map(() => ["santa", "draw"]));
  });
});

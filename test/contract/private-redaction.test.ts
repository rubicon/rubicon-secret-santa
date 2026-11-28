// SPDX-License-Identifier: AGPL-3.0-only
import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { DEFAULT_CAPS } from "../../src/core/caps";
import { draw } from "../../src/core/draw";
import { randomInt } from "../../src/core/random";
import type { OutboundEmail } from "../../src/email/mailer";
import { RETENTION_MS, drawingStub, type Drawing } from "../../src/objects/drawing";
import { organizerStub } from "../../src/objects/organizer";
import { collectOrganizerSurface, organizerRequest } from "../helpers/organizer-surface";
import { seededRng } from "../helpers/seeded-rng";

/**
 * The Private-mode redaction contract (spec section 9, "Private mode: indirect leaks the app must
 * prevent"; Ruling K). Every organizer-facing artifact of a drawing is collected and compared
 * before and after changes the organizer must not be able to see: a different assignment, and a
 * participant's own self-resend. A difference is a leak, and is fixed in src/, never here.
 */

const ADMIN = "admin@example.com";
const ID_PATH = /^\/organizer\/drawings\/([0-9a-f]{64})$/;
const DISPLAY_NAME = "Marguerite Hollowell";
const TIMEOUT_MS = 60_000;

type Stub = NonNullable<ReturnType<typeof drawingStub>>;

interface Person {
  name: string;
  label: string | null;
  email: string;
}

/** The real configuration, with `email` added to the organizer list. */
function envFor(email: string): Env {
  return { ...env, ORGANIZERS: `${email},${ADMIN}`, ADMINS: ADMIN } as Env;
}

function displayName(p: Person): string {
  return p.label === null ? p.name : `${p.name} (${p.label})`;
}

/**
 * Normalization, used only to compare two twin drawings (same organizer, identical inputs). Two
 * collections of one drawing are compared raw. Only what differs between twins by nature changes:
 *  1. each twin's drawing id (exactly, 64 hex characters) -> <DRAWING-ID>
 *  2. the epoch-ms `"deleteAt":<digits>` in the view JSON  -> "deleteAt":"<TIMESTAMP>"
 *     (`expectPlainDeleteAt` checks separately that it is a bare integer, so it carries nothing else)
 * Dates, form tokens, draw keys, names, labels, email addresses, counts and statuses are never
 * normalized: the twins share an organizer (so the same form token) and a creation day.
 */
function normalizeTwins(surface: string[], drawingIds: string[]): string[] {
  return surface.map((s) =>
    drawingIds.reduce((t, id) => t.replaceAll(id, "<DRAWING-ID>"), s).replace(/"deleteAt":\d+/g, '"deleteAt":"<TIMESTAMP>"'),
  );
}

/** The view JSON's deleteAt is the stored delete_at itself: a bare integer and nothing else. */
async function expectPlainDeleteAt(surface: string[], stub: Stub, email: string): Promise<void> {
  const view = await stub.organizerView({ email, isAdmin: false });
  if (view.kind !== "view") throw new Error("expected a view");
  const json = surface.filter((s) => s.startsWith('{"kind":"view"'));
  expect(json).toHaveLength(1);
  const deleteAts = [...json[0]!.matchAll(/"deleteAt":([^,}]*)/g)].map((m) => m[1]);
  expect(deleteAts).toEqual([String(view.deleteAt)]);
  expect(Number.isInteger(view.deleteAt)).toBe(true);
}

/** No pairing text and no match link anywhere in the surface. */
function expectNoPairingText(surface: string[]): void {
  for (const s of surface) {
    expect(s).not.toMatch(/buying for/i);
    expect(s).not.toContain("/m#");
  }
}

// ---------------------------------------------------------------------------------------------
// Valid assignments, decided independently of src/core/draw.ts

function allowedPair(giver: number, recipient: number, excluded: ReadonlyArray<readonly [number, number]>): boolean {
  if (giver === recipient) return false;
  return !excluded.some(([a, b]) => (a === giver && b === recipient) || (a === recipient && b === giver));
}

/** Spec section 7: a permutation with no self-draw and no excluded pair; toggle off, one cycle. */
function isValidAssignment(
  recipientOf: readonly number[],
  n: number,
  excluded: ReadonlyArray<readonly [number, number]>,
  allowMutual: boolean,
): boolean {
  if (recipientOf.length !== n || new Set(recipientOf).size !== n) return false;
  if (!recipientOf.every((r, g) => Number.isInteger(r) && r >= 0 && r < n && allowedPair(g, r, excluded))) return false;
  if (allowMutual) return true;
  let at = 0;
  for (let step = 1; step < n; step++) {
    at = recipientOf[at]!;
    if (at === 0) return false;
  }
  return recipientOf[at] === 0;
}

/** How many valid assignments exist, counting no further than `limit` (exhaustive search). */
function countValid(n: number, excluded: ReadonlyArray<readonly [number, number]>, allowMutual: boolean, limit: number): number {
  let found = 0;
  if (allowMutual) {
    const used = new Array<boolean>(n).fill(false);
    const place = (giver: number): void => {
      if (found >= limit) return;
      if (giver === n) {
        found += 1;
        return;
      }
      for (let r = 0; r < n; r++) {
        if (used[r] || !allowedPair(giver, r, excluded)) continue;
        used[r] = true;
        place(giver + 1);
        used[r] = false;
      }
    };
    place(0);
    return found;
  }
  const seen = new Array<boolean>(n).fill(false);
  seen[0] = true;
  const extend = (at: number, length: number): void => {
    if (found >= limit) return;
    if (length === n) {
      if (allowedPair(at, 0, excluded)) found += 1;
      return;
    }
    for (let next = 1; next < n; next++) {
      if (seen[next] || !allowedPair(at, next, excluded)) continue;
      seen[next] = true;
      extend(next, length + 1);
      seen[next] = false;
    }
  };
  extend(0, 1);
  return found;
}

// ---------------------------------------------------------------------------------------------
// The 20 generated drawings (fixed seeds)

const FIRST = [
  "Alderney", "Bramwell", "Calloway", "Delphine", "Evander", "Florimel",
  "Gwendolyn", "Hollister", "Isadora", "Jessamy", "Kestrel", "Leopoldine",
];
const LAST = [
  "Quist", "Ostrander", "Pirtle", "Marchetti", "Thistlewood", "Abernathy",
  "Brightwater", "Cobblestone", "Dunmore", "Ellsworth", "Fairweather", "Grimsby",
];

interface Spec {
  seed: number;
  organizer: string;
  organizerTakesPart: boolean;
  allowMutual: boolean;
  people: Person[];
  exclusions: Array<[number, number]>;
  /** Valid assignments, counted up to MIN_VALID: 1 would mean the stored one is the only one. */
  validCount: number;
}

const SEEDS = Array.from({ length: 20 }, (_, i) => i + 1);

/**
 * Every generated drawing keeps at least this many valid assignments (exclusions are dropped
 * until it does). A real draw cannot be seeded, so a twin is redrawn up to TWIN_ATTEMPTS times
 * until its assignment differs; with at least 4 valid assignments, all TWIN_ATTEMPTS twins equal to
 * the first has probability at most (1/4)^9, under 4e-6 per drawing.
 */
const MIN_VALID = 4;

/** One drawing plus 9 twins is the organizer's 10 creations per day. */
const TWIN_ATTEMPTS = 9;

function generate(seed: number): Spec {
  const rng = seededRng(seed);
  // Sizes 4 to 12 in turn, each at least twice except 4 and 5.
  const n = 4 + ((seed - 1) % 9);
  const allowMutual = randomInt(rng, 2) === 1;
  const organizerTakesPart = seed % 2 === 0;
  const organizer = `contract-organizer-${seed}@example.com`;
  const people: Person[] = Array.from({ length: n }, (_, k) => ({
    name: `${FIRST[k]!} ${LAST[(k + seed) % LAST.length]!}`,
    label: k === 1 && seed % 3 === 0 ? "Larkspur Lane" : null,
    email: k === 0 && organizerTakesPart ? organizer : `${FIRST[k]!.toLowerCase()}.${seed}@example.com`,
  }));
  const exclusions: Array<[number, number]> = [];
  const wanted = 1 + randomInt(rng, Math.floor(n / 3));
  for (let tries = 0; exclusions.length < wanted && tries < 50; tries++) {
    const a = randomInt(rng, n);
    const b = (a + 1 + randomInt(rng, n - 1)) % n;
    if (exclusions.some(([x, y]) => (x === a && y === b) || (x === b && y === a))) continue;
    exclusions.push([a, b]);
  }
  // Drop exclusions (last first) until enough valid assignments exist.
  while (countValid(n, exclusions, allowMutual, MIN_VALID) < MIN_VALID) exclusions.pop();
  return {
    seed,
    organizer,
    organizerTakesPart,
    allowMutual,
    people,
    exclusions,
    validCount: countValid(n, exclusions, allowMutual, MIN_VALID),
  };
}

const SPECS = SEEDS.map(generate);

// ---------------------------------------------------------------------------------------------
// Driving the app

async function named(email: string): Promise<void> {
  const res = await organizerRequest(envFor(email), email, "/organizer/profile", { displayName: DISPLAY_NAME });
  expect(res.status).toBe(303);
}

function drawingFields(o: {
  name: string;
  people: Person[];
  exclusions: Array<[number, number]>;
  allowMutual: boolean;
}): Array<[string, string]> {
  const fields: Array<[string, string]> = [
    ["name", o.name],
    ["exchangeDate", "2026-12-24"],
    ["budget", "$30"],
    ["rows", String(o.people.length)],
    ["xrows", String(Math.max(o.exclusions.length, 1))],
  ];
  if (o.allowMutual) fields.push(["allowMutual", "on"]);
  o.people.forEach((p, i) => {
    fields.push([`p-${i}-name`, p.name], [`p-${i}-label`, p.label ?? ""], [`p-${i}-email`, p.email]);
  });
  o.exclusions.forEach(([a, b], k) => {
    fields.push([`x-${k}-a`, o.people[a]!.email], [`x-${k}-b`, o.people[b]!.email]);
  });
  return fields;
}

/** Create through the form; returns the new drawing's id. */
async function created(email: string, o: Parameters<typeof drawingFields>[0]): Promise<string> {
  const res = await organizerRequest(envFor(email), email, "/organizer/drawings", drawingFields(o));
  expect(res.status).toBe(303);
  const m = ID_PATH.exec(res.headers.get("Location") ?? "");
  expect(m).not.toBeNull();
  return m![1]!;
}

async function page(email: string, id: string): Promise<string> {
  const res = await organizerRequest(envFor(email), email, `/organizer/drawings/${id}`);
  expect(res.status).toBe(200);
  return res.text();
}

/**
 * Draw through the drawing page's own form. The success response is exactly a 303 to the drawing
 * page with an empty body; it is returned as surface strings, in the collector's format.
 */
async function drawnByForm(email: string, id: string): Promise<string[]> {
  const m = /<input type="hidden" name="key" value="([^"]*)"/.exec(await page(email, id));
  expect(m).not.toBeNull();
  const res = await organizerRequest(envFor(email), email, `/organizer/drawings/${id}/draw`, { key: m![1]! });
  const location = res.headers.get("Location");
  const body = await res.text();
  expect(res.status).toBe(303);
  expect(location).toBe(`/organizer/drawings/${id}`);
  expect(body).toBe("");
  return [`draw (success): ${res.status} ${location}`, body];
}

async function deletedByForm(email: string, id: string): Promise<void> {
  const res = await organizerRequest(envFor(email), email, `/organizer/drawings/${id}/delete`, { confirm: "yes" });
  expect(res.status).toBe(303);
  expect(res.headers.get("Location")).toBe("/organizer");
  expect(await res.text()).toBe("");
}

/** No current-version record is pending or sending, and no operation holds the flag. */
async function isSettled(stub: Stub): Promise<boolean> {
  return runInDurableObject(stub, (_i, state) => {
    const sql = state.storage.sql;
    const meta = sql.exec<{ version: number; operation: string | null }>("SELECT version, operation FROM meta").one();
    const open = sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM sends WHERE version = ? AND state IN ('pending', 'sending')",
        meta.version,
      )
      .one().n;
    return open === 0 && meta.operation === null;
  });
}

/**
 * Run the send alarm until nothing is left to send. The alarm may also fire on its own during a
 * test, so this waits for one in progress rather than counting runs.
 */
async function settle(stub: Stub): Promise<void> {
  for (let i = 0; i < 100 && !(await isSettled(stub)); i++) {
    await runDurableObjectAlarm(stub);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(await isSettled(stub)).toBe(true);
}

/**
 * Hold the send-batch flag, exactly as the alarm holds it while it awaits a send: resends may still
 * queue, but no alarm sends anything until it is released. This keeps a record in the state a test
 * put it in. Call only on a settled drawing, so no real batch is running.
 */
async function holdSendBatch(stub: Stub): Promise<void> {
  await runInDurableObject(stub, (_i, state) => {
    state.storage.sql.exec("UPDATE meta SET operation = 'send' WHERE operation IS NULL");
  });
}

async function releaseSendBatch(stub: Stub): Promise<void> {
  await runInDurableObject(stub, (_i, state) => {
    state.storage.sql.exec("UPDATE meta SET operation = NULL WHERE operation = 'send'");
  });
}

/** A participant's (1-based id) current `live` link hash. */
async function liveHash(stub: Stub, participant: number): Promise<string> {
  return runInDurableObject(stub, (_i, state) =>
    state.storage.sql
      .exec<{ hash: string }>(
        "SELECT hash FROM links WHERE participant = ? AND state = 'live' ORDER BY id DESC LIMIT 1",
        participant,
      )
      .one().hash,
  );
}

async function selfRecords(stub: Stub, participant: number): Promise<Array<{ id: number; state: string }>> {
  return runInDurableObject(stub, (_i, state) =>
    state.storage.sql
      .exec<{ id: number; state: string }>(
        "SELECT id, state FROM sends WHERE kind = 'santa' AND origin = 'self' AND participant = ? ORDER BY id",
        participant,
      )
      .toArray(),
  );
}

async function recipientVia(stub: Stub, hash: string): Promise<string> {
  const result = await stub.lookupMatch(hash);
  if (result.kind !== "match") throw new Error("expected a match");
  return result.recipientName;
}

interface StoredDraw {
  n: number;
  excluded: Array<[number, number]>;
  allowMutual: boolean;
  recipientOf: number[];
}

async function storedDraw(stub: Stub): Promise<StoredDraw> {
  return runInDurableObject(stub, (_i, state) => {
    const sql = state.storage.sql;
    const n = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM participants").one().n;
    const excluded = sql
      .exec<{ a: number; b: number }>("SELECT a, b FROM exclusions ORDER BY rowid")
      .toArray()
      .map((r): [number, number] => [r.a - 1, r.b - 1]);
    const allowMutual = sql.exec<{ m: number }>("SELECT allow_mutual AS m FROM meta").one().m === 1;
    const recipientOf = new Array<number>(n).fill(-1);
    for (const r of sql.exec<{ giver: number; recipient: number }>("SELECT giver, recipient FROM assignment").toArray()) {
      recipientOf[r.giver - 1] = r.recipient - 1;
    }
    return { n, excluded, allowMutual, recipientOf };
  });
}

/** Replace the stored assignment (participant ids are index + 1). */
async function replaceAssignment(stub: Stub, recipientOf: number[]): Promise<void> {
  await runInDurableObject(stub, (_i, state) => {
    const sql = state.storage.sql;
    sql.exec("DELETE FROM assignment");
    recipientOf.forEach((r, g) => sql.exec("INSERT INTO assignment (giver, recipient) VALUES (?, ?)", g + 1, r + 1));
  });
}

/**
 * The organizer's own Santa email, when the organizer takes part: their draw record is sent, so its
 * token is gone; a placeholder token is set for the build and removed again. The alarm never reads
 * a `sent` record, so nothing else sees it.
 */
async function organizersOwnSantaEmail(stub: Stub, participant: number): Promise<OutboundEmail> {
  return runInDurableObject(stub, async (instance: Drawing, state) => {
    const sql = state.storage.sql;
    const { id } = sql
      .exec<{ id: number }>(
        "SELECT id FROM sends WHERE kind = 'santa' AND origin = 'draw' AND participant = ? AND state = 'sent'",
        participant,
      )
      .one();
    sql.exec("UPDATE sends SET token = ? WHERE id = ?", "A".repeat(43), id);
    try {
      return await instance.buildMessage(id);
    } finally {
      sql.exec("UPDATE sends SET token = NULL WHERE id = ?", id);
    }
  });
}

/** How many givers have a different recipient in `b` than in `a`. */
function changedGivers(a: readonly number[], b: readonly number[]): number {
  return a.filter((r, g) => r !== b[g]).length;
}

/**
 * A replacement assignment from `draw` with seeded randomness, valid and different from `stored`:
 * the first one in which every giver changes recipient, else the one with the most changes among
 * the 1000 seeds tried.
 */
function replacementFor(stored: StoredDraw, seed: number): number[] {
  let best: number[] | null = null;
  for (let attempt = 0; attempt < 1000; attempt++) {
    const result = draw(
      { n: stored.n, excluded: stored.excluded, allowMutual: stored.allowMutual },
      seededRng(seed * 1000 + attempt),
    );
    if (result.kind !== "ok") throw new Error(`draw returned ${result.kind}`);
    const changes = changedGivers(stored.recipientOf, result.recipientOf);
    if (best === null || changes > changedGivers(stored.recipientOf, best)) best = result.recipientOf;
    if (changes === stored.n) break;
  }
  if (best === null || changedGivers(stored.recipientOf, best) === 0) throw new Error("no different assignment found");
  return best;
}

/** Every send and link row, for checking that a collection's own resends were undone exactly. */
async function sendsAndLinks(stub: Stub): Promise<{ sends: unknown[]; links: unknown[] }> {
  return runInDurableObject(stub, (_i, state) => ({
    sends: state.storage.sql.exec("SELECT * FROM sends ORDER BY id").toArray(),
    links: state.storage.sql.exec("SELECT * FROM links ORDER BY id").toArray(),
  }));
}

/**
 * Undo what a collection's resends queued while the send batch was held: every send and link row
 * added after `before`. With every record terminal before the collection, those resends only add
 * rows (queueResend), so removing them restores storage exactly; the caller checks that it did.
 */
async function undoQueuedResends(stub: Stub, before: { sends: unknown[]; links: unknown[] }): Promise<void> {
  const maxId = (rows: unknown[]) => Math.max(0, ...rows.map((r) => (r as { id: number }).id));
  await runInDurableObject(stub, (_i, state) => {
    state.storage.sql.exec("DELETE FROM links WHERE id > ?", maxId(before.links));
    state.storage.sql.exec("DELETE FROM sends WHERE id > ?", maxId(before.sends));
  });
  expect(await sendsAndLinks(stub)).toEqual(before);
}

interface Drawn {
  id: string;
  stub: Stub;
  /** The successful draw response, as surface strings. */
  drawResponse: string[];
}

/** Create a spec's drawing through the form, draw it through the form, and send everything. */
async function drawnSpec(spec: Spec): Promise<Drawn> {
  const id = await created(spec.organizer, {
    name: `Contract exchange ${spec.seed}`,
    people: spec.people,
    exclusions: spec.exclusions,
    allowMutual: spec.allowMutual,
  });
  const stub = drawingStub(env, id)!;
  const drawResponse = await drawnByForm(spec.organizer, id);
  await settle(stub);
  return { id, stub, drawResponse };
}

describe("the generated drawings", () => {
  it("are 20 Private drawings of 4 to 12 people, with exclusions, the organizer taking part in half", () => {
    expect(SPECS).toHaveLength(20);
    for (const s of SPECS) {
      expect(s.people.length).toBeGreaterThanOrEqual(4);
      expect(s.people.length).toBeLessThanOrEqual(12);
      expect(s.validCount).toBe(MIN_VALID);
    }
    expect(new Set(SPECS.map((s) => s.people.length))).toEqual(new Set([4, 5, 6, 7, 8, 9, 10, 11, 12]));
    expect(SPECS.filter((s) => s.organizerTakesPart)).toHaveLength(10);
    expect(SPECS.filter((s) => s.exclusions.length > 0).length).toBeGreaterThanOrEqual(15);
    expect(SPECS.some((s) => s.allowMutual)).toBe(true);
    expect(SPECS.some((s) => !s.allowMutual)).toBe(true);
    // A drawing is skipped for the swap only when its stored assignment is the only valid one.
    // At least 15 must be exercised; with these seeds none is skipped.
    const exercised = SPECS.filter((s) => s.validCount >= 2).length;
    expect(exercised).toBeGreaterThanOrEqual(15);
    expect(exercised).toBe(20);
  });
});

describe("twin drawings, assignment swap and self-resend: the organizer surface does not change", () => {
  it.each(SPECS.map((s) => [s.seed, s] as const))(
    "drawing %i",
    async (_seed, spec) => {
      const email = spec.organizer;
      const e = envFor(email);
      const n = spec.people.length;
      const resendTarget = 2;
      await named(email);
      const x = await drawnSpec(spec);
      const view = await x.stub.organizerView({ email, isAdmin: false });
      if (view.kind !== "view") throw new Error("expected a view");
      expect(view.participants.map((p) => p.delivery)).toEqual(spec.people.map(() => "sent"));
      expect(view.organizerEmails).toBe("all_sent");

      const stored = await storedDraw(x.stub);
      expect(stored.excluded).toEqual(spec.exclusions);
      expect(stored.allowMutual).toBe(spec.allowMutual);
      expect(isValidAssignment(stored.recipientOf, stored.n, stored.excluded, stored.allowMutual)).toBe(true);

      // Twin: the same inputs, organizer and name, drawn through the real flow, which cannot be
      // seeded. Redrawn (each time as a new drawing) until every giver's recipient differs, keeping
      // the twin with the most changes, within TWIN_ATTEMPTS; the assignments must differ.
      let y: Drawn | null = null;
      let best = -1;
      for (let attempt = 0; attempt < TWIN_ATTEMPTS && best < n; attempt++) {
        const candidate = await drawnSpec(spec);
        const theirs = await storedDraw(candidate.stub);
        expect(isValidAssignment(theirs.recipientOf, theirs.n, theirs.excluded, theirs.allowMutual)).toBe(true);
        const changes = changedGivers(stored.recipientOf, theirs.recipientOf);
        if (changes > best) {
          if (y !== null) await deletedByForm(email, y.id);
          y = candidate;
          best = changes;
        } else {
          await deletedByForm(email, candidate.id);
        }
      }
      expect(best, "the twin's assignment never differed").toBeGreaterThan(0);
      const twin = y!;

      const xSurface = [...x.drawResponse, ...(await collectOrganizerSurface(e, x.id, email, { resendTo: resendTarget }))];
      const ySurface = [...twin.drawResponse, ...(await collectOrganizerSurface(e, twin.id, email, { resendTo: resendTarget }))];
      expectNoPairingText(xSurface);
      await expectPlainDeleteAt(xSurface, x.stub, email);
      await expectPlainDeleteAt(ySurface, twin.stub, email);
      expect(normalizeTwins(ySurface, [x.id, twin.id]), "twin drawings with different assignments differ").toEqual(
        normalizeTwins(xSurface, [x.id, twin.id]),
      );

      // Swap the stored assignment for a different valid one; compared raw.
      const a = xSurface.slice(x.drawResponse.length);
      await settle(x.stub);
      const replacement = replacementFor(stored, spec.seed);
      expect(isValidAssignment(replacement, stored.n, stored.excluded, stored.allowMutual)).toBe(true);
      const giver = replacement.findIndex((r, g) => r !== stored.recipientOf[g]);
      const hash = await liveHash(x.stub, giver + 1);
      expect(await recipientVia(x.stub, hash)).toBe(displayName(spec.people[stored.recipientOf[giver]!]!));
      await replaceAssignment(x.stub, replacement);
      // The swap took: the same link now shows the new recipient.
      expect(await recipientVia(x.stub, hash)).toBe(displayName(spec.people[replacement[giver]!]!));
      const b = await collectOrganizerSurface(e, x.id, email, { resendTo: resendTarget });
      expect(b, "the surface changed with the assignment").toEqual(a);
      await settle(x.stub);

      // A participant's own self-resend, while it is queued and once it is sent.
      const resender = n;
      const oldHash = await liveHash(x.stub, resender);
      expect(await x.stub.selfResend(oldHash, Date.now())).toEqual({ kind: "queued" });
      const c = await collectOrganizerSurface(e, x.id, email, { resendTo: resendTarget });
      expect(c, "the surface changed with a queued self-resend").toEqual(a);
      await settle(x.stub);
      expect((await selfRecords(x.stub, resender)).map((r) => r.state)).toEqual(["sent"]);
      expect(await liveHash(x.stub, resender)).not.toBe(oldHash);
      const d = await collectOrganizerSurface(e, x.id, email, { resendTo: resendTarget });
      expect(d, "the surface changed with a sent self-resend").toEqual(a);
      await settle(x.stub);

      // The organizer's own Santa email is that participant's own match, not part of the surface.
      if (spec.organizerTakesPart) {
        const own = await organizersOwnSantaEmail(x.stub, 1);
        expect(own.to).toBe(email);
        expect(own.text).toMatch(/buying for/i);
        for (const s of [...xSurface, ...ySurface, ...d]) {
          expect(s).not.toContain(own.text);
          expect(s).not.toContain(own.subject);
        }
      }

      // The swap again with emails not all sent (test setup): participant 3's original delivery
      // failed, participant 4's is uncertain, and the draw confirmation failed. The batch is held,
      // so the collection's resends stay pending, and they are undone before the second collection.
      await failOriginal(x.stub, 3, "failed");
      await failOriginal(x.stub, 4, "unknown");
      await runInDurableObject(x.stub, (_i, state) => {
        state.storage.sql.exec(
          "UPDATE sends SET state = 'failed', code = 'E_RECIPIENT_SUPPRESSED' WHERE kind = 'draw_private'",
        );
      });
      await holdSendBatch(x.stub);
      const before = await sendsAndLinks(x.stub);
      const unsentA = await collectOrganizerSurface(e, x.id, email, { resendTo: 3 });
      const joined = unsentA.join("\n");
      expect(joined).toContain("this address is suppressed");
      expect(joined).toContain("Uncertain: it may not have arrived");
      expect(joined).toContain("A confirmation email to you failed or may not have arrived.");
      expect(joined).toContain("A new email is queued for everyone whose email failed or is uncertain.");
      expect(joined).toContain("Sending");
      expectNoPairingText(unsentA);
      await undoQueuedResends(x.stub, before);
      const current = await storedDraw(x.stub);
      const second = replacementFor(current, spec.seed + 500);
      expect(isValidAssignment(second, current.n, current.excluded, current.allowMutual)).toBe(true);
      await replaceAssignment(x.stub, second);
      const unsentB = await collectOrganizerSurface(e, x.id, email, { resendTo: 3 });
      expect(unsentB, "the surface changed with the assignment while emails were unsent").toEqual(unsentA);
      await undoQueuedResends(x.stub, before);
      await releaseSendBatch(x.stub);

      await deletedByForm(email, x.id);
      await deletedByForm(email, twin.id);
    },
    TIMEOUT_MS,
  );
});

// ---------------------------------------------------------------------------------------------
// Fixed drawings for the remaining cases

const SIX: Person[] = [
  { name: "Ottoline Varga", label: null, email: "ottoline@example.com" },
  { name: "Percival Rookwood", label: "uncle", email: "percival@example.com" },
  { name: "Quentina Lisle", label: null, email: "quentina@example.com" },
  { name: "Roderick Penhallow", label: null, email: "roderick@example.com" },
  { name: "Sabriel Tunstall", label: null, email: "sabriel@example.com" },
  { name: "Tobiah Wexcombe", label: null, email: "tobiah@example.com" },
];

async function drawnSix(email: string): Promise<Drawn> {
  await named(email);
  const id = await created(email, { name: "Contract fixed", people: SIX, exclusions: [[0, 1]], allowMutual: false });
  const stub = drawingStub(env, id)!;
  const drawResponse = await drawnByForm(email, id);
  await settle(stub);
  return { id, stub, drawResponse };
}

/** The text of the page's one notice. */
function noticeOf(html: string): string {
  const notices = [...html.matchAll(/<p class="notice notice-(?:ok|problem)" role="status">([\s\S]*?)<\/p>/g)].map((m) => m[1]!);
  expect(notices).toHaveLength(1);
  return notices[0]!;
}

/** The participant rows of the drawing page, each as its full `<tr>…</tr>`. */
function rowsOf(html: string): string[] {
  const body = /<tbody>([\s\S]*?)<\/tbody>/.exec(html);
  expect(body).not.toBeNull();
  return [...body![1]!.matchAll(/<tr>[\s\S]*?<\/tr>/g)].map((m) => m[0]);
}

function statusOf(row: string): string {
  const m = /<span class="status status-[a-z_]+">([^<]*)<\/span>/.exec(row);
  expect(m).not.toBeNull();
  return m![1]!;
}

async function failOriginal(stub: Stub, participant: number, state: "failed" | "unknown"): Promise<void> {
  // Test setup: the outcome the alarm would record for a refused or interrupted send.
  await runInDurableObject(stub, (_i, s) => {
    s.storage.sql.exec(
      "UPDATE sends SET state = ?, code = ?, token = NULL WHERE kind = 'santa' AND origin = 'draw' AND participant = ?",
      state,
      state === "failed" ? "E_RECIPIENT_SUPPRESSED" : null,
      participant,
    );
  });
}

describe("status rows", () => {
  it("show each participant's own delivery only, and an organizer resend to one person changes no other row", async () => {
    const email = "contract-rows@example.com";
    const { id, stub } = await drawnSix(email);
    await failOriginal(stub, 2, "failed");
    await failOriginal(stub, 3, "unknown");
    // Participants 3 and 4 each email themselves their match again; it is sent.
    for (const p of [3, 4]) expect(await stub.selfResend(await liveHash(stub, p), Date.now())).toEqual({ kind: "queued" });
    await settle(stub);
    for (const p of [3, 4]) expect((await selfRecords(stub, p)).map((r) => r.state)).toEqual(["sent"]);

    let rows = rowsOf(await page(email, id));
    // Own original delivery only: the self-resends show nowhere.
    expect(rows.map(statusOf)).toEqual(["Sent", "Failed", "Uncertain: it may not have arrived", "Sent", "Sent", "Sent"]);

    for (const target of [2, 3, 5]) {
      const before = rows;
      const res = await organizerRequest(envFor(email), email, `/organizer/drawings/${id}/resend`, { target: String(target) });
      expect(res.status).toBe(200);
      const html = await res.text();
      // The notice names the person the organizer chose, and nothing else.
      expect(noticeOf(html)).toBe(
        `A new email to ${displayName(SIX[target - 1]!)} is queued or already on its way. Their current link keeps working until it is sent.`,
      );
      const inResponse = rowsOf(html);
      await settle(stub);
      rows = rowsOf(await page(email, id));
      for (let p = 1; p <= SIX.length; p++) {
        if (p === target) continue;
        expect(inResponse[p - 1], `row ${p} changed in the response to a resend to ${target}`).toBe(before[p - 1]);
        expect(rows[p - 1], `row ${p} changed after a resend to ${target}`).toBe(before[p - 1]);
      }
      expect(statusOf(rows[target - 1]!)).toBe("Sent");
    }
    expect(rows.map(statusOf)).toEqual(Array(6).fill("Sent"));
  }, TIMEOUT_MS);
});

describe("self-resend (Ruling K)", () => {
  it("a self-resend that fails or ends uncertain changes nothing the organizer sees", async () => {
    const email = "contract-self-outcomes@example.com";
    const { id, stub } = await drawnSix(email);
    const a = await collectOrganizerSurface(envFor(email), id, email, { resendTo: 3 });
    await settle(stub);

    for (const outcome of ["failed", "unknown"] as const) {
      await holdSendBatch(stub);
      expect(await stub.selfResend(await liveHash(stub, 2), Date.now())).toEqual({ kind: "queued" });
      // Test setup: the outcome the alarm would record for this self-resend.
      await runInDurableObject(stub, (_i, state) => {
        state.storage.sql.exec(
          "UPDATE sends SET state = ?, code = ?, token = NULL WHERE id = (SELECT MAX(id) FROM sends WHERE origin = 'self')",
          outcome,
          outcome === "failed" ? "E_RECIPIENT_SUPPRESSED" : null,
        );
      });
      expect((await selfRecords(stub, 2)).at(-1)!.state).toBe(outcome);
      const b = await collectOrganizerSurface(envFor(email), id, email, { resendTo: 3 });
      expect(b, `the surface changed with a self-resend that ended ${outcome}`).toEqual(a);
      await releaseSendBatch(stub);
      await settle(stub);
    }
  }, TIMEOUT_MS);

  it("a sent self-resend never turns an uncertain original delivery into sent, nor sends the all-sent email", async () => {
    // Two drawings built the same way by one organizer, who does not take part; only the first has
    // the self-resend.
    const email = "contract-twins@example.com";
    const twins = [];
    for (let i = 0; i < 2; i++) {
      const { id, stub, drawResponse } = await drawnSix(email);
      // Test setup: participant 1's draw email was interrupted mid-send (uncertain) before the
      // all-sent confirmation was queued, so that confirmation is removed again.
      await failOriginal(stub, 1, "unknown");
      await runInDurableObject(stub, (_i, state) => {
        state.storage.sql.exec("DELETE FROM sends WHERE kind = 'all_sent'");
      });
      twins.push({ email, id, stub, drawResponse });
    }
    const [withResend, without] = twins as [(typeof twins)[0], (typeof twins)[0]];

    expect(await withResend.stub.selfResend(await liveHash(withResend.stub, 1), Date.now())).toEqual({ kind: "queued" });
    await settle(withResend.stub);
    expect((await selfRecords(withResend.stub, 1)).map((r) => r.state)).toEqual(["sent"]);
    // One more alarm on each, so the all-sent check has run after the self-resend.
    for (const t of twins) {
      await runDurableObjectAlarm(t.stub);
      await settle(t.stub);
      const allSent = await runInDurableObject(t.stub, (_i, state) =>
        state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sends WHERE kind = 'all_sent'").one().n,
      );
      expect(allSent).toBe(0);
    }
    expect(statusOf(rowsOf(await page(withResend.email, withResend.id))[0]!)).toMatch(/^Uncertain/);

    // The collector's "resend failed or uncertain" queues an email for participant 1; holding the
    // batch keeps both twins in the same state while they are collected.
    const surfaces = [];
    for (const t of twins) {
      await holdSendBatch(t.stub);
      const surface = [...t.drawResponse, ...(await collectOrganizerSurface(envFor(t.email), t.id, t.email, { resendTo: 1 }))];
      await expectPlainDeleteAt(surface, t.stub, t.email);
      surfaces.push(normalizeTwins(surface, twins.map((x) => x.id)));
      await releaseSendBatch(t.stub);
    }
    expect(surfaces[0], "a sent self-resend changed the organizer surface").toEqual(surfaces[1]);
  }, TIMEOUT_MS);
});

// ---------------------------------------------------------------------------------------------
// Errors

/** The organizer-facing messages on a page: notices, form-level errors, failure reasons, status lines. */
function messagesIn(html: string): string[] {
  const patterns = [
    /<p class="notice notice-(?:ok|problem)" role="status">([\s\S]*?)<\/p>/g,
    /<p class="field-error" id="e-form">([\s\S]*?)<\/p>/g,
    /<span class="status-reason">([\s\S]*?)<\/span>/g,
    /<p class="status-line">([\s\S]*?)<\/p>/g,
  ];
  return patterns.flatMap((re) => [...html.matchAll(re)].map((m) => m[1]!));
}

const EMAIL_SHAPE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/;

function expectNamesNoOne(text: string, people: Person[]): void {
  expect(text).not.toMatch(EMAIL_SHAPE);
  for (const p of people) {
    for (const part of [...p.name.split(" "), p.email, ...(p.label === null ? [] : [p.label])]) {
      expect(text).not.toContain(part);
    }
  }
}

describe("organizer-facing errors name no participant", () => {
  it("not found: another organizer's drawing, an unknown or malformed id, and an unknown resend target", async () => {
    const owner = "contract-errors-owner@example.com";
    const other = "contract-errors-other@example.com";
    const { id } = await drawnSix(owner);
    await named(other);
    const unknownId = env.DRAWING.newUniqueId().toString();
    const attempts: Array<[string, string, Record<string, string> | undefined]> = [
      [other, `/organizer/drawings/${id}`, undefined],
      [other, `/organizer/drawings/${id}/draw`, { key: "contract-key" }],
      [other, `/organizer/drawings/${id}/resend`, { target: "failed" }],
      [other, `/organizer/drawings/${id}/resend`, { target: "1" }],
      [other, `/organizer/drawings/${id}/delete`, { confirm: "yes" }],
      [owner, `/organizer/drawings/${unknownId}`, undefined],
      [owner, `/organizer/drawings/${unknownId}/draw`, { key: "contract-key" }],
      [owner, `/organizer/drawings/${unknownId}/resend`, { target: "1" }],
      [owner, `/organizer/drawings/${unknownId}/delete`, { confirm: "yes" }],
      [owner, "/organizer/drawings/not-an-id/draw", { key: "contract-key" }],
      [owner, `/organizer/drawings/${id}/resend`, { target: "99" }],
      [owner, `/organizer/drawings/${id}/resend`, { target: "Ottoline Varga" }],
    ];
    for (const [who, path, fields] of attempts) {
      const res = await organizerRequest(envFor(who), who, path, fields);
      expect(res.status, path).toBe(404);
      const body = await res.text();
      expect(body).toContain("Not found");
      expectNamesNoOne(body, SIX);
    }
    // The other organizer's attempts changed nothing.
    expect((await page(owner, id)).includes("Delete now")).toBe(true);
  }, TIMEOUT_MS);

  it("busy: drawing again, and drawing or resending while another operation runs", async () => {
    const email = "contract-errors-busy@example.com";
    const { id, stub } = await drawnSix(email);
    const again = await organizerRequest(envFor(email), email, `/organizer/drawings/${id}/draw`, { key: "a-new-key" });
    expect(again.status).toBe(409);
    const busy = messagesIn(await again.text());
    expect(busy.join(" ")).toContain("busy");

    // Test setup: another operation (an edit) holds the flag.
    const setOperation = (op: string | null) =>
      runInDurableObject(stub, (_i, state) => {
        state.storage.sql.exec("UPDATE meta SET operation = ?", op);
      });
    await setOperation("edit");
    const resent = await organizerRequest(envFor(email), email, `/organizer/drawings/${id}/resend`, { target: "failed" });
    expect(resent.status).toBe(409);
    const limitedAll = messagesIn(await resent.text());
    const resentOne = await organizerRequest(envFor(email), email, `/organizer/drawings/${id}/resend`, { target: "2" });
    expect(resentOne.status).toBe(409);
    const limitedOne = messagesIn(await resentOne.text());
    await setOperation(null);

    const undrawnEmail = "contract-errors-busy-undrawn@example.com";
    await named(undrawnEmail);
    const undrawnId = await created(undrawnEmail, { name: "Contract undrawn", people: SIX, exclusions: [], allowMutual: false });
    const undrawn = drawingStub(env, undrawnId)!;
    await runInDurableObject(undrawn, (_i, state) => {
      state.storage.sql.exec("UPDATE meta SET operation = 'edit'");
    });
    const blocked = await organizerRequest(envFor(undrawnEmail), undrawnEmail, `/organizer/drawings/${undrawnId}/draw`, {
      key: "contract-key",
    });
    expect(blocked.status).toBe(409);
    const blockedDraw = messagesIn(await blocked.text());

    // A drawn drawing's page also carries its confirmation-email status line.
    for (const messages of [busy, limitedAll, limitedOne, blockedDraw]) {
      expect(messages.filter((m) => m.includes("busy"))).toHaveLength(1);
      for (const m of messages) expectNamesNoOne(m, SIX);
    }
  }, TIMEOUT_MS);

  it("impossible: exclusions that rule out every assignment", async () => {
    const email = "contract-errors-impossible@example.com";
    await named(email);
    const three = SIX.slice(0, 3);
    const id = await created(email, { name: "Contract impossible", people: three, exclusions: [[0, 1]], allowMutual: false });
    const key = /<input type="hidden" name="key" value="([^"]*)"/.exec(await page(email, id))![1]!;
    const res = await organizerRequest(envFor(email), email, `/organizer/drawings/${id}/draw`, { key });
    expect(res.status).toBe(409);
    const messages = messagesIn(await res.text());
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("impossible");
    expectNamesNoOne(messages[0]!, three);
  }, TIMEOUT_MS);

  it("cap reached: the organizer email cap", async () => {
    const email = "contract-errors-email-cap@example.com";
    await named(email);
    // Use up the organizer's whole rolling-24-hour email allowance.
    expect(
      await organizerStub(env, email).reserveEmails(DEFAULT_CAPS.maxOrganizerEmailsPerDay, Date.now(), DEFAULT_CAPS.maxOrganizerEmailsPerDay),
    ).toBe(true);
    const id = await created(email, { name: "Contract capped", people: SIX, exclusions: [], allowMutual: false });
    const stub = drawingStub(env, id)!;
    await drawnByForm(email, id);
    await settle(stub);
    const view = await stub.organizerView({ email, isAdmin: false });
    if (view.kind !== "view") throw new Error("expected a view");
    expect(view.participants.map((p) => p.failure)).toEqual(Array(6).fill("E_ORGANIZER_DAILY_CAP"));

    const shown = messagesIn(await page(email, id));
    const res = await organizerRequest(envFor(email), email, `/organizer/drawings/${id}/resend`, { target: "failed" });
    expect(res.status).toBe(200);
    const afterResend = messagesIn(await res.text());
    await settle(stub);
    const later = messagesIn(await page(email, id));

    expect(shown.filter((m) => m.includes("daily email limit"))).toHaveLength(6);
    expect(shown.some((m) => m.includes("confirmation email to you failed"))).toBe(true);
    expect(afterResend.some((m) => m.includes("queued for everyone whose email failed"))).toBe(true);
    expect(later.filter((m) => m.includes("daily email limit"))).toHaveLength(6);
    for (const m of [...shown, ...afterResend, ...later]) expectNamesNoOne(m, SIX);
  }, TIMEOUT_MS);

  it("cap reached: the active-drawings and drawings-per-day caps", async () => {
    const email = "contract-errors-drawing-cap@example.com";
    await named(email);
    const org = organizerStub(env, email);
    const now = Date.now();
    for (let i = 0; i < DEFAULT_CAPS.maxActiveDrawings; i++) {
      const entry = { id: `cap-fill-${i}`, name: `Filler ${i}`, createdAt: now, deleteAt: now + RETENTION_MS };
      expect(await org.reserveDrawing(entry, DEFAULT_CAPS)).toEqual({ ok: true });
    }
    const fields = drawingFields({ name: "Contract over cap", people: SIX, exclusions: [], allowMutual: false });
    const active = await organizerRequest(envFor(email), email, "/organizer/drawings", fields);
    expect(active.status).toBe(400);
    const activeMessages = messagesIn(await active.text());
    expect(activeMessages).toHaveLength(1);
    expect(activeMessages[0]).toContain("active drawings");

    // One fewer active drawing, but ten were still created in the last 24 hours.
    await org.forgetDrawing("cap-fill-0");
    const daily = await organizerRequest(envFor(email), email, "/organizer/drawings", fields);
    expect(daily.status).toBe(400);
    const dailyMessages = messagesIn(await daily.text());
    expect(dailyMessages).toHaveLength(1);
    expect(dailyMessages[0]).toContain("in the last 24 hours");

    for (const m of [...activeMessages, ...dailyMessages]) expectNamesNoOne(m, SIX);
  }, TIMEOUT_MS);
});

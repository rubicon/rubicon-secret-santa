// SPDX-License-Identifier: AGPL-3.0-only
import { env, exports } from "cloudflare:workers";
import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { DAY_MS, DEFAULT_CAPS } from "../../src/core/caps";
import { drawingStub } from "../../src/objects/drawing";
import { organizerStub } from "../../src/objects/organizer";
import { registryStub } from "../../src/objects/registry";
import { escapeHtml } from "../../src/web/html";
import { notCreatedMessage, rollBackCreate, route } from "../../src/web/router";
import { csrfToken } from "../../src/web/security";
import { accessHeaders } from "../helpers/access";

const ORIGIN = "https://santa.example.com";
const ADMIN = "admin@example.com";
const ID_PATH = /^\/organizer\/drawings\/([0-9a-f]{64})$/;

/** A fresh organizer per test, so the per-organizer caps of one test never reach another. */
function freshOrganizer(): string {
  return `${crypto.randomUUID()}@example.com`;
}

/** The real configuration, with `email` added to the organizer list. */
function envFor(email: string): Env {
  return { ...env, ORGANIZERS: `${email},${ADMIN}`, ADMINS: ADMIN } as Env;
}

interface CallOptions {
  method?: string;
  /** Form fields; the csrf token and the same-origin header are added. */
  fields?: Record<string, string> | Array<[string, string]>;
  /** Leave the csrf field out (M1). */
  noCsrf?: boolean;
  /** Send this Origin instead of the app's own (M1). */
  origin?: string;
}

async function call(email: string, path: string, opts: CallOptions = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(await accessHeaders(email)) };
  let body: URLSearchParams | undefined;
  if (opts.fields !== undefined) {
    headers.Origin = opts.origin ?? ORIGIN;
    body = new URLSearchParams(opts.fields);
    if (opts.noCsrf !== true) body.set("csrf", await csrfToken(env.CSRF_SECRET, email));
  }
  const method = opts.method ?? (opts.fields === undefined ? "GET" : "POST");
  return route(new Request(`${ORIGIN}${path}`, { method, headers, body }), envFor(email), createExecutionContext());
}

async function text(email: string, path: string): Promise<string> {
  const res = await call(email, path);
  expect(res.status).toBe(200);
  return res.text();
}

async function named(email: string, name = "Pat Organizer"): Promise<string> {
  const res = await call(email, "/organizer/profile", { fields: { displayName: name } });
  expect(res.status).toBe(303);
  return email;
}

type Person = { name: string; label?: string; email: string };

const THREE: Person[] = [
  { name: "Alderney Quist", email: "alderney@example.com" },
  { name: "Bramwell Ostrander", label: "cousin", email: "bramwell@example.com" },
  { name: "Calloway Pirtle", email: "calloway@example.com" },
];

function drawingFields(opts: {
  name?: string;
  people?: Person[];
  exclusions?: Array<[string, string]>;
  exchangeDate?: string;
  budget?: string;
  allowMutual?: boolean;
  extra?: Array<[string, string]>;
}): Array<[string, string]> {
  const people = opts.people ?? THREE;
  const fields: Array<[string, string]> = [
    ["name", opts.name ?? "Winter exchange"],
    ["exchangeDate", opts.exchangeDate ?? "2026-12-24"],
    ["budget", opts.budget ?? "$30"],
    ["rows", String(Math.max(people.length, 1))],
    ["xrows", String(Math.max(opts.exclusions?.length ?? 0, 1))],
  ];
  if (opts.allowMutual) fields.push(["allowMutual", "on"]);
  people.forEach((p, i) => {
    fields.push([`p-${i}-name`, p.name], [`p-${i}-label`, p.label ?? ""], [`p-${i}-email`, p.email]);
  });
  (opts.exclusions ?? []).forEach(([a, b], k) => {
    fields.push([`x-${k}-a`, a], [`x-${k}-b`, b]);
  });
  return [...fields, ...(opts.extra ?? [])];
}

/** Create a drawing through the form; returns its id. */
async function created(email: string, opts: Parameters<typeof drawingFields>[0] = {}): Promise<string> {
  const res = await call(email, "/organizer/drawings", { fields: drawingFields(opts) });
  expect(res.status).toBe(303);
  const location = res.headers.get("Location") ?? "";
  const m = ID_PATH.exec(location);
  expect(m).not.toBeNull();
  return m![1]!;
}

function hidden(html: string, name: string): string {
  const m = new RegExp(`<input type="hidden" name="${name}" value="([^"]*)"`).exec(html);
  expect(m).not.toBeNull();
  return m![1]!;
}

/** The text of the field message for `key`, or null when there is none. */
function fieldError(html: string, key: string): string | null {
  const m = new RegExp(`<p class="field-error" id="e-${key}">([^<]*)</p>`).exec(html);
  return m === null ? null : m[1]!;
}

async function registryRowsFor(email: string): Promise<number> {
  return runInDurableObject(registryStub(env), (_i, state) =>
    state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM drawings WHERE organizer = ?", email).one().n,
  );
}

/** Run `sql` on the shared registry. */
async function onRegistry(sql: string): Promise<void> {
  await runInDurableObject(registryStub(env), (_i, state) => {
    state.storage.sql.exec(sql);
  });
}

/** The registry rows of `email`, with their delete_at. */
async function registryEntriesFor(email: string): Promise<Array<{ id: string; delete_at: number }>> {
  return runInDurableObject(registryStub(env), (_i, state) =>
    state.storage.sql
      .exec<{ id: string; delete_at: number }>("SELECT id, delete_at FROM drawings WHERE organizer = ?", email)
      .toArray(),
  );
}

/** An entry as a create leaves it after registration and reservation, when the Drawing was never created. */
async function registeredNeverCreated(email: string, name: string): Promise<string> {
  const id = env.DRAWING.newUniqueId().toString();
  const now = Date.now();
  const entry = { id, name, createdAt: now, deleteAt: now + 90 * DAY_MS };
  expect(await registryStub(env).registerDrawing({ ...entry, organizer: email })).toEqual({ ok: true });
  expect(await organizerStub(env, email).reserveDrawing(entry, DEFAULT_CAPS)).toEqual({ ok: true });
  return id;
}

/**
 * Santa send records. Only a draw or a resend adds one; the send alarm, which may fire on its own
 * during a test, adds only organizer confirmations, so this count is stable between requests.
 */
async function sendRows(id: string): Promise<number> {
  return runInDurableObject(drawingStub(env, id)!, (_i, state) => {
    const sql = state.storage.sql;
    if (sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'sends'").toArray().length === 0) return 0;
    return sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sends WHERE kind = 'santa'").one().n;
  });
}

/** Draw through the drawing page's own form. */
async function drawnByForm(email: string, id: string): Promise<void> {
  const key = hidden(await text(email, `/organizer/drawings/${id}`), "key");
  expect((await call(email, `/organizer/drawings/${id}/draw`, { fields: { key } })).status).toBe(303);
}

async function ownerView(email: string, id: string) {
  const v = await drawingStub(env, id)!.organizerView({ email, isAdmin: false });
  if (v.kind !== "view") throw new Error("expected a view");
  return v;
}

describe("escaping (Review Focus 2)", () => {
  it("renders a hostile drawing name and participant name escaped on the dashboard and drawing page", async () => {
    const email = await named(freshOrganizer());
    const hostile = "<img src=x onerror=alert(1)>";
    const people = [{ name: "<script>", email: "scripted@example.com" }, ...THREE.slice(1)];
    const id = await created(email, { name: hostile, people });

    for (const html of [await text(email, "/organizer"), await text(email, `/organizer/drawings/${id}`)]) {
      expect(html).not.toContain("<img");
      expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    }
    const page = await text(email, `/organizer/drawings/${id}`);
    expect(page).not.toContain("<script>");
    expect(page).toContain("&lt;script&gt;");
  });

  it("escapes quotes in values echoed back into form fields", async () => {
    const email = await named(freshOrganizer());
    const res = await call(email, "/organizer/drawings", {
      fields: drawingFields({ name: `"><b>x</b>`, people: THREE.slice(0, 1) }),
    });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).not.toContain("<b>x</b>");
    expect(html).toContain('value="&quot;&gt;&lt;b&gt;x&lt;/b&gt;"');
  });
});

describe("public pages", () => {
  it("the home page says what the app is and links to privacy and sign-in", async () => {
    const res = await exports.default.fetch(`${ORIGIN}/`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(env.APP_NAME);
    expect(html).toContain('href="/privacy"');
    expect(html).toContain('href="/organizer"');
  });

  it("the privacy page states the deletion promise, in the order the brief sets", async () => {
    const html = await (await exports.default.fetch(`${ORIGIN}/privacy`)).text();
    expect(html).toContain("90 days");
    expect(html).toContain("120 days");
    expect(html).toContain("point-in-time recovery");
    const order = [
      "What is stored for each drawing",
      "Private mode",
      "When a drawing is deleted",
      "Saved people and your organizer profile",
      "Copies outside the app",
      "No ads, analytics or third-party scripts",
    ].map((heading) => html.indexOf(`<h2>${heading}</h2>`));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html).toMatch(/account owner|controls the Cloudflare account/);
  });

  it("the privacy page claims only what the code does (review I2, M4)", async () => {
    const html = await (await exports.default.fetch(`${ORIGIN}/privacy`)).text();
    // No code path deletes an organizer's record, and a display name can be changed, not removed.
    expect(html).not.toMatch(/whole record/);
    expect(html).toContain("The display name can be changed but not removed");
    expect(html).toContain("kept until the person running this copy of the app removes them");
    expect(html).toContain("Saved people are kept until the organizer removes them");
    // A raw token is held until its email's outcome is recorded, whatever the outcome.
    expect(html).toContain("sent, failed or uncertain");
  });
});

describe("display name and profile", () => {
  it("asks for the display name first, and the create form waits for it", async () => {
    const email = freshOrganizer();
    const home = await text(email, "/organizer");
    expect(home).toContain('action="/organizer/profile"');
    expect(home).not.toContain('href="/organizer/drawings/new"');
    const form = await call(email, "/organizer/drawings/new");
    expect(form.status).toBe(303);
    expect(form.headers.get("Location")).toBe("/organizer");
  });

  it("refuses an empty display name beside the field, and saves a good one", async () => {
    const email = freshOrganizer();
    const bad = await call(email, "/organizer/profile", { fields: { displayName: "   " } });
    expect(bad.status).toBe(400);
    expect(fieldError(await bad.text(), "displayName")).toContain("1 to 60 characters");
    await named(email, "Robin Tamsworth");
    expect(await organizerStub(env, email).getProfile()).toEqual({ displayName: "Robin Tamsworth" });
    const home = await text(email, "/organizer");
    expect(home).toContain("Robin Tamsworth");
    expect(home).toContain('href="/organizer/drawings/new"');
    expect(home).toContain('href="/organizer/people"');
  });
});

describe("saved people", () => {
  it("adds, lists and removes a person", async () => {
    const email = await named(freshOrganizer());
    const added = await call(email, "/organizer/people", { fields: { name: "Marisol Fenwick", email: "Marisol@Example.com" } });
    expect(added.status).toBe(303);
    expect(added.headers.get("Location")).toBe("/organizer/people");
    const list = await text(email, "/organizer/people");
    expect(list).toContain("Marisol Fenwick");
    expect(list).toContain('aria-label="Remove Marisol Fenwick"');
    expect(list).toContain("marisol@example.com");
    const [person] = await organizerStub(env, email).listPeople();
    const removed = await call(email, `/organizer/people/${person!.id}/delete`, { fields: {} });
    expect(removed.status).toBe(303);
    expect(await organizerStub(env, email).listPeople()).toEqual([]);
  });

  it("shows each refusal beside its field and saves nothing", async () => {
    const email = await named(freshOrganizer());
    const noName = await call(email, "/organizer/people", { fields: { name: " ", email: "x@example.com" } });
    expect(noName.status).toBe(400);
    expect(fieldError(await noName.text(), "name")).toBe("Enter a name.");
    const badEmail = await call(email, "/organizer/people", { fields: { name: "Quill", email: "not-an-email" } });
    expect(badEmail.status).toBe(400);
    expect(fieldError(await badEmail.text(), "email")).toBe("Enter a valid email address.");
    const long = await call(email, "/organizer/people", { fields: { name: "x".repeat(61), email: "y@example.com" } });
    expect(long.status).toBe(400);
    expect(fieldError(await long.text(), "name")).toContain("60");
    expect(await organizerStub(env, email).listPeople()).toEqual([]);
  });

  it("refuses an add beyond the saved-people cap, beside the email field", async () => {
    const email = await named(freshOrganizer());
    await runInDurableObject(organizerStub(env, email), (_i, state) => {
      for (let i = 1; i <= DEFAULT_CAPS.maxSavedPeople; i++) {
        state.storage.sql.exec("INSERT INTO people (name, email) VALUES (?, ?)", `Person ${i}`, `p${i}@example.com`);
      }
    });
    const res = await call(email, "/organizer/people", { fields: { name: "One Too Many", email: "extra@example.com" } });
    expect(res.status).toBe(400);
    expect(fieldError(await res.text(), "email")).toBe(
      `Your list already has ${DEFAULT_CAPS.maxSavedPeople} people, the most allowed. Remove someone before adding another.`,
    );
    expect(await organizerStub(env, email).listPeople()).toHaveLength(DEFAULT_CAPS.maxSavedPeople);
  });

  it("a saved person can be picked in the create form", async () => {
    const email = await named(freshOrganizer());
    await call(email, "/organizer/people", { fields: { name: "Marisol Fenwick", email: "marisol@example.com" } });
    const [person] = await organizerStub(env, email).listPeople();
    const form = await text(email, "/organizer/drawings/new");
    expect(form).toContain(`name="saved" value="${person!.id}"`);
    const id = await created(email, {
      people: THREE.slice(0, 2),
      extra: [["saved", String(person!.id)], [`saved-${person!.id}-label`, ""]],
    });
    const view = await ownerView(email, id);
    expect(view.participants.map((p) => p.email).sort()).toEqual(
      ["alderney@example.com", "bramwell@example.com", "marisol@example.com"],
    );
  });
});

describe("the create form", () => {
  it("a valid draft redirects to the new drawing page", async () => {
    const email = await named(freshOrganizer());
    const form = await text(email, "/organizer/drawings/new");
    expect(form).toContain('action="/organizer/drawings"');
    const id = await created(email);
    const page = await text(email, `/organizer/drawings/${id}`);
    expect(page).toContain("Winter exchange");
    expect(page).toContain("Bramwell Ostrander (cousin)");
    expect(page).toContain("calloway@example.com");
    expect((await organizerStub(env, email).listDrawings()).map((d) => d.id)).toEqual([id]);
    expect(await registryRowsFor(email)).toBe(1);
  });

  it("an invalid draft shows each message beside its field and creates nothing", async () => {
    const email = await named(freshOrganizer());
    const res = await call(email, "/organizer/drawings", {
      fields: drawingFields({
        name: "",
        exchangeDate: "2026-02-30",
        people: [
          { name: "Alderney Quist", email: "alderney@example.com" },
          { name: "", email: "nameless@example.com" },
          { name: "Bramwell Ostrander", email: "ALDERNEY@example.com" },
          { name: "Calloway Pirtle", label: "x".repeat(61), email: "calloway@example.com" },
        ],
        exclusions: [["Alderney Quist", "Nobody Here"]],
      }),
    });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(fieldError(html, "name")).toBe("Give the drawing a name.");
    expect(fieldError(html, "exchangeDate")).toContain("real date");
    expect(fieldError(html, "p-1-name")).toBe("Enter a name.");
    expect(fieldError(html, "p-2-email")).toBe("This email address is already in the drawing.");
    expect(fieldError(html, "p-3-label")).toContain("60");
    expect(fieldError(html, "x-0")).toContain("No one in this drawing");
    // The organizer's values come back in the form.
    expect(html).toContain('value="nameless@example.com"');
    expect(await organizerStub(env, email).listDrawings()).toEqual([]);
    expect(await registryRowsFor(email)).toBe(0);
  });

  it("refuses an exchange date on or after the deletion date, showing that date (review M5)", async () => {
    const email = await named(freshOrganizer());
    const shown = (ms: number) =>
      new Intl.DateTimeFormat("en-US", { timeZone: "UTC", year: "numeric", month: "long", day: "numeric" }).format(ms);
    const late = new Date(Date.now() + 200 * DAY_MS).toISOString().slice(0, 10);
    const before = shown(Date.now() + 90 * DAY_MS);
    const res = await call(email, "/organizer/drawings", { fields: drawingFields({ exchangeDate: late }) });
    const after = shown(Date.now() + 90 * DAY_MS);
    expect(res.status).toBe(400);
    const message = fieldError(await res.text(), "exchangeDate");
    expect([
      `The exchange date must be before the deletion date, ${before}.`,
      `The exchange date must be before the deletion date, ${after}.`,
    ]).toContain(message);
    expect(await organizerStub(env, email).listDrawings()).toEqual([]);
    expect(await registryRowsFor(email)).toBe(0);
  });

  it("blank rows are skipped, and messages land beside the row they belong to", async () => {
    const email = await named(freshOrganizer());
    const fields = drawingFields({ people: [] }).filter(([k]) => k !== "rows");
    fields.push(["rows", "4"], ["p-2-name", "Solo Person"], ["p-2-email", "solo@example.com"]);
    const res = await call(email, "/organizer/drawings", { fields });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(fieldError(html, "participants")).toContain("at least 3 participants");
    expect(fieldError(html, "p-0-name")).toBeNull();
    expect(html).toContain('value="Solo Person"');
  });

  it("an exclusion names people by name or email", async () => {
    const email = await named(freshOrganizer());
    const id = await created(email, {
      people: [...THREE, { name: "Delphine Marchetti", email: "delphine@example.com" }],
      exclusions: [["alderney quist", "BRAMWELL@example.com"]],
    });
    const stored = await runInDurableObject(drawingStub(env, id)!, (_i, state) =>
      state.storage.sql.exec<{ a: number; b: number }>("SELECT a, b FROM exclusions").toArray(),
    );
    expect(stored.map((r) => [r.a, r.b])).toEqual([[1, 2]]);
  });

  it("an ambiguous exclusion name asks for the email", async () => {
    const email = await named(freshOrganizer());
    const res = await call(email, "/organizer/drawings", {
      fields: drawingFields({
        people: [
          { name: "Sam Ives", label: "aunt", email: "sam1@example.com" },
          { name: "Sam Ives", label: "uncle", email: "sam2@example.com" },
          { name: "Tor Bell", email: "tor@example.com" },
        ],
        exclusions: [["Sam Ives", "Tor Bell"]],
      }),
    });
    expect(res.status).toBe(400);
    expect(fieldError(await res.text(), "x-0")).toContain("email");
  });

  it("asking for more rows re-renders the form with the values kept and creates nothing", async () => {
    const email = await named(freshOrganizer());
    const res = await call(email, "/organizer/drawings", { fields: drawingFields({ extra: [["more", "1"]] }) });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('value="Calloway Pirtle"');
    expect(html).toContain('name="p-7-name"');
    expect(await organizerStub(env, email).listDrawings()).toEqual([]);
  });

  it("a cap refusal is shown on the form and creates nothing more", async () => {
    const email = await named(freshOrganizer());
    for (let i = 0; i < DEFAULT_CAPS.maxActiveDrawings; i++) await created(email, { name: `Drawing ${i}` });
    const res = await call(email, "/organizer/drawings", { fields: drawingFields({ name: "One too many" }) });
    expect(res.status).toBe(400);
    expect(fieldError(await res.text(), "form")).toContain(`${DEFAULT_CAPS.maxActiveDrawings} active drawings`);
    expect(await organizerStub(env, email).listDrawings()).toHaveLength(DEFAULT_CAPS.maxActiveDrawings);
    expect(await registryRowsFor(email)).toBe(DEFAULT_CAPS.maxActiveDrawings);
  });
});

describe("rolling back a create that did not succeed (Ruling G, Ruling P, review I1)", () => {
  // A create that throws cannot be produced without a stub; the rollback itself is tested here on
  // a real drawing, a real registry entry and a real organizer index entry.
  it("purges the drawing, then removes the organizer entry and the registry entry", async () => {
    const email = freshOrganizer();
    const id = env.DRAWING.newUniqueId().toString();
    const now = Date.now();
    const org = organizerStub(env, email);
    const entry = { id, name: "Doomed", createdAt: now, deleteAt: now + 90 * DAY_MS };
    expect(await org.reserveDrawing(entry, DEFAULT_CAPS)).toEqual({ ok: true });
    expect(await registryStub(env).registerDrawing({ ...entry, organizer: email })).toEqual({ ok: true });
    const stub = drawingStub(env, id)!;
    expect(
      await stub.create({
        draft: {
          name: "Doomed",
          mode: "private",
          allowMutual: true,
          exchangeDate: null,
          budget: null,
          participants: THREE.map((p) => ({ name: p.name, label: null, email: p.email })),
          exclusions: [],
        },
        organizer: email,
        organizerName: "Pat",
        caps: DEFAULT_CAPS,
        now,
      }),
    ).toEqual({ ok: true });

    expect(await rollBackCreate(env, id, now)).toBe("undone");
    expect(await org.listDrawings()).toEqual([]);
    expect(await registryRowsFor(email)).toBe(0);
    const tables = await runInDurableObject(stub, (_i, state) =>
      state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'").one().n,
    );
    expect(tables).toBe(0);
    expect(await runInDurableObject(stub, (_i, state) => state.storage.getAlarm())).toBeNull();
  });

  it("marks the registry entry due when the confirmation fails, and keeps the index entry for it", async () => {
    const email = freshOrganizer();
    const id = env.DRAWING.newUniqueId().toString();
    const now = Date.now();
    const entry = { id, name: "Doomed", createdAt: now, deleteAt: now + 90 * DAY_MS };
    expect(await organizerStub(env, email).reserveDrawing(entry, DEFAULT_CAPS)).toEqual({ ok: true });
    expect(await registryStub(env).registerDrawing({ ...entry, organizer: email })).toEqual({ ok: true });
    // A NULL organizer makes the registry's confirmation fail for real (no mocks).
    await runInDurableObject(registryStub(env), (_i, state) => {
      state.storage.sql.exec("UPDATE drawings SET organizer = NULL WHERE id = ?", id);
    });

    expect(await rollBackCreate(env, id, now)).toBe("due");

    const row = await runInDurableObject(registryStub(env), (_i, state) =>
      state.storage.sql.exec<{ delete_at: number }>("SELECT delete_at FROM drawings WHERE id = ?", id).one(),
    );
    expect(row.delete_at).toBe(now);
    expect((await organizerStub(env, email).listDrawings()).map((d) => d.id)).toEqual([id]);
    await runInDurableObject(registryStub(env), (_i, state) => {
      state.storage.sql.exec("DELETE FROM drawings WHERE id = ?", id);
    });
  });

  it("a create the Drawing object refuses leaves no index entry and no registry entry", async () => {
    // A real refusal with no stub: Access and the organizer list accept this address, but the
    // Drawing object refuses an organizer address without a dot in its domain.
    const email = await named(`${crypto.randomUUID()}@example`);
    const res = await call(email, "/organizer/drawings", { fields: drawingFields({ name: "Refused drawing" }) });
    expect(res.status).toBe(400);
    expect(fieldError(await res.text(), "form")).toContain("could not be created, so nothing was saved");
    expect(await organizerStub(env, email).listDrawings()).toEqual([]);
    expect(await registryRowsFor(email)).toBe(0);
  });

  it("a refused create whose rollback was only marked due does not say nothing was saved (review B2)", async () => {
    const email = await named(`${crypto.randomUUID()}@example`);
    // A real fault, no mock: the registry cannot delete this organizer's row, so the confirmation fails.
    await onRegistry(
      `CREATE TRIGGER keep_row BEFORE DELETE ON drawings WHEN OLD.organizer = '${email}' BEGIN SELECT RAISE(ABORT, 'test fault'); END`,
    );
    try {
      const before = Date.now();
      const res = await call(email, "/organizer/drawings", { fields: drawingFields({ name: "Refused drawing" }) });
      expect(res.status).toBe(400);
      const message = fieldError(await res.text(), "form");
      expect(message).not.toContain("nothing was saved");
      expect(message).toContain("it will be deleted automatically within a day");
      const rows = await registryEntriesFor(email);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.delete_at).toBeLessThanOrEqual(Date.now());
      expect(rows[0]!.delete_at).toBeGreaterThanOrEqual(before);
    } finally {
      await onRegistry("DROP TRIGGER keep_row");
      await onRegistry(`DELETE FROM drawings WHERE organizer = '${email}'`);
    }
  });

  it("the message after a rollback claims only what the rollback did (review B1, B2)", () => {
    const next = "Submit the form again.";
    expect(notCreatedMessage("undone", next)).toBe("The drawing could not be created, so nothing was saved. Submit the form again.");
    expect(notCreatedMessage("due", next)).toBe(
      "The drawing could not be created. If it shows in your drawings list, it will be deleted automatically within a day. Submit the form again.",
    );
    const failed = notCreatedMessage("failed", next);
    expect(failed).not.toContain("nothing was saved");
    expect(failed).not.toContain("within a day");
    expect(failed).toBe(
      "The drawing could not be created. If it shows in your drawings list, it will be deleted automatically. Submit the form again.",
    );
  });

  it("rollBackCreate reports failed when the entry can be neither confirmed nor marked due (review B1)", async () => {
    const email = freshOrganizer();
    const id = await registeredNeverCreated(email, "Doomed");
    // A NULL organizer makes the confirmation fail, and a non-integer time makes markDueNow refuse.
    await onRegistry(`UPDATE drawings SET organizer = NULL WHERE id = '${id}'`);
    try {
      expect(await rollBackCreate(env, id, Number.NaN)).toBe("failed");
    } finally {
      await onRegistry(`DELETE FROM drawings WHERE id = '${id}'`);
    }
  });

});

describe("the dashboard", () => {
  it("lists drawings with created and deletion dates, and hides one past its delete_at (Task 9 M2)", async () => {
    const email = await named(freshOrganizer());
    const id = await created(email, { name: "Live drawing" });
    const now = Date.now();
    await organizerStub(env, email).reserveDrawing(
      { id: env.DRAWING.newUniqueId().toString(), name: "Expired drawing", createdAt: now - 91 * DAY_MS, deleteAt: now - DAY_MS },
      DEFAULT_CAPS,
    );
    const html = await text(email, "/organizer");
    expect(html).toContain("Live drawing");
    expect(html).toContain(`href="/organizer/drawings/${id}"`);
    expect(html).not.toContain("Expired drawing");
    const [entry] = (await organizerStub(env, email).listDrawings()).filter((d) => d.id === id);
    expect(html).toContain(`datetime="${new Date(entry!.createdAt).toISOString().slice(0, 10)}"`);
    expect(html).toContain(`datetime="${new Date(entry!.deleteAt).toISOString().slice(0, 10)}"`);
  });
});

describe("the drawing page", () => {
  it("shows Private mode wording, participants, and a Draw form with a hidden key", async () => {
    const email = await named(freshOrganizer());
    const id = await created(email);
    const html = await text(email, `/organizer/drawings/${id}`);
    expect(html).toContain("Assignments are hidden from you in this drawing.");
    expect(html).toContain(`action="/organizer/drawings/${id}/draw"`);
    expect(hidden(html, "key")).toMatch(/^[0-9a-f-]{36}$/);
    // A fresh key per render (review M10, K2).
    expect(hidden(await text(email, `/organizer/drawings/${id}`), "key")).not.toBe(hidden(html, "key"));
    expect(html).toContain("Not sent yet");
    expect(html).toContain("Delete now");
    expect(html).not.toContain(`action="/organizer/drawings/${id}/resend"`);
  });

  it("draws once: the same key again does not draw twice, and resend controls appear", async () => {
    const email = await named(freshOrganizer());
    const id = await created(email);
    const key = hidden(await text(email, `/organizer/drawings/${id}`), "key");
    const first = await call(email, `/organizer/drawings/${id}/draw`, { fields: { key } });
    expect(first.status).toBe(303);
    expect(first.headers.get("Location")).toBe(`/organizer/drawings/${id}`);
    const again = await call(email, `/organizer/drawings/${id}/draw`, { fields: { key } });
    expect(again.status).toBe(303);
    const version = await runInDurableObject(drawingStub(env, id)!, (_i, state) =>
      state.storage.sql.exec<{ version: number }>("SELECT version FROM meta").one().version,
    );
    expect(version).toBe(1);

    const html = await text(email, `/organizer/drawings/${id}`);
    expect(html).not.toContain(`action="/organizer/drawings/${id}/draw"`);
    expect(html).toContain(`action="/organizer/drawings/${id}/resend"`);
    expect(html).toContain('name="target" value="failed"');
    expect(html).toContain("Resend all failed or uncertain");
    for (const p of [1, 2, 3]) expect(html).toContain(`name="target" value="${p}"`);
  });

  it("a draw the exclusions make impossible says so, points to recreating it, and promises no retry", async () => {
    const email = await named(freshOrganizer());
    // Three people in one chain always link Alderney and Bramwell, so excluding them is impossible.
    const id = await created(email, { exclusions: [["Alderney Quist", "Bramwell Ostrander (cousin)"]] });
    const key = hidden(await text(email, `/organizer/drawings/${id}`), "key");
    const res = await call(email, `/organizer/drawings/${id}/draw`, { fields: { key } });
    expect(res.status).toBe(409);
    const html = await res.text();
    expect(html).toContain("The exclusions make a draw impossible");
    expect(html).toContain("Delete this drawing and create it again");
    expect(html).not.toMatch(/try again/i);
    expect((await ownerView(email, id)).drawn).toBe(false);
  });

  it("resends to one participant and to everyone failed or uncertain", async () => {
    const email = await named(freshOrganizer());
    const id = await created(email);
    const key = hidden(await text(email, `/organizer/drawings/${id}`), "key");
    await call(email, `/organizer/drawings/${id}/draw`, { fields: { key } });
    const one = await call(email, `/organizer/drawings/${id}/resend`, { fields: { target: "2" } });
    expect(one.status).toBe(200);
    expect(await one.text()).toContain("Bramwell Ostrander (cousin)");
    const all = await call(email, `/organizer/drawings/${id}/resend`, { fields: { target: "failed" } });
    expect(all.status).toBe(200);
    const bad = await call(email, `/organizer/drawings/${id}/resend`, { fields: { target: "nobody" } });
    expect(bad.status).toBe(404);
  });

  it("renders the confirmation-email summary in plain words", async () => {
    const email = await named(freshOrganizer());
    const id = await created(email);
    const key = hidden(await text(email, `/organizer/drawings/${id}`), "key");
    await call(email, `/organizer/drawings/${id}/draw`, { fields: { key } });
    const html = await text(email, `/organizer/drawings/${id}`);
    expect(html).toContain("No confirmation email has been sent to you yet.");
    expect(html).not.toMatch(/all sent/i);
  });

  it("Delete now asks for confirmation first, then deletes", async () => {
    const email = await named(freshOrganizer());
    const id = await created(email);
    const ask = await call(email, `/organizer/drawings/${id}/delete`, { fields: {} });
    expect(ask.status).toBe(200);
    const confirmPage = await ask.text();
    expect(confirmPage).toContain('name="confirm" value="yes"');
    expect((await ownerView(email, id)).name).toBe("Winter exchange");

    const done = await call(email, `/organizer/drawings/${id}/delete`, { fields: { confirm: "yes" } });
    expect(done.status).toBe(303);
    expect(done.headers.get("Location")).toBe("/organizer");
    expect((await call(email, `/organizer/drawings/${id}`)).status).toBe(404);
    expect(await text(email, "/organizer")).not.toContain("Winter exchange");
  });

  it("Delete now of a drawing with no registry row also drops it from the dashboard (review I1, probe A2)", async () => {
    const email = await named(freshOrganizer());
    // A create that stopped between create and registration: indexed and created, not registered.
    const id = env.DRAWING.newUniqueId().toString();
    const now = Date.now();
    expect(
      await organizerStub(env, email).reserveDrawing(
        { id, name: "Orphan drawing", createdAt: now, deleteAt: now + 90 * DAY_MS },
        DEFAULT_CAPS,
      ),
    ).toEqual({ ok: true });
    expect(
      await drawingStub(env, id)!.create({
        draft: {
          name: "Orphan drawing",
          mode: "private",
          allowMutual: true,
          exchangeDate: null,
          budget: null,
          participants: THREE.map((p) => ({ name: p.name, label: null, email: p.email })),
          exclusions: [],
        },
        organizer: email,
        organizerName: "Pat",
        caps: DEFAULT_CAPS,
        now,
      }),
    ).toEqual({ ok: true });
    expect(await text(email, "/organizer")).toContain("Orphan drawing");

    const done = await call(email, `/organizer/drawings/${id}/delete`, { fields: { confirm: "yes" } });
    expect(done.status).toBe(303);
    expect(await text(email, "/organizer")).not.toContain("Orphan drawing");
    expect(await organizerStub(env, email).listDrawings()).toEqual([]);
  });

  it("Delete now of an entry that was registered but never created removes it from the dashboard (review I1, residual 2)", async () => {
    const email = await named(freshOrganizer());
    const id = await registeredNeverCreated(email, "Never created");
    try {
      expect(await text(email, "/organizer")).toContain("Never created");

      const ask = await call(email, `/organizer/drawings/${id}/delete`, { fields: {} });
      expect(ask.status).toBe(200);
      const confirmPage = await ask.text();
      expect(confirmPage).toContain("Never created");
      expect(confirmPage).toContain('name="confirm" value="yes"');

      const before = Date.now();
      const done = await call(email, `/organizer/drawings/${id}/delete`, { fields: { confirm: "yes" } });
      expect(done.status).toBe(303);
      expect(done.headers.get("Location")).toBe("/organizer");
      expect(await text(email, "/organizer")).not.toContain("Never created");
      expect(await organizerStub(env, email).listDrawings()).toEqual([]);
      // The registry entry is due, so its alarm purges anything a late create wrote and confirms it.
      const rows = await registryEntriesFor(email);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.delete_at).toBeLessThanOrEqual(Date.now());
      expect(rows[0]!.delete_at).toBeGreaterThanOrEqual(before);
    } finally {
      await onRegistry(`DELETE FROM drawings WHERE organizer = '${email}'`);
    }
  });

  it("the drawing page of an entry that was never created says so and offers Delete now (review I1, residual 2)", async () => {
    const email = await named(freshOrganizer());
    const id = await registeredNeverCreated(email, "Never created");
    try {
      const res = await call(email, `/organizer/drawings/${id}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("X-Robots-Tag")).toBe("noindex");
      const html = await res.text();
      expect(html).toContain("Never created");
      expect(html).toContain("could not be created");
      expect(html).toContain(`action="/organizer/drawings/${id}/delete"`);
      expect(html).not.toContain(`action="/organizer/drawings/${id}/draw"`);
    } finally {
      await onRegistry(`DELETE FROM drawings WHERE organizer = '${email}'`);
    }
  });

  it("the drawing page of an id outside the caller's own index is the same 404 as an unknown id (review I1, residual 2)", async () => {
    const owner = await named(freshOrganizer());
    const id = await registeredNeverCreated(owner, "Never created");
    const other = await named(freshOrganizer());
    await named(ADMIN, "Admin Organizer");
    const snapshot = async (email: string, path: string) => {
      const res = await call(email, path);
      return { status: res.status, headers: [...res.headers], body: await res.text() };
    };
    try {
      for (const email of [other, ADMIN]) {
        const unknown = await snapshot(email, `/organizer/drawings/${env.DRAWING.newUniqueId().toString()}`);
        expect(unknown.status).toBe(404);
        expect(await snapshot(email, `/organizer/drawings/${id}`)).toEqual(unknown);
      }
      // An own entry past its delete_at is not a create that failed: it keeps the 404.
      const now = Date.now();
      const expired = env.DRAWING.newUniqueId().toString();
      await runInDurableObject(organizerStub(env, owner), (_i, state) => {
        state.storage.sql.exec(
          "INSERT INTO drawings (id, name, created_at, delete_at) VALUES (?, 'Expired', ?, ?)",
          expired,
          now - 91 * DAY_MS,
          now - DAY_MS,
        );
      });
      const unknown = await snapshot(owner, `/organizer/drawings/${env.DRAWING.newUniqueId().toString()}`);
      expect(await snapshot(owner, `/organizer/drawings/${expired}`)).toEqual(unknown);
    } finally {
      await onRegistry(`DELETE FROM drawings WHERE organizer = '${owner}'`);
    }
  });

  it("another organizer cannot delete an entry that was registered but never created (review I1, residual 2)", async () => {
    const owner = await named(freshOrganizer());
    const id = await registeredNeverCreated(owner, "Never created");
    const other = await named(freshOrganizer());
    try {
      const [before] = await registryEntriesFor(owner);
      expect((await call(other, `/organizer/drawings/${id}/delete`, { fields: {} })).status).toBe(404);
      expect((await call(other, `/organizer/drawings/${id}/delete`, { fields: { confirm: "yes" } })).status).toBe(404);
      expect((await organizerStub(env, owner).listDrawings()).map((d) => d.id)).toEqual([id]);
      expect(await registryEntriesFor(owner)).toEqual([before]);
    } finally {
      await onRegistry(`DELETE FROM drawings WHERE organizer = '${owner}'`);
    }
  });

  it("another organizer gets 404 for the page and every action", async () => {
    const owner = await named(freshOrganizer());
    const id = await created(owner);
    const other = await named(freshOrganizer());
    expect((await call(other, `/organizer/drawings/${id}`)).status).toBe(404);
    for (const action of ["draw", "resend", "delete"]) {
      const res = await call(other, `/organizer/drawings/${id}/${action}`, {
        fields: { key: "k", target: "1", confirm: "yes" },
      });
      expect(res.status).toBe(404);
    }
    expect((await ownerView(owner, id)).drawn).toBe(false);
  });

  it("an unknown or malformed drawing id is 404", async () => {
    const email = await named(freshOrganizer());
    expect((await call(email, `/organizer/drawings/${env.DRAWING.newUniqueId().toString()}`)).status).toBe(404);
    expect((await call(email, `/organizer/drawings/${"0".repeat(64)}`)).status).toBe(404);
    expect((await call(email, "/organizer/drawings/not-an-id")).status).toBe(404);
  });
});

describe("the admin (Ruling O)", () => {
  it("sees only the name, dates and Delete now on another organizer's drawing", async () => {
    const owner = await named(freshOrganizer());
    const id = await created(owner);
    const html = await text(ADMIN, `/organizer/drawings/${id}`);
    expect(html).toContain("Winter exchange");
    expect(html).toContain("Delete now");
    expect(html).toContain("<time");
    for (const p of THREE) {
      expect(html).not.toContain(p.name);
      expect(html).not.toContain(p.email);
    }
    expect(html).not.toContain(owner);
    expect(html).not.toContain(`/organizer/drawings/${id}/draw`);
    expect(html).not.toContain(`/organizer/drawings/${id}/resend`);
    expect(html).not.toMatch(/Not sent yet|Resend/);
  });

  it("cannot draw another organizer's drawing", async () => {
    const owner = await named(freshOrganizer());
    const id = await created(owner);
    const res = await call(ADMIN, `/organizer/drawings/${id}/draw`, { fields: { key: crypto.randomUUID() } });
    expect(res.status).toBe(404);
    const body = await res.text();
    for (const p of THREE) {
      expect(body).not.toContain(p.name);
      expect(body).not.toContain(p.email);
    }
    expect((await ownerView(owner, id)).drawn).toBe(false);
    expect(await sendRows(id)).toBe(0);
  });

  it("cannot resend on another organizer's drawn drawing, and sees nothing of it (review I1)", async () => {
    const owner = await named(freshOrganizer());
    const id = await created(owner);
    await drawnByForm(owner, id);
    const before = await sendRows(id);
    expect(before).toBeGreaterThan(0);
    for (const target of ["1", "failed"]) {
      const res = await call(ADMIN, `/organizer/drawings/${id}/resend`, { fields: { target } });
      expect(res.status).toBe(404);
      const body = await res.text();
      for (const p of THREE) {
        expect(body).not.toContain(p.name);
        expect(body).not.toContain(p.email);
      }
    }
    expect(await sendRows(id)).toBe(before);
  });

  it("can delete another organizer's drawing", async () => {
    const owner = await named(freshOrganizer());
    const id = await created(owner);
    const done = await call(ADMIN, `/organizer/drawings/${id}/delete`, { fields: { confirm: "yes" } });
    expect(done.status).toBe(303);
    expect((await drawingStub(env, id)!.organizerView({ email: owner, isAdmin: false })).kind).toBe("not_found");
  });

  it("sees the full view of a drawing the admin organizes", async () => {
    await named(ADMIN, "Admin Organizer");
    const id = await created(ADMIN, { name: "Admin's own" });
    const html = await text(ADMIN, `/organizer/drawings/${id}`);
    expect(html).toContain("alderney@example.com");
    expect(html).toContain(`action="/organizer/drawings/${id}/draw"`);
  });
});

describe("routes that only accept a form submission", () => {
  it("refuse a GET with 403 and change nothing", async () => {
    const email = await named(freshOrganizer());
    const id = await created(email);
    await call(email, "/organizer/people", { fields: { name: "Marisol Fenwick", email: "marisol@example.com" } });
    const [person] = await organizerStub(env, email).listPeople();
    const paths = [
      "/organizer/drawings",
      `/organizer/drawings/${id}/draw`,
      `/organizer/drawings/${id}/resend`,
      `/organizer/drawings/${id}/delete`,
      `/organizer/people/${person!.id}/delete`,
    ];
    for (const path of paths) {
      for (const method of ["GET", "HEAD"]) {
        const res = await call(email, path, { method });
        expect(res.status).toBe(403);
        await res.arrayBuffer();
      }
    }
    const view = await ownerView(email, id);
    expect(view.drawn).toBe(false);
    expect(await organizerStub(env, email).listDrawings()).toHaveLength(1);
    expect(await organizerStub(env, email).listPeople()).toHaveLength(1);
  });
});

describe("every page", () => {
  it("has no inline script, inline style or event-handler attribute (CSP script-src/style-src 'self')", async () => {
    const email = await named(freshOrganizer());
    await call(email, "/organizer/people", { fields: { name: "Marisol Fenwick", email: "marisol@example.com" } });
    const id = await created(email);
    const other = await created(await named(freshOrganizer()));
    const pages: string[] = [];
    for (const path of ["/", "/privacy", "/m"]) pages.push(await (await exports.default.fetch(`${ORIGIN}${path}`)).text());
    for (const path of ["/organizer", "/organizer/profile", "/organizer/people", "/organizer/drawings/new", `/organizer/drawings/${id}`]) {
      pages.push(await text(email, path));
    }
    pages.push(await text(ADMIN, `/organizer/drawings/${other}`));
    pages.push(await (await call(email, `/organizer/drawings/${id}/delete`, { fields: {} })).text());
    pages.push(await (await call(email, "/organizer/drawings", { fields: drawingFields({ name: "" }) })).text());
    pages.push(await (await call(email, "/organizer/no-such-page")).text());
    for (const html of pages) {
      expect(html).toContain('<link rel="stylesheet" href="/style.css">');
      expect(html).toContain('href="#main"');
      expect(html).toContain('<main class="sheet" id="main">');
      expect(html).not.toMatch(/<style/i);
      expect(html).not.toMatch(/\sstyle\s*=/i);
      expect(html).not.toMatch(/<script(?![^>]*\ssrc="\/match\.js")[^>]*>/i);
      expect(html).not.toMatch(/\son[a-z]+\s*=/i);
      expect(html).not.toMatch(/https?:\/\//i);
    }
  });
});

describe("every POST route refuses a missing token or a foreign Origin (review M1)", () => {
  it("answers 403 and changes nothing", async () => {
    const email = await named(freshOrganizer(), "Unchanged Name");
    await call(email, "/organizer/people", { fields: { name: "Marisol Fenwick", email: "marisol@example.com" } });
    const [person] = await organizerStub(env, email).listPeople();
    const undrawn = await created(email, { name: "Undrawn" });
    const drawn = await created(email, { name: "Drawn" });
    await drawnByForm(email, drawn);
    const sendsBefore = await sendRows(drawn);

    const routes: Array<[string, Record<string, string> | Array<[string, string]>]> = [
      ["/organizer/profile", { displayName: "Changed Name" }],
      ["/organizer/people", { name: "Intruder", email: "intruder@example.com" }],
      ["/organizer/drawings", drawingFields({ name: "Forged" })],
      [`/organizer/people/${person!.id}/delete`, {}],
      [`/organizer/drawings/${undrawn}/draw`, { key: crypto.randomUUID() }],
      [`/organizer/drawings/${drawn}/resend`, { target: "failed" }],
      [`/organizer/drawings/${drawn}/resend`, { target: "1" }],
      [`/organizer/drawings/${undrawn}/delete`, { confirm: "yes" }],
    ];
    let checked = 0;
    for (const [path, fields] of routes) {
      for (const opts of [{ noCsrf: true }, { origin: "https://evil.example.com" }]) {
        const res = await call(email, path, { fields, ...opts });
        expect(res.status, `${path} ${JSON.stringify(opts)}`).toBe(403);
        await res.arrayBuffer();
        checked += 1;
      }
    }
    expect(checked).toBe(routes.length * 2);

    const org = organizerStub(env, email);
    expect(await org.getProfile()).toEqual({ displayName: "Unchanged Name" });
    expect((await org.listPeople()).map((p) => p.name)).toEqual(["Marisol Fenwick"]);
    expect((await org.listDrawings()).map((d) => d.name).sort()).toEqual(["Drawn", "Undrawn"]);
    expect((await ownerView(email, undrawn)).drawn).toBe(false);
    expect(await sendRows(drawn)).toBe(sendsBefore);
  });
});

describe("escaping every free-text field (review M2)", () => {
  const HOSTILE = `<"'&>`;
  const ESCAPED = "&lt;&quot;&#39;&amp;&gt;";

  it("escapeHtml escapes all five characters", () => {
    expect(escapeHtml(`a<b>c"d'e&f`)).toBe("a&lt;b&gt;c&quot;d&#39;e&amp;f");
    expect(escapeHtml(HOSTILE)).toBe(ESCAPED);
  });

  it("every page that shows a free-text value shows it escaped", async () => {
    const email = await named(freshOrganizer(), `Pat ${HOSTILE}`);
    await call(email, "/organizer/people", { fields: { name: `Saved ${HOSTILE}`, email: "saved@example.com" } });
    const [person] = await organizerStub(env, email).listPeople();
    const people = [
      { name: `Inline ${HOSTILE}`, label: `label ${HOSTILE}`, email: "inline@example.com" },
      { name: "Plain Person", email: "plain@example.com" },
    ];
    const saved: Array<[string, string]> = [["saved", String(person!.id)], [`saved-${person!.id}-label`, `tag ${HOSTILE}`]];
    const id = await created(email, { name: `Drawing ${HOSTILE}`, budget: `$ ${HOSTILE}`, people, extra: saved });

    const pages: Array<[string, string]> = [];
    const add = async (label: string, res: Response | Promise<Response>) => pages.push([label, await (await res).text()]);
    await add("dashboard", call(email, "/organizer"));
    await add("profile", call(email, "/organizer/profile"));
    await add("people", call(email, "/organizer/people"));
    await add("new form", call(email, "/organizer/drawings/new"));
    await add("drawing, undrawn", call(email, `/organizer/drawings/${id}`));
    await add("delete confirm", call(email, `/organizer/drawings/${id}/delete`, { fields: {} }));
    await add("admin page", call(ADMIN, `/organizer/drawings/${id}`));
    await add(
      "form re-render",
      call(email, "/organizer/drawings", {
        fields: drawingFields({
          name: `Drawing ${HOSTILE}`,
          budget: `$ ${HOSTILE}`,
          people: [...people, { name: "", email: "nameless@example.com" }],
          extra: saved,
        }),
      }),
    );
    await drawnByForm(email, id);
    await add("drawing, drawn", call(email, `/organizer/drawings/${id}`));
    await add("resend notice", call(email, `/organizer/drawings/${id}/resend`, { fields: { target: "1" } }));

    for (const [label, html] of pages) {
      expect(html, label).not.toContain(HOSTILE);
      expect(html, label).toContain(ESCAPED);
    }
    const all = pages.map(([, html]) => html).join("\n");
    for (const value of [`Pat ${ESCAPED}`, `Saved ${ESCAPED}`, `tag ${ESCAPED}`, `Drawing ${ESCAPED}`, `$ ${ESCAPED}`, `Inline ${ESCAPED}`, `label ${ESCAPED}`]) {
      expect(all).toContain(value);
    }
    // The participant's Resend button names them, escaped.
    expect(pages.find(([l]) => l === "drawing, drawn")![1]).toContain(`aria-label="Resend to Inline ${ESCAPED} (label ${ESCAPED})"`);
  });
});

describe("failure wording (review M5)", () => {
  it.each([
    ["E_DAILY_LIMIT_EXCEEDED", "the daily sending limit was reached; resend later"],
    ["E_RECIPIENT_SUPPRESSED", "this address is suppressed and cannot receive email"],
    // Review M4: a configuration fault is not the organizer's daily limit.
    ["E_CONFIG", "the email settings of this app are incomplete; tell the person who runs it"],
  ])("%s is explained in plain words", async (code, words) => {
    const email = await named(freshOrganizer());
    const id = await created(email);
    await drawnByForm(email, id);
    // Test setup: record the outcome the alarm would record for this provider code.
    await runInDurableObject(drawingStub(env, id)!, (_i, state) => {
      state.storage.sql.exec(
        "UPDATE sends SET state = 'failed', code = ?, token = NULL WHERE kind = 'santa' AND participant = 1",
        code,
      );
    });
    const html = await text(email, `/organizer/drawings/${id}`);
    expect(html).toContain(words);
    expect(html).not.toContain(code);
  });
});

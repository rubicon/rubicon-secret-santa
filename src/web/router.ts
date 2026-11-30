// SPDX-License-Identifier: AGPL-3.0-only
import { verifyAccessToken } from "../auth/access-jwt";
import { authorizeOrganizer, type Caller } from "../core/authz";
import type { Caps } from "../core/caps";
import { hashToken, parseMatchFragment } from "../core/token";
import { MAX_NAME_LENGTH, validateDraft } from "../core/validate";
import { parseConfig } from "../env";
import { RETENTION_MS, drawingStub, type CreateResult, type OrganizerView } from "../objects/drawing";
import { organizerStub, type DrawingIndexEntry, type ReserveDrawingResult } from "../objects/organizer";
import { registryStub } from "../objects/registry";
import { htmlResponse } from "./html";
import * as pages from "./pages";
import { checkStateChange, csrfToken, withSecurityHeaders, type ResponseKind } from "./security";

const JSON_TYPE = { "Content-Type": "application/json" };

/** A request body larger than this many bytes cannot be a match fragment. */
const MAX_API_BODY = 1024;

/** A drawing id as `DurableObjectId.toString()` writes it. */
const DRAWING_ID = "[0-9a-f]{64}";
const DRAWING_PAGE = new RegExp(`^/organizer/drawings/(${DRAWING_ID})$`);
const DRAWING_ACTION = new RegExp(`^/organizer/drawings/(${DRAWING_ID})/(draw|resend|delete)$`);
const PERSON_DELETE = /^\/organizer\/people\/(\d{1,15})\/delete$/;

function json(value: unknown, status: number): Response {
  return new Response(JSON.stringify(value), { status, headers: JSON_TYPE });
}

function redirect(path: string): Response {
  return new Response(null, { status: 303, headers: { Location: path } });
}

/** The configured display name. Read without parseConfig, so error pages render with a broken config. */
function appNameOf(env: Env): string {
  const name = typeof env?.APP_NAME === "string" ? env.APP_NAME.trim() : "";
  return name.length > 0 ? name : "Secret Santa";
}

const notFound = (env: Env): Response => htmlResponse(pages.notFoundPage(appNameOf(env)), 404);
const forbidden = (env: Env): Response => htmlResponse(pages.forbiddenPage(appNameOf(env)), 403);

/** Every failure of the match API, whatever the cause, is this exact response (spec section 8). */
const matchNotFound = (): Response => json({ error: "not_found" }, 404);

function isOrganizerPath(path: string): boolean {
  return path === "/organizer" || path.startsWith("/organizer/");
}

/**
 * The organizer checks of spec section 12: an Access token that passes in-Worker validation, and
 * an email on the organizer list. Any failure, including a thrown error, is a refusal.
 */
async function signedInOrganizer(req: Request, env: Env): Promise<Caller | null> {
  try {
    const jwt = req.headers.get("Cf-Access-Jwt-Assertion");
    if (jwt === null || jwt.length === 0) return null;
    const config = parseConfig(env);
    const identity = await verifyAccessToken(jwt, {
      teamDomain: config.teamDomain,
      aud: config.aud,
      now: Math.floor(Date.now() / 1000),
    });
    return authorizeOrganizer(identity?.email ?? null, config);
  } catch {
    return null;
  }
}

interface OrganizerContext {
  env: Env;
  caller: Caller;
  appName: string;
  /** The form token for every form on the page. */
  csrf: string;
}

function field(fd: FormData, key: string): string {
  const value = fd.get(key);
  return typeof value === "string" ? value : "";
}

/** The signed-in organizer acting only as an organizer: admin powers are not used. */
function asOrganizer(caller: Caller): Caller {
  return { email: caller.email, isAdmin: false };
}

async function organizer(req: Request, env: Env, path: string): Promise<Response> {
  const caller = await signedInOrganizer(req, env);
  if (caller === null) return forbidden(env);
  const read = req.method === "GET" || req.method === "HEAD";
  let fd: FormData | null = null;
  if (!read) {
    // Every organizer request that is not a read must be a same-origin POST with the form token.
    let allowed = false;
    try {
      allowed = await checkStateChange(req, parseConfig(env).origin, env.CSRF_SECRET, caller.email);
    } catch {
      allowed = false;
    }
    if (!allowed) return forbidden(env);
    fd = await req.formData();
  }
  let csrf = "";
  try {
    csrf = await csrfToken(env.CSRF_SECRET, caller.email);
  } catch {
    // No usable secret: the forms render, and checkStateChange refuses every submission.
  }
  const ctx: OrganizerContext = { env, caller, appName: appNameOf(env), csrf };

  switch (path) {
    case "/organizer":
      return read ? dashboard(ctx) : notFound(env);
    case "/organizer/profile":
      return fd === null ? profile(ctx) : saveProfile(ctx, fd);
    case "/organizer/people":
      return fd === null ? people(ctx) : addPerson(ctx, fd);
    case "/organizer/drawings/new":
      return read ? newDrawing(ctx) : notFound(env);
    case "/organizer/drawings":
      // A route that only accepts a form submission refuses a read, as Task 13 refuses a state
      // change sent with the wrong method.
      return fd === null ? forbidden(env) : createDrawing(ctx, fd);
  }
  const person = PERSON_DELETE.exec(path);
  if (person !== null) {
    if (fd === null) return forbidden(env);
    await organizerStub(env, caller.email).removePerson(Number(person[1]));
    return redirect("/organizer/people");
  }
  const page = DRAWING_PAGE.exec(path);
  if (page !== null) return read ? drawingPage(ctx, page[1]!) : notFound(env);
  const action = DRAWING_ACTION.exec(path);
  if (action !== null) {
    if (fd === null) return forbidden(env);
    const id = action[1]!;
    if (action[2] === "draw") return draw(ctx, id, fd);
    if (action[2] === "resend") return resend(ctx, id, fd);
    return deleteDrawing(ctx, id, fd);
  }
  return notFound(env);
}

// ---------------------------------------------------------------------------------------------
// Profile, dashboard and saved people

async function dashboard(ctx: OrganizerContext): Promise<Response> {
  const org = organizerStub(ctx.env, ctx.caller.email);
  const [{ displayName }, drawings] = await Promise.all([org.getProfile(), org.listDrawings()]);
  // Task 9 M2: the index can hold an entry past its delete_at until the deletion is confirmed.
  const now = Date.now();
  return htmlResponse(
    pages.dashboardPage({
      appName: ctx.appName,
      csrf: ctx.csrf,
      displayName,
      drawings: drawings.filter((d) => d.deleteAt > now),
    }),
  );
}

async function profile(ctx: OrganizerContext): Promise<Response> {
  const { displayName } = await organizerStub(ctx.env, ctx.caller.email).getProfile();
  return htmlResponse(
    pages.profilePage({ appName: ctx.appName, csrf: ctx.csrf, value: displayName ?? "", errors: new Map() }),
  );
}

async function saveProfile(ctx: OrganizerContext, fd: FormData): Promise<Response> {
  const value = field(fd, "displayName");
  // Ruling G: setDisplayName returns a result rather than throwing.
  const result = await organizerStub(ctx.env, ctx.caller.email).setDisplayName(value);
  if (result.ok) return redirect("/organizer");
  return htmlResponse(
    pages.profilePage({
      appName: ctx.appName,
      csrf: ctx.csrf,
      value,
      errors: new Map([["displayName", result.error]]),
    }),
    400,
  );
}

async function people(ctx: OrganizerContext, values = { name: "", email: "" }, errors = new Map<string, string>()) {
  const list = await organizerStub(ctx.env, ctx.caller.email).listPeople();
  return htmlResponse(
    pages.peoplePage({ appName: ctx.appName, csrf: ctx.csrf, people: list, values, errors }),
    errors.size === 0 ? 200 : 400,
  );
}

async function addPerson(ctx: OrganizerContext, fd: FormData): Promise<Response> {
  const values = { name: field(fd, "name"), email: field(fd, "email") };
  const name = values.name.trim();
  // A saved person becomes a participant, whose name the create form limits the same way.
  if (name.length === 0) return people(ctx, values, new Map([["name", "Enter a name."]]));
  if (name.length > MAX_NAME_LENGTH) {
    return people(ctx, values, new Map([["name", `The name can be at most ${MAX_NAME_LENGTH} characters.`]]));
  }
  const { maxSavedPeople } = await registryStub(ctx.env).getCaps();
  const result = await organizerStub(ctx.env, ctx.caller.email).addPerson(name, values.email, maxSavedPeople);
  if (result.ok) return redirect("/organizer/people");
  // With the name checked above, every remaining refusal is about the email address or the list
  // cap; the page has no form-level message, so both show beside the email field.
  return people(ctx, values, new Map([["email", result.error]]));
}

// ---------------------------------------------------------------------------------------------
// Creating a drawing

async function newDrawing(ctx: OrganizerContext): Promise<Response> {
  const org = organizerStub(ctx.env, ctx.caller.email);
  const [{ displayName }, saved] = await Promise.all([org.getProfile(), org.listPeople()]);
  // The display name fills the emails' organizer name, so it is asked for first.
  if (displayName === null) return redirect("/organizer");
  return htmlResponse(
    pages.newDrawingPage({
      appName: ctx.appName,
      csrf: ctx.csrf,
      people: saved,
      form: pages.emptyDrawingForm(),
      errors: new Map(),
    }),
  );
}

function capMessage(error: "active_cap" | "daily_cap", caps: Caps): string {
  return error === "active_cap"
    ? `You already have ${caps.maxActiveDrawings} active drawings, the most allowed. Delete one before creating another.`
    : `You have created ${caps.maxDrawingsPerDay} drawings in the last 24 hours, the most allowed. You can create another once a day has passed since the earliest of them.`;
}

/** Mark a registry entry due now. False when the registry refused or could not be reached. */
async function markDue(env: Env, id: string, now: number): Promise<boolean> {
  try {
    return (await registryStub(env).markDueNow(id, now)).ok;
  } catch {
    return false;
  }
}

/**
 * How a rollback ended: "undone" when the purge and the confirmation both succeeded; "due" when
 * the entry was marked due instead, so the registry's next alarm cleans it up within a day;
 * "failed" when neither happened, so the entry keeps its delete_at (review B1).
 */
export type RollBack = "undone" | "due" | "failed";

/**
 * Undo a create that did not succeed, once its registry entry exists (Ruling G, review I1): purge
 * the drawing, then let the registry confirm the deletion, which removes the organizer's index
 * entry and then its own row. If any step fails, the entry is marked due, so the registry's next
 * alarm purges the drawing and confirms it.
 */
export async function rollBackCreate(env: Env, id: string, now: number): Promise<RollBack> {
  try {
    const stub = drawingStub(env, id);
    if (stub !== null) await stub.purge();
    if ((await registryStub(env).confirmDeleted(id)).ok) return "undone";
  } catch {
    // Left to the registry's alarm below.
  }
  return (await markDue(env, id, now)) ? "due" : "failed";
}

/** The form message for a create that was rolled back, true to how the rollback ended (B1, B2). */
export function notCreatedMessage(rollBack: RollBack, next: string): string {
  if (rollBack === "undone") return `The drawing could not be created, so nothing was saved. ${next}`;
  if (rollBack === "due") {
    return `The drawing could not be created. If it shows in your drawings list, it will be deleted automatically within a day. ${next}`;
  }
  return `The drawing could not be created. If it shows in your drawings list, it will be deleted automatically. ${next}`;
}

/**
 * The create flow (Ruling G and Task 10), reading every result: the form's own checks and
 * validateDraft; registerDrawing; reserveDrawing; create; then a 303 to the new drawing. The
 * registry entry is written before the index entry and before the drawing (review I1), so every
 * drawing, and every index entry, has a work-list row that ends it.
 */
async function createDrawing(ctx: OrganizerContext, fd: FormData): Promise<Response> {
  const { env, caller } = ctx;
  const org = organizerStub(env, caller.email);
  const [{ displayName }, saved, caps] = await Promise.all([
    org.getProfile(),
    org.listPeople(),
    registryStub(env).getCaps(),
  ]);
  if (displayName === null) return redirect("/organizer");

  const form = pages.parseDrawingForm(fd, saved);
  const render = (errors: pages.FieldErrors, status: number, shown = form): Response =>
    htmlResponse(
      pages.newDrawingPage({ appName: ctx.appName, csrf: ctx.csrf, people: saved, form: shown, errors }),
      status,
    );
  if (fd.get("more") !== null) return render(new Map(), 200, pages.withMoreRows(form));

  // One clock reading: delete_at is fixed here, checked against the exchange date, and passed to
  // every object that stores it.
  const now = Date.now();
  const deleteAt = now + RETENTION_MS;

  const built = pages.buildDraft(form, saved);
  const errors = built.errors;
  for (const e of validateDraft(built.draft, caps.maxParticipants, deleteAt)) {
    const key = built.keyOf(e.field);
    if (!errors.has(key)) errors.set(key, e.message);
  }
  if (errors.size > 0) return render(errors, 400);

  const id = env.DRAWING.newUniqueId().toString();
  const name = built.draft.name.trim();
  const formError = (message: string, status: number) => render(new Map([["form", message]]), status);

  // Ruling G: registered before the drawing exists, so it is never usable without a work-list row.
  // Registered before the index entry is reserved, too (review I1, residual 1), so no invocation
  // can stop with an index entry that no registry row will ever end.
  let registered = false;
  try {
    registered = (await registryStub(env).registerDrawing({ id, name, organizer: caller.email, createdAt: now, deleteAt })).ok;
  } catch {
    registered = false;
  }
  if (!registered) {
    // Nothing is reserved yet. A registration that threw after it committed is confirmed by the
    // registry's alarm at delete_at.
    return formError("The drawing could not be created, so nothing was saved. Submit the form again.", 500);
  }

  let reserved: ReserveDrawingResult;
  try {
    reserved = await org.reserveDrawing({ id, name, createdAt: now, deleteAt }, caps);
  } catch (e) {
    // The reservation may still commit after this error, so the registry entry is only marked due:
    // its alarm's confirmation then forgets an index entry that landed late.
    await markDue(env, id, now);
    throw e;
  }
  if (!reserved.ok) {
    // The refused reservation wrote nothing, and no drawing was created, so there is nothing to
    // purge: the registry entry is removed now, or marked due if that fails.
    let confirmed = false;
    try {
      confirmed = (await registryStub(env).confirmDeleted(id)).ok;
    } catch {
      confirmed = false;
    }
    if (!confirmed) await markDue(env, id, now);
    return formError(capMessage(reserved.error, caps), 400);
  }

  const stub = drawingStub(env, id)!;
  let created: CreateResult | null;
  try {
    created = await stub.create({ draft: built.draft, organizer: caller.email, organizerName: displayName, caps, now });
  } catch {
    // The call may have completed before it failed, so the drawing may exist.
    created = null;
  }
  if (created !== null && created.ok) return redirect(`/organizer/drawings/${id}`);

  // Ruling P: a create that threw is undone like a refused one. It is undrawn and has emailed no
  // one, so purging it is never worse than "not created". A refused create stored nothing, and the
  // purge writes nothing.
  const rollBack = await rollBackCreate(env, id, now);
  if (created !== null) return formError(notCreatedMessage(rollBack, "Check the details and submit the form again."), 400);
  return formError(notCreatedMessage(rollBack, "Submit the form again."), 500);
}

// ---------------------------------------------------------------------------------------------
// One drawing

type Loaded = { as: "organizer" | "admin"; view: OrganizerView } | null;

/**
 * The drawing as this caller may see it. The Drawing object itself decides: first as the caller's
 * own drawing; only if it is not, and the caller is the admin, with admin powers (Ruling O).
 */
async function loadDrawing(env: Env, caller: Caller, id: string): Promise<Loaded> {
  const stub = drawingStub(env, id);
  if (stub === null) return null;
  const own = await stub.organizerView(asOrganizer(caller));
  if (own.kind === "view") return { as: "organizer", view: own };
  if (!caller.isAdmin) return null;
  const any = await stub.organizerView(caller);
  return any.kind === "view" ? { as: "admin", view: any } : null;
}

function renderOwnView(ctx: OrganizerContext, id: string, view: OrganizerView, notice?: pages.Notice): string {
  // The draw's idempotency key is made when the page renders, so a double click or a retried
  // submission of this page carries the same key and never draws twice.
  return pages.drawingPage({ appName: ctx.appName, csrf: ctx.csrf, id, view, drawKey: crypto.randomUUID(), notice });
}

async function drawingPage(ctx: OrganizerContext, id: string): Promise<Response> {
  const loaded = await loadDrawing(ctx.env, ctx.caller, id);
  if (loaded === null) {
    // An entry in the caller's own index with no drawing behind it, and not yet past its delete_at
    // (which the dashboard hides): a create that stopped after registration (review I1, residual 2).
    const own = await ownIndexEntry(ctx, id);
    if (own === null || own.deleteAt <= Date.now()) return notFound(ctx.env);
    return htmlResponse(pages.notCreatedPage({ appName: ctx.appName, csrf: ctx.csrf, id, entry: own }));
  }
  if (loaded.as === "organizer") return htmlResponse(renderOwnView(ctx, id, loaded.view));
  // Ruling O: name, dates and Delete now only. The view has no created date; delete_at is fixed at
  // created_at + RETENTION_MS (Delete now changes only the registry's copy), so it is derived.
  return htmlResponse(
    pages.adminDrawingPage({
      appName: ctx.appName,
      csrf: ctx.csrf,
      id,
      name: loaded.view.name,
      createdAt: loaded.view.deleteAt - RETENTION_MS,
      deleteAt: loaded.view.deleteAt,
    }),
  );
}

/** Re-render the organizer's own drawing page with a message, or 404 when it is not theirs. */
async function ownViewWith(ctx: OrganizerContext, id: string, notice: pages.Notice, status: number): Promise<Response> {
  const view = await drawingStub(ctx.env, id)!.organizerView(asOrganizer(ctx.caller));
  if (view.kind !== "view") return notFound(ctx.env);
  return htmlResponse(renderOwnView(ctx, id, view, notice), status);
}

const IMPOSSIBLE =
  "The exclusions make a draw impossible: no assignment satisfies all of them, so nothing was drawn. Exclusions cannot be changed once a drawing exists. Delete this drawing and create it again with fewer exclusions.";
const UNDECIDED =
  "The draw stopped before it could find an assignment that fits these exclusions, so nothing was drawn. That does not prove a draw is impossible, but drawing again may stop the same way. Fewer exclusions make a draw far more likely to finish: delete this drawing and create it again with fewer of them.";
const BUSY =
  "Nothing was drawn: the drawing is busy with another change, or it has already been drawn. Reload the page to see where it stands.";

async function draw(ctx: OrganizerContext, id: string, fd: FormData): Promise<Response> {
  const stub = drawingStub(ctx.env, id);
  if (stub === null) return notFound(ctx.env);
  // Drawing is the organizer's alone: an admin who is not this drawing's organizer cannot draw it.
  const result = await stub.drawNames(asOrganizer(ctx.caller), field(fd, "key"));
  switch (result.kind) {
    case "drawn":
      return redirect(`/organizer/drawings/${id}`);
    case "not_found":
      return notFound(ctx.env);
    case "impossible":
      return ownViewWith(ctx, id, { tone: "problem", text: IMPOSSIBLE }, 409);
    case "undecided":
      return ownViewWith(ctx, id, { tone: "problem", text: UNDECIDED }, 409);
    default:
      return ownViewWith(ctx, id, { tone: "problem", text: BUSY }, 409);
  }
}

async function resend(ctx: OrganizerContext, id: string, fd: FormData): Promise<Response> {
  const raw = field(fd, "target");
  const everyone = raw === "failed";
  if (!everyone && !/^\d{1,9}$/.test(raw)) return notFound(ctx.env);
  const stub = drawingStub(ctx.env, id);
  if (stub === null) return notFound(ctx.env);
  const owner = asOrganizer(ctx.caller);
  const result = await stub.organizerResend(owner, everyone ? "failed_or_uncertain" : { participant: Number(raw) });
  if (result.kind === "not_found") return notFound(ctx.env);
  if (result.kind === "limited") {
    return ownViewWith(
      ctx,
      id,
      { tone: "problem", text: "Nothing was resent: the drawing is busy with another change. Reload the page in a moment." },
      409,
    );
  }
  const view = await stub.organizerView(owner);
  if (view.kind !== "view") return notFound(ctx.env);
  let text: string;
  if (everyone) {
    text =
      result.count === 0
        ? "No email had failed or was uncertain, so nothing was queued."
        : "A new email is queued for everyone whose email failed or is uncertain.";
  } else {
    const p = view.participants.find((x) => x.id === Number(raw));
    const who = p === undefined ? "this person" : p.label === null ? p.name : `${p.name} (${p.label})`;
    text = `A new email to ${who} is queued or already on its way. Their current link keeps working until it is sent.`;
  }
  return htmlResponse(renderOwnView(ctx, id, view, { tone: "ok", text }));
}

async function deleteDrawing(ctx: OrganizerContext, id: string, fd: FormData): Promise<Response> {
  if (field(fd, "confirm") !== "yes") {
    const loaded = await loadDrawing(ctx.env, ctx.caller, id);
    if (loaded !== null) {
      return htmlResponse(pages.deleteConfirmPage({ appName: ctx.appName, csrf: ctx.csrf, id, name: loaded.view.name }));
    }
    const own = await ownIndexEntry(ctx, id);
    if (own === null) return notFound(ctx.env);
    return htmlResponse(pages.deleteConfirmPage({ appName: ctx.appName, csrf: ctx.csrf, id, name: own.name }));
  }
  const stub = drawingStub(ctx.env, id);
  if (stub === null) return notFound(ctx.env);
  // Delete now: the organizer for their own drawings, the admin for any (spec section 11).
  const result = await stub.deleteNow(ctx.caller);
  if (result === "deleted") return redirect("/organizer");
  // No such drawing for this caller. An entry in the caller's own index with no drawing behind it
  // (a create that stopped after registration, review I1 residual 2) is forgotten here, and its
  // registry entry is marked due rather than removed, so the registry's alarm still purges anything
  // a create in flight writes later. The index is keyed by the caller's verified email, so this
  // never touches another organizer's entry.
  if ((await ownIndexEntry(ctx, id)) === null) return notFound(ctx.env);
  await organizerStub(ctx.env, ctx.caller.email).forgetDrawing(id);
  await markDue(ctx.env, id, Date.now());
  return redirect("/organizer");
}

/** The caller's own index entry for `id`, or null. */
async function ownIndexEntry(ctx: OrganizerContext, id: string): Promise<DrawingIndexEntry | null> {
  const drawings = await organizerStub(ctx.env, ctx.caller.email).listDrawings();
  return drawings.find((d) => d.id === id) ?? null;
}

// ---------------------------------------------------------------------------------------------
// The link-holder API

/**
 * The body as text, or null once it is over `limit` bytes (review M10). The API is unauthenticated,
 * so a declared Content-Length over the limit is refused before anything is read, and the read
 * itself stops at the limit, so a missing or false header cannot make it hold a large body.
 */
async function readCapped(req: Request, limit: number): Promise<string | null> {
  const declared = req.headers.get("Content-Length");
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > limit) return null;
  if (req.body === null) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

async function readFragment(req: Request): Promise<{ drawingId: string; token: string } | null> {
  const text = await readCapped(req, MAX_API_BODY);
  if (text === null) return null;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const fragment = (body as { fragment?: unknown }).fragment;
  if (typeof fragment !== "string") return null;
  return parseMatchFragment(fragment);
}

/**
 * The link-holder API (spec section 8). The fragment comes only in the body. A malformed body,
 * an unknown drawing, an unknown or voided token, and any error all get `matchNotFound()`; nothing
 * from the request is logged or echoed.
 */
async function matchApi(req: Request, env: Env, path: string): Promise<Response> {
  const lookup = path === "/api/match";
  const resend = path === "/api/match/resend";
  if (req.method !== "POST" || (!lookup && !resend)) return matchNotFound();
  try {
    if (resend && req.headers.get("Origin") !== parseConfig(env).origin) {
      // A resend sends an email, so it is a state change and must come from the app's own page.
      return json({ error: "forbidden" }, 403);
    }
    const parsed = await readFragment(req);
    if (parsed === null) return matchNotFound();
    const stub = drawingStub(env, parsed.drawingId);
    if (stub === null) return matchNotFound();
    const hash = await hashToken(parsed.token);
    if (lookup) {
      const result = await stub.lookupMatch(hash);
      if (result.kind !== "match") return matchNotFound();
      return json(
        {
          drawingName: result.drawingName,
          exchangeDate: result.exchangeDate,
          budget: result.budget,
          recipientName: result.recipientName,
        },
        200,
      );
    }
    const result = await stub.selfResend(hash, Date.now());
    switch (result.kind) {
      case "queued":
        return json({ status: "queued" }, 202);
      case "limited":
        return json({ error: "limited" }, 429);
      default:
        return matchNotFound();
    }
  } catch {
    return matchNotFound();
  }
}

async function publicRoute(req: Request, env: Env, path: string): Promise<Response> {
  if (req.method !== "GET" && req.method !== "HEAD") return notFound(env);
  if (path === "/") return htmlResponse(pages.homePage(appNameOf(env)));
  if (path === "/privacy") return htmlResponse(pages.privacyPage(appNameOf(env)));
  const asset = await env.ASSETS.fetch(req);
  if (asset.status === 404) return notFound(env);
  return asset;
}

async function dispatch(req: Request, env: Env, path: string, kind: ResponseKind): Promise<Response> {
  switch (kind) {
    case "organizer":
      return organizer(req, env, path);
    case "api":
      return matchApi(req, env, path);
    case "match":
      return req.method === "GET" || req.method === "HEAD"
        ? htmlResponse(pages.matchShell(appNameOf(env)))
        : notFound(env);
    default:
      return publicRoute(req, env, path);
  }
}

function kindOf(path: string): ResponseKind {
  if (isOrganizerPath(path)) return "organizer";
  if (path === "/api" || path.startsWith("/api/")) return "api";
  if (path === "/m") return "match";
  return "page";
}

/**
 * Route groups of spec section 12: public pages and static assets; the link-holder API; and the
 * organizer pages, each organizer request checked here even though Access also guards them at the
 * edge. Every response carries the security headers, including the generic 500 for an error that
 * escapes a handler.
 */
export async function route(req: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
  const path = new URL(req.url).pathname;
  const kind = kindOf(path);
  let res: Response;
  try {
    res = await dispatch(req, env, path, kind);
  } catch {
    res = htmlResponse(pages.errorPage(appNameOf(env)), 500);
  }
  return withSecurityHeaders(res, kind);
}

// SPDX-License-Identifier: AGPL-3.0-only
import { verifyAccessToken } from "../auth/access-jwt";
import { authorizeOrganizer, type Caller } from "../core/authz";
import { hashToken, parseMatchFragment } from "../core/token";
import { parseConfig } from "../env";
import { drawingStub } from "../objects/drawing";
import { checkStateChange, withSecurityHeaders, type ResponseKind } from "./security";

const HTML = { "Content-Type": "text/html; charset=utf-8" };
const JSON_TYPE = { "Content-Type": "application/json" };

/** A request body larger than this cannot be a match fragment. */
const MAX_API_BODY = 1024;

function html(body: string, status = 200): Response {
  return new Response(`<!doctype html>\n<html lang="en">\n<meta charset="utf-8">\n${body}\n</html>\n`, {
    status,
    headers: HTML,
  });
}

function json(value: unknown, status: number): Response {
  return new Response(JSON.stringify(value), { status, headers: JSON_TYPE });
}

const notFoundPage = (): Response => html("<title>Not found</title>\n<h1>Not found</h1>", 404);

/** Any unexpected error. It carries no detail of the error or the request. */
const errorPage = (): Response =>
  html("<title>Something went wrong</title>\n<h1>Something went wrong</h1>\n<p>Please try again later.</p>", 500);

/** The one refusal for organizer paths. It names no one and echoes nothing from the request. */
const forbiddenPage = (): Response =>
  html("<title>Not allowed</title>\n<h1>Not allowed</h1>\n<p>This page is only for signed-in organizers.</p>", 403);

/** Every failure of the match API, whatever the cause, is this exact response (spec section 8). */
const matchNotFound = (): Response => json({ error: "not_found" }, 404);

// Minimal pages; Task 14 replaces their content through the shared layout.
const homePage = (): Response =>
  html(
    '<title>Secret Santa</title>\n<h1>Secret Santa</h1>\n<p><a href="/organizer">Organizer sign-in</a> · <a href="/privacy">Privacy</a></p>',
  );
const privacyPage = (): Response => html('<title>Privacy</title>\n<h1>Privacy</h1>\n<p><a href="/">Home</a></p>');
const matchShell = (): Response => html("<title>Your match</title>\n<h1>Your match</h1>");
const organizerHome = (): Response =>
  html(
    '<title>Organizer</title>\n<h1>Organizer</h1>\n<p>You are signed in.</p>\n<p><a href="/">Home</a> · <a href="/privacy">Privacy</a></p>',
  );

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

async function organizer(req: Request, env: Env, path: string): Promise<Response> {
  const caller = await signedInOrganizer(req, env);
  if (caller === null) return forbiddenPage();
  const method = req.method;
  if (method !== "GET" && method !== "HEAD") {
    // Every organizer request that is not a read must be a same-origin POST with the form token.
    let allowed = false;
    try {
      allowed = await checkStateChange(req, parseConfig(env).origin, env.CSRF_SECRET, caller.email);
    } catch {
      allowed = false;
    }
    if (!allowed) return forbiddenPage();
    // No organizer actions exist yet; Task 14 adds them here.
    return notFoundPage();
  }
  if (path === "/organizer") return organizerHome();
  return notFoundPage();
}

async function readFragment(req: Request): Promise<{ drawingId: string; token: string } | null> {
  const text = await req.text();
  if (text.length > MAX_API_BODY) return null;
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
  if (req.method !== "GET" && req.method !== "HEAD") return notFoundPage();
  if (path === "/") return homePage();
  if (path === "/privacy") return privacyPage();
  const asset = await env.ASSETS.fetch(req);
  if (asset.status === 404) return notFoundPage();
  return asset;
}

async function dispatch(req: Request, env: Env, path: string, kind: ResponseKind): Promise<Response> {
  switch (kind) {
    case "organizer":
      return organizer(req, env, path);
    case "api":
      return matchApi(req, env, path);
    case "match":
      return req.method === "GET" || req.method === "HEAD" ? matchShell() : notFoundPage();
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
    res = errorPage();
  }
  return withSecurityHeaders(res, kind);
}

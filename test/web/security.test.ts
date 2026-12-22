// SPDX-License-Identifier: AGPL-3.0-only
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { checkStateChange, csrfToken, withSecurityHeaders } from "../../src/web/security";
import { accessHeaders } from "../helpers/access";

const ORIGIN = "https://santa.example.com";
const SECRET = "test-csrf-secret";
const EMAIL = "organizer@example.com";
// connect-src 'self' lets public/match.js post the fragment to /api/match; without it the fetch
// falls back to default-src 'none' and is blocked.
const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

const PERMISSIONS_POLICY =
  "accelerometer=(), camera=(), display-capture=(), geolocation=(), gyroscope=(), hid=(), magnetometer=(), microphone=(), midi=(), payment=(), serial=(), usb=()";

/**
 * Organizer pages send `same-origin`: under `no-referrer` a browser sends `Origin: null` on a plain
 * form POST (Fetch Standard, "append a request `Origin` header"), which checkStateChange refuses.
 * Every other kind, the match page included (spec section 8), sends `no-referrer`.
 */
function expectBaseHeaders(res: Response, referrer = "no-referrer"): void {
  expect(res.headers.get("Content-Security-Policy")).toBe(CSP);
  expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(res.headers.get("Referrer-Policy")).toBe(referrer);
  // Review M6: HTTPS only, and every powerful browser feature off.
  expect(res.headers.get("Strict-Transport-Security")).toBe("max-age=31536000");
  expect(res.headers.get("Permissions-Policy")).toBe(PERMISSIONS_POLICY);
}

function expectPrivateHeaders(res: Response): void {
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(res.headers.get("X-Robots-Tag")).toBe("noindex");
}

function form(fields: Record<string, string>): URLSearchParams {
  return new URLSearchParams(fields);
}

function post(body: BodyInit | null, headers: Record<string, string> = { Origin: ORIGIN }): Request {
  return new Request(`${ORIGIN}/organizer`, { method: "POST", headers, body });
}

describe("withSecurityHeaders", () => {
  it("adds the base headers to a page and keeps status and body", async () => {
    const res = withSecurityHeaders(new Response("hello", { status: 201 }), "page");
    expectBaseHeaders(res);
    expect(res.headers.get("Cache-Control")).toBeNull();
    expect(res.headers.get("X-Robots-Tag")).toBeNull();
    expect(res.status).toBe(201);
    expect(await res.text()).toBe("hello");
  });

  it.each(["match", "api"] as const)("adds no-store and noindex for %s", (kind) => {
    const res = withSecurityHeaders(new Response("x"), kind);
    expectBaseHeaders(res);
    expectPrivateHeaders(res);
  });

  it("adds no-store and noindex for organizer pages, with a same-origin referrer policy", () => {
    const res = withSecurityHeaders(new Response("x"), "organizer");
    expectBaseHeaders(res, "same-origin");
    expectPrivateHeaders(res);
  });

  it("works on a response whose headers are immutable", async () => {
    const fetched = await fetch("https://outbound-control.example.com/nothing-here");
    const res = withSecurityHeaders(fetched, "page");
    expectBaseHeaders(res);
    expect(res.status).toBe(404);
  });
});

describe("csrfToken", () => {
  it("is a stable base64url HMAC per secret and email", async () => {
    const a = await csrfToken(SECRET, EMAIL);
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await csrfToken(SECRET, EMAIL)).toBe(a);
    expect(await csrfToken(SECRET, "admin@example.com")).not.toBe(a);
    expect(await csrfToken("another-secret", EMAIL)).not.toBe(a);
  });
});

describe("checkStateChange", () => {
  it("accepts a same-origin POST with the right token and leaves the body readable", async () => {
    const req = post(form({ csrf: await csrfToken(SECRET, EMAIL), name: "Pat" }));
    expect(await checkStateChange(req, ORIGIN, SECRET, EMAIL)).toBe(true);
    expect((await req.formData()).get("name")).toBe("Pat");
  });

  it("refuses a GET even with the right Origin", async () => {
    const req = new Request(`${ORIGIN}/organizer?csrf=${await csrfToken(SECRET, EMAIL)}`, {
      headers: { Origin: ORIGIN },
    });
    expect(await checkStateChange(req, ORIGIN, SECRET, EMAIL)).toBe(false);
  });

  it("refuses other methods", async () => {
    for (const method of ["PUT", "DELETE", "PATCH"]) {
      const req = new Request(`${ORIGIN}/organizer`, {
        method,
        headers: { Origin: ORIGIN },
        body: form({ csrf: await csrfToken(SECRET, EMAIL) }),
      });
      expect(await checkStateChange(req, ORIGIN, SECRET, EMAIL)).toBe(false);
    }
  });

  it("refuses a missing, wrong or cross-site Origin", async () => {
    const csrf = await csrfToken(SECRET, EMAIL);
    expect(await checkStateChange(post(form({ csrf }), {}), ORIGIN, SECRET, EMAIL)).toBe(false);
    expect(await checkStateChange(post(form({ csrf }), { Origin: "https://evil.example.com" }), ORIGIN, SECRET, EMAIL)).toBe(false);
    expect(await checkStateChange(post(form({ csrf }), { Origin: "null" }), ORIGIN, SECRET, EMAIL)).toBe(false);
  });

  it("refuses a missing, empty, malformed or wrong token", async () => {
    const other = await csrfToken(SECRET, "admin@example.com");
    const cases: Record<string, string>[] = [{}, { csrf: "" }, { csrf: "not base64url!" }, { csrf: other }, { csrf: `${other}A` }];
    for (const fields of cases) {
      expect(await checkStateChange(post(form(fields)), ORIGIN, SECRET, EMAIL)).toBe(false);
    }
  });

  it("refuses a body that is not a form", async () => {
    const csrf = await csrfToken(SECRET, EMAIL);
    const req = post(JSON.stringify({ csrf }), { Origin: ORIGIN, "Content-Type": "application/json" });
    expect(await checkStateChange(req, ORIGIN, SECRET, EMAIL)).toBe(false);
  });

  it("refuses everything when the secret is empty", async () => {
    const req = post(form({ csrf: await csrfToken(SECRET, EMAIL) }));
    expect(await checkStateChange(req, ORIGIN, "", EMAIL)).toBe(false);
    // WebCrypto will not make an HMAC key from an empty secret, so no token for it can exist.
    await expect(csrfToken("", EMAIL)).rejects.toThrow();
  });
});

describe("headers on every route", () => {
  const publicPages = ["/", "/privacy"];

  it.each(publicPages)("GET %s carries the base headers", async (path) => {
    const res = await exports.default.fetch(`${ORIGIN}${path}`);
    expect(res.status).toBe(200);
    expectBaseHeaders(res);
  });

  it("GET /m carries no-store and noindex", async () => {
    const res = await exports.default.fetch(`${ORIGIN}/m`);
    expect(res.status).toBe(200);
    expectBaseHeaders(res);
    expectPrivateHeaders(res);
  });

  it.each(["/api/match", "/api/match/resend", "/api/nothing"])("POST %s carries no-store and noindex", async (path) => {
    const res = await exports.default.fetch(`${ORIGIN}${path}`, {
      method: "POST",
      headers: { Origin: ORIGIN },
      body: "{}",
    });
    expect(res.status).toBe(404);
    expectBaseHeaders(res);
    expectPrivateHeaders(res);
  });

  it("an organizer page and its refusal carry no-store and noindex", async () => {
    const ok = await exports.default.fetch(`${ORIGIN}/organizer`, { headers: await accessHeaders(EMAIL) });
    expect(ok.status).toBe(200);
    expectBaseHeaders(ok, "same-origin");
    expectPrivateHeaders(ok);
    const refused = await exports.default.fetch(`${ORIGIN}/organizer`);
    expect(refused.status).toBe(403);
    expectBaseHeaders(refused, "same-origin");
    expectPrivateHeaders(refused);
  });

  it.each([
    ["/style.css", "text/css"],
    ["/match.js", "javascript"],
  ])("the static asset %s is served with the base headers", async (path, type) => {
    const res = await exports.default.fetch(`${ORIGIN}${path}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain(type);
    expectBaseHeaders(res);
    await res.arrayBuffer();
  });

  it("a dotfile is not published as an asset", async () => {
    const res = await exports.default.fetch(`${ORIGIN}/.gitkeep`);
    expect(res.status).toBe(404);
    expectBaseHeaders(res);
    await res.arrayBuffer();
  });

  it("an unknown path carries the base headers", async () => {
    const missing = await exports.default.fetch(`${ORIGIN}/no-such-page`);
    expect(missing.status).toBe(404);
    expectBaseHeaders(missing);
  });
});

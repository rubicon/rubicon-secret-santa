// SPDX-License-Identifier: AGPL-3.0-only
import { env, exports } from "cloudflare:workers";
import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { DEFAULT_CAPS } from "../../src/core/caps";
import { drawingStub } from "../../src/objects/drawing";
import { route } from "../../src/web/router";
import { csrfToken } from "../../src/web/security";
import { accessHeaders, signAccessJwt } from "../helpers/access";

const ORIGIN = "https://santa.example.com";
const ORGANIZER = "organizer@example.com";
const OUTSIDER = "outsider@example.com";

function get(path: string, headers: Record<string, string> = {}): Promise<Response> {
  return exports.default.fetch(`${ORIGIN}${path}`, { headers });
}

async function organizerPost(
  path: string,
  fields: Record<string, string>,
  headers: Record<string, string> = { Origin: ORIGIN },
  method = "POST",
): Promise<Response> {
  return exports.default.fetch(`${ORIGIN}${path}`, {
    method,
    headers: { ...(await accessHeaders(ORGANIZER)), ...headers },
    body: new URLSearchParams(fields),
    // A form handler answers 303; the test reads that answer, not the page it points to.
    redirect: "manual",
  });
}

describe("organizer sign-in", () => {
  it("refuses a request with no Access header", async () => {
    const res = await get("/organizer");
    expect(res.status).toBe(403);
  });

  it("refuses a HEAD with no Access header", async () => {
    const res = await exports.default.fetch(`${ORIGIN}/organizer`, { method: "HEAD" });
    expect(res.status).toBe(403);
  });

  it("refuses, and does not fail, when the Access configuration is broken", async () => {
    // A real fault: an empty ACCESS_AUD makes parseConfig throw inside the sign-in check.
    const broken = { ...env, ACCESS_AUD: "" } as Env;
    const req = new Request(`${ORIGIN}/organizer`, { headers: await accessHeaders(ORGANIZER) });
    const res = await route(req, broken, createExecutionContext());
    expect(res.status).toBe(403);
    expect(await res.text()).toBe(await (await get("/organizer")).text());
  });

  it("refuses a valid token for an email not on the organizer list, without echoing it", async () => {
    const headers = await accessHeaders(OUTSIDER);
    const res = await get("/organizer", headers);
    expect(res.status).toBe(403);
    const body = await res.text();
    expect(body).not.toContain(OUTSIDER);
    expect(body).not.toContain(headers["Cf-Access-Jwt-Assertion"]!);
  });

  it("refuses an expired token, without echoing it", async () => {
    const now = Math.floor(Date.now() / 1000);
    const jwt = await signAccessJwt(ORGANIZER, { claims: { exp: now - 120 } });
    const res = await get("/organizer", { "Cf-Access-Jwt-Assertion": jwt });
    expect(res.status).toBe(403);
    const body = await res.text();
    expect(body).not.toContain(jwt);
    expect(body).not.toContain(ORGANIZER);
  });

  it("refuses a token for another audience or a tampered token", async () => {
    const wrongAud = await signAccessJwt(ORGANIZER, { claims: { aud: ["other-aud"] } });
    expect((await get("/organizer", { "Cf-Access-Jwt-Assertion": wrongAud })).status).toBe(403);
    const good = await signAccessJwt(ORGANIZER);
    const tampered = `${good.slice(0, -4)}AAAA`;
    expect((await get("/organizer", { "Cf-Access-Jwt-Assertion": tampered })).status).toBe(403);
    expect((await get("/organizer", { "Cf-Access-Jwt-Assertion": "garbage" })).status).toBe(403);
  });

  it("serves the organizer home page to a listed organizer, without echoing the token", async () => {
    const headers = await accessHeaders("Organizer@Example.com");
    const res = await get("/organizer", headers);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(await res.text()).not.toContain(headers["Cf-Access-Jwt-Assertion"]!);
  });

  it("refuses every path under /organizer before revealing whether it exists", async () => {
    expect((await get("/organizer/no-such-page")).status).toBe(403);
    expect((await get("/organizer/no-such-page", await accessHeaders(ORGANIZER))).status).toBe(404);
  });

  it("refuses the 403 the same way for every failure", async () => {
    const none = await get("/organizer");
    const outsider = await get("/organizer", await accessHeaders(OUTSIDER));
    expect(await outsider.text()).toBe(await none.text());
  });
});

describe("organizer state changes", () => {
  it("refuses a POST without a csrf field", async () => {
    expect((await organizerPost("/organizer", {})).status).toBe(403);
  });

  it("refuses a POST with a wrong csrf value", async () => {
    const other = await csrfToken(env.CSRF_SECRET, "admin@example.com");
    expect((await organizerPost("/organizer", { csrf: other })).status).toBe(403);
  });

  it("refuses a POST with a wrong or missing Origin", async () => {
    const csrf = await csrfToken(env.CSRF_SECRET, ORGANIZER);
    expect((await organizerPost("/organizer", { csrf }, { Origin: "https://evil.example.com" })).status).toBe(403);
    expect((await organizerPost("/organizer", { csrf }, {})).status).toBe(403);
  });

  it("refuses a state change sent with any method but POST", async () => {
    const csrf = await csrfToken(env.CSRF_SECRET, ORGANIZER);
    for (const method of ["PUT", "DELETE", "PATCH"]) {
      expect((await organizerPost("/organizer", { csrf }, { Origin: ORIGIN }, method)).status).toBe(403);
    }
  });

  it("lets a same-origin POST with the right token past the check", async () => {
    // No organizer action exists yet (Task 14 adds them), so a POST that passes the check reaches
    // the router's not-found. The point is that it is not refused.
    const csrf = await csrfToken(env.CSRF_SECRET, ORGANIZER);
    expect((await organizerPost("/organizer", { csrf })).status).toBe(404);
  });

  it("checks sign-in before the state-change check", async () => {
    const csrf = await csrfToken(env.CSRF_SECRET, ORGANIZER);
    const res = await exports.default.fetch(`${ORIGIN}/organizer`, {
      method: "POST",
      headers: { Origin: ORIGIN },
      body: new URLSearchParams({ csrf }),
    });
    expect(res.status).toBe(403);
  });
});

describe("no personal data in URLs", () => {
  // Ruling D: the brief's pattern, with "." admitted so asset paths pass, and a bare in-page
  // fragment (the skip link) admitted; "@" and "?" stay barred.
  const SAFE_URL = /^(?:\/(organizer|privacy|m)?[a-z0-9/_.-]*|#[a-z0-9_-]+)$/;

  function urls(html: string): string[] {
    return [...html.matchAll(/\s(?:href|action)\s*=\s*"([^"]*)"/g)].map((m) => m[1]!);
  }

  it("the pattern bars an email and a query string", () => {
    expect(SAFE_URL.test("/organizer/drawings/abc123")).toBe(true);
    expect(SAFE_URL.test("/style.css")).toBe(true);
    expect(SAFE_URL.test("/organizer/people/organizer@example.com")).toBe(false);
    expect(SAFE_URL.test("/organizer?email=x")).toBe(false);
    expect(SAFE_URL.test("#main")).toBe(true);
    expect(SAFE_URL.test("#organizer@example.com")).toBe(false);
    expect(SAFE_URL.test("#a?b")).toBe(false);
    expect(SAFE_URL.test("/organizer#main")).toBe(false);
  });

  it("every href and form action on every page is free of personal data", async () => {
    // Data on every page: a display name, a saved person and a drawing, each with an email.
    const csrf = await csrfToken(env.CSRF_SECRET, ORGANIZER);
    expect((await organizerPost("/organizer/profile", { csrf, displayName: "Pat Organizer" })).status).toBe(303);
    expect((await organizerPost("/organizer/people", { csrf, name: "Marisol Fenwick", email: "marisol@example.com" })).status).toBe(303);
    const created = await organizerPost("/organizer/drawings", {
      csrf,
      name: "Winter exchange",
      rows: "3",
      xrows: "1",
      "p-0-name": "Alderney Quist",
      "p-0-email": "alderney@example.com",
      "p-1-name": "Bramwell Ostrander",
      "p-1-email": "bramwell@example.com",
      "p-2-name": "Calloway Pirtle",
      "p-2-email": "calloway@example.com",
    });
    expect(created.status).toBe(303);
    const drawingPath = created.headers.get("Location")!;

    const organizerPages = ["/organizer", "/organizer/profile", "/organizer/people", "/organizer/drawings/new", drawingPath];
    const bodies: string[] = [];
    for (const path of organizerPages) {
      const res = await get(path, await accessHeaders(ORGANIZER));
      expect(res.status).toBe(200);
      bodies.push(await res.text());
    }
    const confirm = await organizerPost(`${drawingPath}/delete`, { csrf });
    expect(confirm.status).toBe(200);
    bodies.push(await confirm.text());
    for (const path of ["/", "/privacy", "/m"]) bodies.push(await (await get(path)).text());

    for (const body of bodies) {
      const found = urls(body);
      expect(found.length).toBeGreaterThan(0);
      for (const url of found) expect(url).toMatch(SAFE_URL);
    }
  });
});

describe("match API", () => {
  async function apiPost(path: string, body: string): Promise<Response> {
    return exports.default.fetch(`${ORIGIN}${path}`, {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json" },
      body,
    });
  }

  async function snapshot(res: Response) {
    return { status: res.status, body: await res.text(), headers: [...res.headers.entries()] };
  }

  async function drawnWithToken(): Promise<{ id: string; token: string }> {
    const id = env.DRAWING.newUniqueId().toString();
    const stub = drawingStub(env, id)!;
    const owner = { email: ORGANIZER, isAdmin: false };
    const draft = {
      name: "Winter exchange",
      mode: "private" as const,
      allowMutual: false,
      exchangeDate: "2026-12-24",
      budget: "$30",
      participants: ["alderney", "bramwell", "calloway"].map((n) => ({
        name: n,
        label: null,
        email: `${n}@example.com`,
      })),
      exclusions: [],
    };
    expect(
      await stub.create({ draft, organizer: owner.email, organizerName: "Pat", caps: DEFAULT_CAPS, now: Date.now() }),
    ).toEqual({ ok: true });
    expect(await stub.drawNames(owner, "key-1")).toEqual({ kind: "drawn" });
    const token = await runInDurableObject(stub, (_i, state) =>
      state.storage.sql
        .exec<{ token: string }>("SELECT token FROM sends WHERE kind = 'santa' AND token IS NOT NULL ORDER BY id LIMIT 1")
        .one().token,
    );
    return { id, token };
  }

  it.each(["/api/match", "/api/match/resend"])("%s answers every failure with the identical not-found", async (path) => {
    const unknownId = env.DRAWING.newUniqueId().toString();
    const token = "A".repeat(43);
    const bodies = [
      "not json",
      "[]",
      "{}",
      JSON.stringify({ fragment: 42 }),
      JSON.stringify({ fragment: "nope" }),
      JSON.stringify({ fragment: `${"0".repeat(64)}.${token}` }),
      JSON.stringify({ fragment: `${unknownId}.${token}` }),
    ];
    const first = await snapshot(await apiPost(path, bodies[0]!));
    expect(first.status).toBe(404);
    expect(first.body).toBe('{"error":"not_found"}');
    for (const body of bodies.slice(1)) {
      expect(await snapshot(await apiPost(path, body))).toEqual(first);
    }
  });

  it("an existing drawing with an unknown token gets the same not-found", async () => {
    const { id } = await drawnWithToken();
    const miss = await snapshot(await apiPost("/api/match", JSON.stringify({ fragment: `${id}.${"B".repeat(43)}` })));
    const malformed = await snapshot(await apiPost("/api/match", "not json"));
    expect(miss).toEqual(malformed);
  });

  it("a live link gets its match, and nothing in the response carries the token", async () => {
    const { id, token } = await drawnWithToken();
    const res = await apiPost("/api/match", JSON.stringify({ fragment: `#${id}.${token}` }));
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(token);
    expect(text).not.toContain(id);
    const body = JSON.parse(text) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["budget", "drawingName", "exchangeDate", "recipientName"]);
    expect(body.drawingName).toBe("Winter exchange");
    expect(["alderney", "bramwell", "calloway"]).toContain(body.recipientName);
  });

  it("a live link can ask for a resend", async () => {
    const { id, token } = await drawnWithToken();
    const res = await apiPost("/api/match/resend", JSON.stringify({ fragment: `${id}.${token}` }));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ status: "queued" });
  });

  it("a resend from another origin is refused", async () => {
    const { id, token } = await drawnWithToken();
    const res = await exports.default.fetch(`${ORIGIN}/api/match/resend`, {
      method: "POST",
      headers: { Origin: "https://evil.example.com", "Content-Type": "application/json" },
      body: JSON.stringify({ fragment: `${id}.${token}` }),
    });
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain(token);
  });

  it("answers an oversized body with the same not-found", async () => {
    const { id, token } = await drawnWithToken();
    // A live fragment, padded past the 1024-character limit, still gets nothing.
    const body = JSON.stringify({ fragment: `${id}.${token}`, padding: "x".repeat(2000) });
    expect(await snapshot(await apiPost("/api/match", body))).toEqual(await snapshot(await apiPost("/api/match", "not json")));
  });

  /** A body of `total` bytes in 16 KiB chunks, with no Content-Length, that counts what is read. */
  function countingBody(total: number) {
    const chunk = new Uint8Array(16 * 1024).fill(0x78);
    const counter = { pulled: 0 };
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (counter.pulled >= total) {
          controller.close();
          return;
        }
        counter.pulled += chunk.byteLength;
        controller.enqueue(chunk.slice());
      },
    });
    return { body, counter };
  }

  it.each(["/api/match", "/api/match/resend"])(
    "%s stops reading a body with no Content-Length once it passes the limit (review M10)",
    async (path) => {
      const total = 4 * 1024 * 1024;
      const { body, counter } = countingBody(total);
      const req = new Request(`${ORIGIN}${path}`, {
        method: "POST",
        headers: { Origin: ORIGIN, "Content-Type": "application/json" },
        body,
      });
      expect(req.headers.get("Content-Length")).toBeNull();
      const res = await route(req, env, createExecutionContext());
      expect(await snapshot(res)).toEqual(await snapshot(await apiPost("/api/match", "not json")));
      expect(counter.pulled).toBeLessThan(total / 4);
    },
  );

  it.each(["/api/match", "/api/match/resend"])(
    "%s refuses a declared Content-Length over the limit without reading the body (review M10)",
    async (path) => {
      const { body, counter } = countingBody(4 * 1024 * 1024);
      const req = new Request(`${ORIGIN}${path}`, {
        method: "POST",
        headers: { Origin: ORIGIN, "Content-Type": "application/json", "Content-Length": "4194304" },
        body,
      });
      const res = await route(req, env, createExecutionContext());
      expect(await snapshot(res)).toEqual(await snapshot(await apiPost("/api/match", "not json")));
      expect(counter.pulled).toBeLessThan(64 * 1024);
    },
  );

  it("refuses a valid fragment whose declared Content-Length is over the limit (review M10)", async () => {
    const { id, token } = await drawnWithToken();
    const bytes = new TextEncoder().encode(JSON.stringify({ fragment: `${id}.${token}` }));
    // The real body is small and valid, so only the declared length can refuse it.
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
    const req = new Request(`${ORIGIN}/api/match`, {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json", "Content-Length": "5000" },
      body,
    });
    expect(req.headers.get("Content-Length")).toBe("5000");
    const res = await route(req, env, createExecutionContext());
    expect(await snapshot(res)).toEqual(await snapshot(await apiPost("/api/match", "not json")));
  });

  it("answers an internal failure with the same not-found", async () => {
    // A real fault: a malformed APP_ORIGIN makes parseConfig throw inside the resend handler.
    const broken = { ...env, APP_ORIGIN: "not an origin" } as Env;
    const req = new Request(`${ORIGIN}/api/match/resend`, {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({ fragment: `${"0".repeat(64)}.${"A".repeat(43)}` }),
    });
    const res = await route(req, broken, createExecutionContext());
    expect(await snapshot(res)).toEqual(await snapshot(await apiPost("/api/match", "not json")));
  });

  it("answers a GET to the API with the same not-found", async () => {
    const res = await get("/api/match");
    expect(await snapshot(res)).toEqual(await snapshot(await apiPost("/api/match", "not json")));
  });
});

describe("unexpected errors", () => {
  it("become a generic 500 page with the security headers and no detail", async () => {
    // A real fault: without the assets binding, serving a static path throws a TypeError.
    const broken = { ...env, ASSETS: undefined } as unknown as Env;
    const res = await route(new Request(`${ORIGIN}/style.css`), broken, createExecutionContext());
    expect(res.status).toBe(500);
    expect(res.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    const body = await res.text();
    expect(body).toContain("Something went wrong");
    expect(body).not.toMatch(/TypeError|ASSETS|undefined|stack/i);
  });
});

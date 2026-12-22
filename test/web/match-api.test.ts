// SPDX-License-Identifier: AGPL-3.0-only
import { env, exports } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Caller } from "../../src/core/authz";
import { DEFAULT_CAPS } from "../../src/core/caps";
import { drawingStub } from "../../src/objects/drawing";

const ORIGIN = "https://santa.example.com";

const PEOPLE = [
  { name: "Alderney Quist", label: null, email: "alderney@example.com" },
  { name: "Bramwell Ostrander", label: "cousin", email: "bramwell@example.com" },
  { name: "Calloway Pirtle", label: null, email: "calloway@example.com" },
];

type Stub = NonNullable<ReturnType<typeof drawingStub>>;

function owner(): Caller {
  return { email: `${crypto.randomUUID()}@example.com`, isAdmin: false };
}

async function drawn(): Promise<{ id: string; stub: Stub; caller: Caller }> {
  const id = env.DRAWING.newUniqueId().toString();
  const stub = drawingStub(env, id)!;
  const caller = owner();
  const draft = {
    name: "Winter exchange",
    mode: "private" as const,
    allowMutual: false,
    exchangeDate: "2026-12-24",
    budget: "$30",
    participants: PEOPLE.map((p) => ({ ...p })),
    exclusions: [],
  };
  expect(
    await stub.create({ draft, organizer: caller.email, organizerName: "Pat", caps: DEFAULT_CAPS, now: Date.now() }),
  ).toEqual({ ok: true });
  expect(await stub.drawNames(caller, "key-1")).toEqual({ kind: "drawn" });
  return { id, stub, caller };
}

/** The fragment of the private link in the Santa email the alarm would send to `participant`. */
async function emailedFragment(stub: Stub, participant: number): Promise<string> {
  const sendId = await runInDurableObject(stub, (_i, state) =>
    state.storage.sql
      .exec<{ id: number }>(
        "SELECT id FROM sends WHERE kind = 'santa' AND participant = ? AND token IS NOT NULL ORDER BY id DESC LIMIT 1",
        participant,
      )
      .one().id,
  );
  const message = await stub.buildMessage(sendId);
  const m = /https:\/\/santa\.example\.com\/m#([0-9a-f]{64}\.[A-Za-z0-9_-]{43})/.exec(message.text);
  expect(m).not.toBeNull();
  return m![1]!;
}

async function recipientOf(stub: Stub, giver: number): Promise<string> {
  return runInDurableObject(stub, (_i, state) => {
    const r = state.storage.sql
      .exec<{ name: string; label: string | null }>(
        "SELECT p.name, p.label FROM assignment a JOIN participants p ON p.id = a.recipient WHERE a.giver = ?",
        giver,
      )
      .one();
    return r.label === null ? r.name : `${r.name} (${r.label})`;
  });
}

async function runUntilQuiet(stub: Stub): Promise<void> {
  for (let runs = 1; runs <= 10; runs++) {
    await runDurableObjectAlarm(stub);
    const pending = await runInDurableObject(stub, (_i, state) =>
      state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sends WHERE state = 'pending'").one().n,
    );
    if (pending === 0) return;
  }
  throw new Error("pending sends remained after 10 alarm runs");
}

function apiPost(path: string, body: string): Promise<Response> {
  return exports.default.fetch(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { Origin: ORIGIN, "Content-Type": "application/json" },
    body,
  });
}

/** Status, body and every header but `Date`, for a byte-for-byte comparison. */
async function snapshot(res: Response) {
  const headers = new Headers(res.headers);
  headers.delete("Date");
  return { status: res.status, body: await res.text(), headers: [...headers.entries()].sort() };
}

describe("POST /api/match: one identical not-found for every failure (Review Focus 4)", () => {
  it("bad JSON, an empty, a malformed or an unknown fragment, a voided link and a deleted drawing", async () => {
    const neverExisted = `${env.DRAWING.newUniqueId().toString()}.${"A".repeat(43)}`;

    // A voided link: participant 1's first-draw link, replaced by a resend that reached `sent`.
    const voided = await drawn();
    const oldFragment = await emailedFragment(voided.stub, 1);
    await runUntilQuiet(voided.stub);
    expect((await apiPost("/api/match", JSON.stringify({ fragment: oldFragment }))).status).toBe(200);
    expect(await voided.stub.organizerResend(voided.caller, { participant: 1 })).toEqual({ kind: "queued", count: 1 });
    await runUntilQuiet(voided.stub);

    // A deleted drawing: a live link, then Delete now.
    const deleted = await drawn();
    const deletedFragment = await emailedFragment(deleted.stub, 2);
    expect((await apiPost("/api/match", JSON.stringify({ fragment: deletedFragment }))).status).toBe(200);
    expect(await deleted.stub.deleteNow(deleted.caller)).toBe("deleted");

    const bodies = [
      "not json",
      JSON.stringify({ fragment: "" }),
      JSON.stringify({ fragment: "not-a-fragment" }),
      JSON.stringify({ fragment: neverExisted }),
      JSON.stringify({ fragment: oldFragment }),
      JSON.stringify({ fragment: deletedFragment }),
    ];
    const first = await snapshot(await apiPost("/api/match", bodies[0]!));
    expect(first.status).toBe(404);
    expect(first.body).toBe('{"error":"not_found"}');
    for (const body of bodies.slice(1)) {
      expect(await snapshot(await apiPost("/api/match", body))).toEqual(first);
    }
    // The resend endpoint answers the same three link failures identically (review M10).
    for (const fragment of [neverExisted, oldFragment, deletedFragment]) {
      expect(await snapshot(await apiPost("/api/match/resend", JSON.stringify({ fragment })))).toEqual(first);
    }
  });
});

describe("POST /api/match with a real link from a Santa email", () => {
  it("returns 200 with exactly that participant's recipient", async () => {
    const { stub } = await drawn();
    for (const participant of [1, 2, 3]) {
      const fragment = await emailedFragment(stub, participant);
      const res = await apiPost("/api/match", JSON.stringify({ fragment }));
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toEqual({
        drawingName: "Winter exchange",
        exchangeDate: "2026-12-24",
        budget: "$30",
        recipientName: await recipientOf(stub, participant),
      });
    }
  });
});

describe("POST /api/match/resend", () => {
  it("queues with 202, and refuses with 429 once the drawing-wide cap is used", async () => {
    const { stub } = await drawn();
    const fragment = await emailedFragment(stub, 1);
    // DEFAULT_CAPS: 2 x 3 participants = 6 self-resends per drawing per day.
    for (let i = 0; i < 6; i++) {
      const res = await apiPost("/api/match/resend", JSON.stringify({ fragment }));
      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ status: "queued" });
    }
    const limited = await apiPost("/api/match/resend", JSON.stringify({ fragment }));
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: "limited" });
  });

  it("answers a bad fragment with the lookup's identical not-found", async () => {
    const lookup = await snapshot(await apiPost("/api/match", "not json"));
    for (const body of ["not json", JSON.stringify({ fragment: "" }), JSON.stringify({ fragment: "x.y" })]) {
      expect(await snapshot(await apiPost("/api/match/resend", body))).toEqual(lookup);
    }
  });
});

describe("GET /m", () => {
  it("is a shell with no participant name, email or token, and loads only match.js", async () => {
    const { stub } = await drawn();
    const fragment = await emailedFragment(stub, 1);
    const res = await exports.default.fetch(`${ORIGIN}/m`);
    expect(res.status).toBe(200);
    const html = await res.text();
    for (const p of PEOPLE) {
      expect(html).not.toContain(p.name);
      expect(html).not.toContain(p.email);
    }
    expect(html).not.toContain(fragment.split(".")[1]!);
    expect(html).toContain('<script src="/match.js" defer></script>');
    expect(html).toContain("Email this to me again");
    expect(res.headers.get("Content-Security-Policy")).toContain("connect-src 'self'");
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
  });
});

describe("public/match.js", () => {
  it("clears the fragment before posting it, renders with textContent only, and never logs", async () => {
    const res = await exports.default.fetch(`${ORIGIN}/match.js`);
    expect(res.status).toBe(200);
    const source = await res.text();
    expect(source.startsWith("// SPDX-License-Identifier: AGPL-3.0-only")).toBe(true);
    expect(source).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|console\./);
    expect(source).toContain("textContent");
    expect(source).toContain('credentials: "omit"');
    const clear = source.indexOf("history.replaceState");
    const firstFetch = source.indexOf("fetch(");
    expect(clear).toBeGreaterThan(0);
    expect(firstFetch).toBeGreaterThan(clear);
    expect(source).toContain('"/api/match"');
    expect(source).toContain('"/api/match/resend"');
  });
});

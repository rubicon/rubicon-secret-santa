// SPDX-License-Identifier: AGPL-3.0-only
import { env } from "cloudflare:workers";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Caller } from "../../src/core/authz";
import { DEFAULT_CAPS } from "../../src/core/caps";
import { MAX_SEND_RETRIES, retryDelayMs } from "../../src/core/send-state";
import { hashToken, parseMatchFragment } from "../../src/core/token";
import type { DrawingDraft } from "../../src/core/validate";
import type { OutboundEmail } from "../../src/email/mailer";
import { RETENTION_MS, drawingStub, markInterruptedSends, type Drawing } from "../../src/objects/drawing";
import { organizerStub } from "../../src/objects/organizer";

const SENDER = "santa@mail.example.com";
const ORIGIN = "https://santa.example.com";

// Distinctive names, so a substring check cannot match ordinary template words by accident.
const PEOPLE = [
  { name: "Alderney Quist", label: null, email: "alderney@example.com" },
  { name: "Bramwell Ostrander", label: "cousin", email: "bramwell@example.com" },
  { name: "Calloway Pirtle", label: null, email: "calloway@example.com" },
  { name: "Delphine Marchetti", label: null, email: "delphine@example.com" },
  { name: "Evander Thistlewood", label: null, email: "evander@example.com" },
];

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
}

interface LinkRow {
  id: number;
  participant: number;
  hash: string;
  state: string;
  send_id: number;
}

async function drawn(owner: Caller = organizer()) {
  const id = env.DRAWING.newUniqueId().toString();
  const stub = drawingStub(env, id)!;
  const now = Date.now();
  expect(
    await stub.create({ draft: draft(), organizer: owner.email, organizerName: "Pat Organizer", caps: DEFAULT_CAPS, now }),
  ).toEqual({ ok: true });
  expect(await stub.drawNames(owner, "key-1")).toEqual({ kind: "drawn" });
  return { id, stub, owner, deleteAt: now + RETENTION_MS };
}

async function sends(stub: Stub): Promise<SendRow[]> {
  return runInDurableObject(stub, (_i, state) =>
    state.storage.sql.exec<SendRow & Record<string, SqlStorageValue>>("SELECT * FROM sends ORDER BY id").toArray(),
  );
}

async function links(stub: Stub): Promise<LinkRow[]> {
  return runInDurableObject(stub, (_i, state) =>
    state.storage.sql.exec<LinkRow & Record<string, SqlStorageValue>>("SELECT * FROM links ORDER BY id").toArray(),
  );
}

async function alarmOf(stub: Stub): Promise<number | null> {
  return runInDurableObject(stub, (_i, state) => state.storage.getAlarm());
}

async function build(stub: Stub, sendId: number): Promise<OutboundEmail> {
  return runInDurableObject(stub, (instance: Drawing) => instance.buildMessage(sendId));
}

async function setSending(stub: Stub, sendId: number) {
  await runInDurableObject(stub, (_i, state) => {
    state.storage.sql.exec("UPDATE sends SET state = 'sending' WHERE id = ?", sendId);
  });
}

async function view(stub: Stub, owner: Caller) {
  const v = await stub.organizerView(owner);
  if (v.kind !== "view") throw new Error("expected a view");
  return v;
}

function displayName(p: (typeof PEOPLE)[number]): string {
  return p.label === null ? p.name : `${p.name} (${p.label})`;
}

describe("sending from the alarm", () => {
  it("sends every Santa email, then both organizer confirmations on the next alarm", async () => {
    const { stub, owner, deleteAt } = await drawn();

    await runDurableObjectAlarm(stub);

    const first = await view(stub, owner);
    expect(first.participants.map((p) => p.delivery)).toEqual(Array(5).fill("sent"));
    expect(first.organizerEmails).toBe("none");
    const afterFirst = await sends(stub);
    for (const row of afterFirst.filter((r) => r.kind === "santa")) {
      expect(row).toMatchObject({ state: "sent", code: null, token: null });
    }
    expect(afterFirst.filter((r) => r.kind !== "santa").map((r) => [r.kind, r.state])).toEqual([
      ["draw_private", "pending"],
      ["all_sent", "pending"],
    ]);
    expect((await links(stub)).map((l) => l.state)).toEqual(Array(5).fill("live"));
    // Queued confirmations are due now, so the next alarm is not pushed out to delete_at.
    expect((await alarmOf(stub))!).toBeLessThanOrEqual(Date.now());

    await runDurableObjectAlarm(stub);

    expect((await view(stub, owner)).organizerEmails).toBe("all_sent");
    const after = await sends(stub);
    expect(after.every((r) => r.state === "sent" && r.token === null)).toBe(true);
    expect(after).toHaveLength(7);
    expect(await alarmOf(stub)).toBe(deleteAt);
    // Nothing is queued twice.
    await runDurableObjectAlarm(stub);
    expect(await sends(stub)).toHaveLength(7);
  });

  it("clears the send operation after the batch", async () => {
    const { stub } = await drawn();
    await runDurableObjectAlarm(stub);
    const operation = await runInDurableObject(stub, (_i, state) =>
      state.storage.sql.exec<{ operation: string | null }>("SELECT operation FROM meta").one().operation,
    );
    expect(operation).toBeNull();
  });

  it("sends nothing while another operation is in progress, and tries again soon", async () => {
    const { stub } = await drawn();
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec("UPDATE meta SET operation = 'edit'");
    });

    await runDurableObjectAlarm(stub);

    expect((await sends(stub)).map((r) => r.state)).toEqual(Array(5).fill("pending"));
    const alarm = await alarmOf(stub);
    expect(alarm).not.toBeNull();
    expect(alarm!).toBeLessThanOrEqual(Date.now() + 60_000);
  });

  it("re-arms the send alarm when a repeated draw request finds pending sends", async () => {
    const { stub, owner } = await drawn();
    await runInDurableObject(stub, (_i, state) => state.storage.deleteAlarm());
    expect(await alarmOf(stub)).toBeNull();

    expect(await stub.drawNames(owner, "key-1")).toEqual({ kind: "drawn" });

    const alarm = await alarmOf(stub);
    expect(alarm).not.toBeNull();
    expect(alarm!).toBeLessThanOrEqual(Date.now());
  });

  it("sets the next alarm to the earliest retry, not delete_at", async () => {
    const { stub, deleteAt } = await drawn();
    await setSending(stub, 1);
    const retryAt = await runInDurableObject(stub, (instance: Drawing) => {
      const now = Date.now();
      instance.recordOutcome(1, { state: "retry", code: "E_RATE_LIMIT_EXCEEDED" }, now);
      return now + retryDelayMs(0);
    });

    await runDurableObjectAlarm(stub); // the other four Santa emails; draw_private is queued
    await runDurableObjectAlarm(stub); // draw_private

    const rows = await sends(stub);
    expect(rows.find((r) => r.id === 1)).toMatchObject({ state: "pending", next_at: retryAt });
    expect(rows.filter((r) => r.kind === "draw_private").map((r) => r.state)).toEqual(["sent"]);
    expect(rows.some((r) => r.kind === "all_sent")).toBe(false);
    expect(retryAt).toBeLessThan(deleteAt);
    expect(await alarmOf(stub)).toBe(retryAt);
  });
});

describe("buildMessage", () => {
  it("addresses each Santa email to its own participant, names only their recipient, and links a live link", async () => {
    const { id, stub } = await drawn();
    const before = await sends(stub);
    const assignment = await runInDurableObject(stub, (_i, state) =>
      new Map(
        state.storage.sql
          .exec<{ giver: number; recipient: number }>("SELECT giver, recipient FROM assignment")
          .toArray()
          .map((r) => [r.giver, r.recipient]),
      ),
    );
    const linkRows = await links(stub);

    for (const row of before) {
      // If the alarm had already run on its own, the token would be gone: fail clearly instead.
      expect(row).toMatchObject({ kind: "santa", state: "pending" });
      expect(row.token).toMatch(/^[A-Za-z0-9_-]{43}$/);

      const msg = await build(stub, row.id);
      const giver = PEOPLE[row.participant! - 1]!;
      const recipient = PEOPLE[assignment.get(row.participant!)! - 1]!;

      expect(msg.to).toBe(giver.email);
      expect(msg.from).toBe(SENDER);
      expect(msg.text).toContain(`You're buying for: ${displayName(recipient)}`);
      expect(msg.html).toContain(displayName(recipient));
      expect(msg.subject).not.toContain(recipient.name);
      for (const other of PEOPLE) {
        if (other === giver || other === recipient) continue;
        for (const part of [msg.subject, msg.text, msg.html]) {
          expect(part).not.toContain(other.name);
          expect(part).not.toContain(other.email);
        }
      }

      const match = new RegExp(`${ORIGIN.replace(/\./g, "\\.")}/m#([^\\s"<]+)`).exec(msg.text);
      expect(match).not.toBeNull();
      const fragment = parseMatchFragment(match![1]!);
      expect(fragment).not.toBeNull();
      expect(fragment!.drawingId).toBe(id);
      expect(fragment!.token).toBe(row.token);
      const hash = await hashToken(fragment!.token);
      expect(linkRows.find((l) => l.hash === hash)).toMatchObject({
        participant: row.participant,
        state: "live",
        send_id: row.id,
      });
    }
  });

  it("puts counts only, and no participant name or email, in every organizer-addressed message", async () => {
    const { stub, owner } = await drawn();
    await runDurableObjectAlarm(stub);
    const organizerRows = (await sends(stub)).filter((r) => r.kind !== "santa");
    expect(organizerRows.map((r) => r.kind)).toEqual(["draw_private", "all_sent"]);

    for (const row of organizerRows) {
      const msg = await build(stub, row.id);
      expect(msg.to).toBe(owner.email);
      expect(msg.from).toBe(SENDER);
      expect(msg.text).toContain("5");
      for (const p of PEOPLE) {
        for (const part of [msg.subject, msg.text, msg.html]) {
          expect(part).not.toContain(p.name);
          expect(part).not.toContain(p.email);
        }
      }
    }
  });
});

describe("interrupted sends", () => {
  it("marks a sending record unknown, shows it as uncertain, and never resends it", async () => {
    const { stub, owner } = await drawn();
    await setSending(stub, 1);

    const marked = await runInDurableObject(stub, (_i, state) => markInterruptedSends(state.storage.sql));
    expect(marked).toBe(1);
    expect((await sends(stub))[0]).toMatchObject({ state: "unknown", token: null });
    expect((await view(stub, owner)).participants[0]!.delivery).toBe("uncertain");

    await runDurableObjectAlarm(stub);
    await runDurableObjectAlarm(stub);

    const rows = await sends(stub);
    expect(rows[0]).toMatchObject({ state: "unknown", token: null });
    expect(rows.slice(1, 5).map((r) => r.state)).toEqual(Array(4).fill("sent"));
    expect(rows.some((r) => r.kind === "all_sent")).toBe(false);
    // The link may have been delivered, so it stays valid.
    expect((await links(stub)).find((l) => l.send_id === 1)).toMatchObject({ state: "live" });
  });

  it("does this in the constructor of a fresh instance", async () => {
    const { stub, owner } = await drawn();
    await setSending(stub, 2);
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec("UPDATE meta SET operation = 'send'");
    });

    await evictDurableObject(stub);

    expect((await view(stub, owner)).participants[1]!.delivery).toBe("uncertain");
    const meta = await runInDurableObject(stub, (_i, state) =>
      state.storage.sql.exec<{ operation: string | null }>("SELECT operation FROM meta").one(),
    );
    expect(meta.operation).toBeNull();
  });

  it("marks a claimed record unknown when the batch fails, so it does not block an organizer resend (review M3)", async () => {
    const { stub, owner } = await drawn();
    // A real fault after the claim: SQLite refuses to record `sent`, so recordOutcome throws with
    // the record still `sending`, in the same instance.
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec(
        "CREATE TRIGGER refuse_sent BEFORE UPDATE OF state ON sends WHEN NEW.state = 'sent' BEGIN SELECT RAISE(ABORT, 'test fault'); END",
      );
    });

    await runDurableObjectAlarm(stub);

    const rows = await sends(stub);
    expect(rows[0]).toMatchObject({ participant: 1, state: "unknown", token: null });
    expect(rows.slice(1, 5).map((r) => r.state)).toEqual(Array(4).fill("pending"));

    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec("DROP TRIGGER refuse_sent");
    });
    expect(await stub.organizerResend(owner, { participant: 1 })).toEqual({ kind: "queued", count: 1 });
    const own = (await sends(stub)).filter((r) => r.kind === "santa" && r.participant === 1);
    expect(own.map((r) => r.state)).toEqual(["unknown", "pending"]);
  });

  it("returns 0 on an object that holds nothing", async () => {
    const stub = drawingStub(env, env.DRAWING.newUniqueId().toString())!;
    expect(await runInDurableObject(stub, (_i, state) => markInterruptedSends(state.storage.sql))).toBe(0);
  });
});

describe("recordOutcome", () => {
  it("puts a retry back to pending with a later next_at, then fails it after MAX_SEND_RETRIES", async () => {
    const { stub } = await drawn();
    const token = (await sends(stub))[0]!.token;

    for (let attempt = 0; attempt < MAX_SEND_RETRIES - 1; attempt++) {
      await setSending(stub, 1);
      const now = await runInDurableObject(stub, (instance: Drawing) => {
        const t = Date.now();
        instance.recordOutcome(1, { state: "retry", code: "E_RATE_LIMIT_EXCEEDED" }, t);
        return t;
      });
      const row = (await sends(stub))[0]!;
      expect(row).toMatchObject({
        state: "pending",
        code: "E_RATE_LIMIT_EXCEEDED",
        attempts: attempt + 1,
        next_at: now + retryDelayMs(attempt),
        token,
      });
      expect(row.next_at!).toBeGreaterThan(now);
    }

    await setSending(stub, 1);
    await runInDurableObject(stub, (instance: Drawing) => {
      instance.recordOutcome(1, { state: "retry", code: "E_RATE_LIMIT_EXCEEDED" }, Date.now());
    });
    expect((await sends(stub))[0]).toMatchObject({
      state: "failed",
      code: "E_RATE_LIMIT_EXCEEDED",
      attempts: MAX_SEND_RETRIES,
      token: null,
    });
    // No email ever carried this link.
    expect((await links(stub)).some((l) => l.send_id === 1)).toBe(false);
  });

  it("records failed with its code and drops the undelivered link", async () => {
    const { stub } = await drawn();
    await setSending(stub, 1);
    await runInDurableObject(stub, (instance: Drawing) => {
      instance.recordOutcome(1, { state: "failed", code: "E_RECIPIENT_SUPPRESSED" }, Date.now());
    });
    expect((await sends(stub))[0]).toMatchObject({ state: "failed", code: "E_RECIPIENT_SUPPRESSED", token: null });
    expect((await links(stub)).some((l) => l.send_id === 1)).toBe(false);
  });

  it("records unknown and keeps the link, since the email may have arrived", async () => {
    const { stub } = await drawn();
    await setSending(stub, 1);
    await runInDurableObject(stub, (instance: Drawing) => {
      instance.recordOutcome(1, { state: "unknown" }, Date.now());
    });
    expect((await sends(stub))[0]).toMatchObject({ state: "unknown", code: null, token: null });
    expect((await links(stub)).find((l) => l.send_id === 1)).toMatchObject({ state: "live" });
  });

  it("moves only a claimed record", async () => {
    const { stub } = await drawn();
    await runInDurableObject(stub, (instance: Drawing) => {
      instance.recordOutcome(1, { state: "sent", messageId: "x" }, Date.now());
    });
    expect((await sends(stub))[0]).toMatchObject({ state: "pending" });
  });

  it("on sent, makes the new link live and voids the participant's older link", async () => {
    const { stub } = await drawn();
    await runInDurableObject(stub, (_i, state) => {
      const sql = state.storage.sql;
      sql.exec("UPDATE links SET state = 'pending' WHERE send_id = 1");
      sql.exec("INSERT INTO links (participant, hash, state, send_id) VALUES (1, 'older', 'live', 99)");
      sql.exec("UPDATE sends SET state = 'sending' WHERE id = 1");
    });

    await runInDurableObject(stub, (instance: Drawing) => {
      instance.recordOutcome(1, { state: "sent", messageId: "x" }, Date.now());
    });

    const own = (await links(stub)).filter((l) => l.participant === 1);
    expect(own).toHaveLength(1);
    expect(own[0]).toMatchObject({ send_id: 1, state: "live" });
  });

  it("records a result for a superseded version and applies no link rule", async () => {
    const { stub } = await drawn();
    await runInDurableObject(stub, (_i, state) => {
      const sql = state.storage.sql;
      sql.exec("UPDATE links SET state = 'pending' WHERE send_id = 1");
      sql.exec("INSERT INTO links (participant, hash, state, send_id) VALUES (1, 'older', 'live', 99)");
      sql.exec("UPDATE sends SET state = 'sending' WHERE id = 1");
      sql.exec("UPDATE meta SET version = version + 1");
    });
    const before = (await links(stub)).filter((l) => l.participant === 1);

    await runInDurableObject(stub, (instance: Drawing) => {
      instance.recordOutcome(1, { state: "sent", messageId: "x" }, Date.now());
    });

    expect((await sends(stub))[0]).toMatchObject({ state: "sent", token: null });
    expect((await links(stub)).filter((l) => l.participant === 1)).toEqual(before);
  });

  it("does not retry a superseded record", async () => {
    const { stub } = await drawn();
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec("UPDATE sends SET state = 'sending' WHERE id = 1");
      state.storage.sql.exec("UPDATE meta SET version = version + 1");
    });
    await runInDurableObject(stub, (instance: Drawing) => {
      instance.recordOutcome(1, { state: "retry", code: "E_RATE_LIMIT_EXCEEDED" }, Date.now());
    });
    expect((await sends(stub))[0]).toMatchObject({ state: "failed", code: "E_RATE_LIMIT_EXCEEDED", token: null });
  });
});

/** The organizer's recorded organizer-triggered emails in the rolling 24 hours. */
async function emailUsage(email: string): Promise<number> {
  return runInDurableObject(organizerStub(env, email), (_i, state) =>
    state.storage.sql
      .exec<{ n: number }>("SELECT COALESCE(SUM(count), 0) AS n FROM usage WHERE kind = 'email'")
      .one().n,
  );
}

/** Run the alarm until no pending send of any kind is left; fails if that never happens. */
async function runUntilQuiet(stub: Stub): Promise<number> {
  for (let runs = 1; runs <= 10; runs++) {
    await runDurableObjectAlarm(stub);
    if (!(await sends(stub)).some((r) => r.state === "pending")) return runs;
  }
  throw new Error("pending sends remained after 10 alarm runs");
}

describe("the organizer email cap", () => {
  it("at 299 of 300, fails the whole Santa batch, then sends the draw confirmation as the 300th email", async () => {
    const owner = organizer();
    expect(await organizerStub(env, owner.email).reserveEmails(299, Date.now(), 300)).toBe(true);
    const { stub } = await drawn(owner);

    expect(await runUntilQuiet(stub)).toBeGreaterThan(1);

    const rows = await sends(stub);
    const santa = rows.filter((r) => r.kind === "santa");
    expect(santa).toHaveLength(5);
    for (const row of santa) {
      expect(row).toMatchObject({ state: "failed", code: "E_ORGANIZER_DAILY_CAP", token: null });
    }
    expect(await links(stub)).toEqual([]);
    // The refused batch cost nothing; the confirmation is reserved and sent, filling the cap.
    expect(rows.filter((r) => r.kind !== "santa").map((r) => [r.kind, r.state])).toEqual([["draw_private", "sent"]]);
    expect(await emailUsage(owner.email)).toBe(300);
  });

  it("at 300 of 300, sends no email at all, and records nothing more", async () => {
    const owner = organizer();
    expect(await organizerStub(env, owner.email).reserveEmails(300, Date.now(), 300)).toBe(true);
    const { stub } = await drawn(owner);

    await runUntilQuiet(stub);

    const rows = await sends(stub);
    expect(rows.some((r) => r.state === "sent")).toBe(false);
    for (const row of rows) {
      expect(row).toMatchObject({ state: "failed", code: "E_ORGANIZER_DAILY_CAP", token: null });
    }
    expect(rows.filter((r) => r.kind !== "santa").map((r) => r.kind)).toEqual(["draw_private"]);
    expect(await emailUsage(owner.email)).toBe(300);
  });

  it("reserves the whole batch once when it fits, and refuses the confirmations past the cap", async () => {
    const owner = organizer();
    expect(await organizerStub(env, owner.email).reserveEmails(295, Date.now(), 300)).toBe(true);
    const { stub } = await drawn(owner);

    await runUntilQuiet(stub);

    const rows = await sends(stub);
    expect(rows.filter((r) => r.kind === "santa").map((r) => r.state)).toEqual(Array(5).fill("sent"));
    expect(rows.filter((r) => r.kind !== "santa").map((r) => [r.kind, r.state, r.code])).toEqual([
      ["draw_private", "failed", "E_ORGANIZER_DAILY_CAP"],
      ["all_sent", "failed", "E_ORGANIZER_DAILY_CAP"],
    ]);
    expect(await emailUsage(owner.email)).toBe(300);
  });

  it("fails every email with E_CONFIG, not the daily cap, when the caps snapshot has no email cap (review M4)", async () => {
    const owner = organizer();
    const { stub } = await drawn(owner);
    // A snapshot written without the field, as an older or broken admin configuration would leave it.
    await runInDurableObject(stub, (_i, state) => {
      const { maxOrganizerEmailsPerDay: _omitted, ...rest } = DEFAULT_CAPS;
      state.storage.sql.exec("UPDATE meta SET caps = ?", JSON.stringify(rest));
    });

    await runUntilQuiet(stub);

    const rows = await sends(stub);
    expect(rows.length).toBeGreaterThan(5);
    for (const row of rows) expect(row).toMatchObject({ state: "failed", code: "E_CONFIG", token: null });
    expect(await emailUsage(owner.email)).toBe(0);
  });

  it("keeps E_ORGANIZER_DAILY_CAP for a real cap of 0", async () => {
    const owner = organizer();
    const { stub } = await drawn(owner);
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec("UPDATE meta SET caps = ?", JSON.stringify({ ...DEFAULT_CAPS, maxOrganizerEmailsPerDay: 0 }));
    });

    await runUntilQuiet(stub);

    for (const row of await sends(stub)) expect(row).toMatchObject({ state: "failed", code: "E_ORGANIZER_DAILY_CAP" });
  });

  it("reserves each confirmation once, so a fresh organizer's draw records 5 + 2 emails", async () => {
    const owner = organizer();
    const { stub } = await drawn(owner);

    await runUntilQuiet(stub);

    expect((await sends(stub)).every((r) => r.state === "sent")).toBe(true);
    expect(await emailUsage(owner.email)).toBe(7);
  });

  it("never reserves a record again when it returns to pending after its reservation", async () => {
    const owner = organizer();
    expect(await organizerStub(env, owner.email).reserveEmails(295, Date.now(), 300)).toBe(true);
    const { stub } = await drawn(owner);
    await runDurableObjectAlarm(stub);
    expect(await emailUsage(owner.email)).toBe(300);

    // Row 1 back to a due retry, keeping what its reservation wrote. If it were reserved a second
    // time, the full cap would refuse it and fail it with E_ORGANIZER_DAILY_CAP.
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec(
        "UPDATE sends SET state = 'pending', attempts = 1, token = ? WHERE id = 1",
        "A".repeat(43),
      );
    });

    await runDurableObjectAlarm(stub);

    expect((await sends(stub))[0]).toMatchObject({ state: "sent", code: null, token: null });
    expect(await emailUsage(owner.email)).toBe(300);
  });

  it("never reserves a confirmation again when it returns to pending after its reservation", async () => {
    const owner = organizer();
    expect(await organizerStub(env, owner.email).reserveEmails(293, Date.now(), 300)).toBe(true);
    const { stub } = await drawn(owner);
    await runUntilQuiet(stub);
    expect((await sends(stub)).every((r) => r.state === "sent")).toBe(true);
    expect(await emailUsage(owner.email)).toBe(300);

    // draw_private back to pending, keeping what its reservation wrote.
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec("UPDATE sends SET state = 'pending' WHERE kind = 'draw_private'");
    });

    await runDurableObjectAlarm(stub);

    expect((await sends(stub)).find((r) => r.kind === "draw_private")).toMatchObject({ state: "sent", code: null });
    expect(await emailUsage(owner.email)).toBe(300);
  });
});

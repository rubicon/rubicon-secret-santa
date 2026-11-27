// SPDX-License-Identifier: AGPL-3.0-only
import { DurableObject } from "cloudflare:workers";
import { canManageDrawing, type Caller } from "../core/authz";
import { DAY_MS, type Caps } from "../core/caps";
import { draw } from "../core/draw";
import { cryptoRng } from "../core/random";
import { isWellFormedEmail, normalizeEmail, validateDraft, type DrawingDraft } from "../core/validate";
import { registryStub } from "./registry";

/** `delete_at` = `created_at` + 90 days, fixed at creation (spec section 11). */
export const RETENTION_MS = 90 * DAY_MS;

/** Longest idempotency key accepted by `drawNames`. */
const MAX_IDEMPOTENCY_KEY_LENGTH = 128;

/**
 * How far `create`'s `now` may be from this object's clock. Bounding it keeps `now + RETENTION_MS`
 * a valid alarm time and stops a drawing being created already past `delete_at`.
 */
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

/** First delay before retrying a failed alarm or deletion confirmation; doubles per attempt. */
const RETRY_BASE_MS = 60_000;

export interface CreateInit {
  draft: DrawingDraft;
  organizer: string;
  organizerName: string;
  caps: Caps;
  now: number;
}

export type CreateResult = { ok: true } | { ok: false; error: "exists" | "invalid" };

export type DrawNamesResult =
  | { kind: "drawn" }
  | { kind: "impossible" }
  | { kind: "undecided" }
  | { kind: "busy" }
  | { kind: "not_found" };

export type Delivery = "not_sent" | "sending" | "sent" | "failed" | "uncertain";

/** What an organizer sees. There is deliberately no field that could carry the assignment. */
export interface OrganizerView {
  kind: "view";
  name: string;
  mode: "private";
  drawn: boolean;
  exchangeDate: string | null;
  budget: string | null;
  deleteAt: number;
  participants: Array<{
    id: number;
    name: string;
    label: string | null;
    email: string;
    delivery: Delivery;
    failure: string | null;
  }>;
  organizerEmails: "none" | "all_sent" | "some_failed";
}

interface MetaRow {
  organizer: string;
  name: string;
  mode: string;
  allow_mutual: number;
  exchange_date: string | null;
  budget: string | null;
  delete_at: number;
  version: number;
  operation: string | null;
  op_key: string | null;
  op_result: string | null;
  drawn: number;
}

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS meta (id TEXT, organizer TEXT, organizer_name TEXT, name TEXT, mode TEXT, allow_mutual INTEGER, exchange_date TEXT, budget TEXT, created_at INTEGER, delete_at INTEGER, version INTEGER, operation TEXT, op_key TEXT, op_result TEXT, drawn INTEGER, caps TEXT)",
  "CREATE TABLE IF NOT EXISTS participants (id INTEGER PRIMARY KEY, name TEXT, label TEXT, email TEXT UNIQUE)",
  "CREATE TABLE IF NOT EXISTS exclusions (a INTEGER, b INTEGER)",
  "CREATE TABLE IF NOT EXISTS assignment (giver INTEGER PRIMARY KEY REFERENCES participants(id), recipient INTEGER REFERENCES participants(id))",
  "CREATE TABLE IF NOT EXISTS sends (id INTEGER PRIMARY KEY, kind TEXT CHECK (kind IN ('santa', 'draw_private', 'all_sent')), participant INTEGER, version INTEGER, state TEXT, code TEXT, attempts INTEGER DEFAULT 0, next_at INTEGER, token TEXT)",
];

function isCaller(caller: unknown): caller is Caller {
  return (
    typeof caller === "object" &&
    caller !== null &&
    typeof (caller as Caller).email === "string" &&
    typeof (caller as Caller).isAdmin === "boolean"
  );
}

function isValidInit(init: CreateInit): boolean {
  if (typeof init !== "object" || init === null) return false;
  if (!Number.isInteger(init.now) || Math.abs(init.now - Date.now()) > MAX_CLOCK_SKEW_MS) return false;
  if (typeof init.organizer !== "string" || !isWellFormedEmail(normalizeEmail(init.organizer))) return false;
  if (typeof init.organizerName !== "string") return false;
  // Fail closed: validateDraft treats a NaN cap as no cap at all.
  const cap = init.caps?.maxParticipants;
  if (!Number.isInteger(cap) || cap < 0) return false;
  return validateDraft(init.draft, cap).length === 0;
}

function deliveryOf(state: string | undefined): Delivery {
  switch (state) {
    case undefined:
      return "not_sent";
    case "pending":
    case "sending":
      return "sending";
    case "sent":
      return "sent";
    case "failed":
      return "failed";
    default:
      return "uncertain";
  }
}

/**
 * One Drawing object per drawing, keyed by a unique id (spec section 11). It holds the settings,
 * participants, exclusions, assignment and send records until `delete_at`.
 *
 * Nothing is stored until `create`: the schema is created inside `create`'s transaction, so a
 * request for an id that was never created (or was already deleted) leaves storage empty.
 *
 * Every state change is one synchronous `transactionSync` block with no `await` inside, so
 * concurrent requests cannot interleave inside a check-and-write (spec section 10).
 */
export class Drawing extends DurableObject<Env> {
  /** Failed retries since the last success, for backoff only; a fresh instance starts again at 0. */
  private retries = 0;

  async create(init: CreateInit): Promise<CreateResult> {
    if (await this.expireIfDue(Date.now())) return { ok: false, error: "exists" };
    if (!isValidInit(init)) return { ok: false, error: "invalid" };

    const { draft, caps, now } = init;
    const deleteAt = now + RETENTION_MS;
    const created = this.ctx.storage.transactionSync((): boolean => {
      if (this.readMeta() !== null) return false;
      const sql = this.ctx.storage.sql;
      for (const statement of SCHEMA) sql.exec(statement);
      sql.exec(
        "INSERT INTO meta (id, organizer, organizer_name, name, mode, allow_mutual, exchange_date, budget, created_at, delete_at, version, operation, op_key, op_result, drawn, caps) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, NULL, 0, ?)",
        this.ctx.id.toString(),
        normalizeEmail(init.organizer),
        init.organizerName.trim(),
        draft.name.trim(),
        draft.mode,
        draft.allowMutual ? 1 : 0,
        draft.exchangeDate,
        draft.budget,
        now,
        deleteAt,
        JSON.stringify(caps),
      );
      draft.participants.forEach((p, i) => {
        const label = typeof p.label === "string" && p.label.trim().length > 0 ? p.label.trim() : null;
        sql.exec(
          "INSERT INTO participants (id, name, label, email) VALUES (?, ?, ?, ?)",
          i + 1,
          p.name.trim(),
          label,
          normalizeEmail(p.email),
        );
      });
      for (const [a, b] of draft.exclusions) {
        sql.exec("INSERT INTO exclusions (a, b) VALUES (?, ?)", a + 1, b + 1);
      }
      return true;
    });
    if (!created) return { ok: false, error: "exists" };
    await this.ctx.storage.setAlarm(deleteAt);
    return { ok: true };
  }

  /**
   * Draw the names, once. A repeated request with the same key gets the stored result; any other
   * request after a draw is refused. `impossible` and `undecided` write nothing, so a later request
   * may try again.
   */
  async drawNames(caller: Caller, idemKey: string): Promise<DrawNamesResult> {
    if (await this.expireIfDue(Date.now())) return { kind: "not_found" };
    const meta = this.readMeta();
    if (meta === null || !this.authorized(caller, meta)) return { kind: "not_found" };
    if (
      typeof idemKey !== "string" ||
      idemKey.length === 0 ||
      idemKey.length > MAX_IDEMPOTENCY_KEY_LENGTH
    ) {
      return { kind: "busy" };
    }

    let drewNow = false;
    const result = this.ctx.storage.transactionSync((): DrawNamesResult => {
      const m = this.readMeta();
      if (m === null) return { kind: "not_found" };
      // `operation` is set only while a multi-step operation (a later task's send batch or edit)
      // is in progress; the draw itself completes inside this transaction and leaves it NULL.
      if (m.operation !== null || m.drawn === 1) {
        return m.op_key === idemKey ? storedResult(m.op_result) : { kind: "busy" };
      }

      const sql = this.ctx.storage.sql;
      const ids = sql
        .exec<{ id: number }>("SELECT id FROM participants ORDER BY id")
        .toArray()
        .map((r) => r.id);
      const indexOf = new Map(ids.map((id, i) => [id, i]));
      const excluded = sql
        .exec<{ a: number; b: number }>("SELECT a, b FROM exclusions")
        .toArray()
        .map((r): [number, number] => [indexOf.get(r.a)!, indexOf.get(r.b)!]);

      const outcome = draw({ n: ids.length, excluded, allowMutual: m.allow_mutual === 1 }, cryptoRng);
      if (outcome.kind !== "ok") return { kind: outcome.kind };

      const version = m.version + 1;
      outcome.recipientOf.forEach((recipient, giver) => {
        sql.exec("INSERT INTO assignment (giver, recipient) VALUES (?, ?)", ids[giver]!, ids[recipient]!);
      });
      for (const id of ids) {
        sql.exec(
          "INSERT INTO sends (kind, participant, version, state, token) VALUES ('santa', ?, ?, 'pending', NULL)",
          id,
          version,
        );
      }
      sql.exec(
        "UPDATE meta SET version = ?, drawn = 1, operation = NULL, op_key = ?, op_result = ?",
        version,
        idemKey,
        JSON.stringify({ kind: "drawn" }),
      );
      drewNow = true;
      return { kind: "drawn" };
    });
    // The alarm runs the sends (spec section 10: sends run in the alarm, not in the request).
    if (drewNow) await this.ctx.storage.setAlarm(Date.now());
    return result;
  }

  async organizerView(caller: Caller): Promise<OrganizerView | { kind: "not_found" }> {
    if (await this.expireIfDue(Date.now())) return { kind: "not_found" };
    const meta = this.readMeta();
    if (meta === null || !this.authorized(caller, meta)) return { kind: "not_found" };

    const sql = this.ctx.storage.sql;
    // Each person's row shows only their own Santa delivery for the current assignment.
    const santa = new Map<number, { state: string; code: string | null }>();
    for (const row of sql
      .exec<{ participant: number; state: string; code: string | null }>(
        "SELECT participant, state, code FROM sends WHERE kind = 'santa' AND version = ? ORDER BY id",
        meta.version,
      )
      .toArray()) {
      santa.set(row.participant, { state: row.state, code: row.code });
    }
    const participants = sql
      .exec<{ id: number; name: string; label: string | null; email: string }>(
        "SELECT id, name, label, email FROM participants ORDER BY id",
      )
      .toArray()
      .map((p) => {
        const send = santa.get(p.id);
        const delivery = deliveryOf(send?.state);
        return {
          id: p.id,
          name: p.name,
          label: p.label,
          email: p.email,
          delivery,
          failure: delivery === "failed" ? (send?.code ?? null) : null,
        };
      });

    const organizerStates = sql
      .exec<{ state: string }>(
        "SELECT state FROM sends WHERE kind IN ('draw_private', 'all_sent') AND version = ?",
        meta.version,
      )
      .toArray()
      .map((r) => r.state);
    let organizerEmails: OrganizerView["organizerEmails"] = "none";
    if (organizerStates.some((s) => s === "failed" || s === "unknown")) organizerEmails = "some_failed";
    else if (organizerStates.length > 0 && organizerStates.every((s) => s === "sent")) {
      organizerEmails = "all_sent";
    }

    return {
      kind: "view",
      name: meta.name,
      mode: "private",
      drawn: meta.drawn === 1,
      exchangeDate: meta.exchange_date,
      budget: meta.budget,
      deleteAt: meta.delete_at,
      participants,
      organizerEmails,
    };
  }

  /**
   * Delete now, through the same work-list path as the 90-day rule: mark the registry entry due,
   * purge, then confirm. "deleted" is returned only once `deleteAll()` has returned.
   */
  async deleteNow(caller: Caller): Promise<"deleted" | "not_found"> {
    const now = Date.now();
    if (await this.expireIfDue(now)) return "not_found";
    const meta = this.readMeta();
    if (meta === null || !this.authorized(caller, meta)) return "not_found";
    try {
      // Either outcome continues to the purge: refusing to delete because the registry refused or
      // was unreachable would leave the drawing alive. If the entry was not marked due, the
      // confirmation below still removes it, and a failed confirmation leaves this object a
      // retry alarm, so the entry never depends on the registry's own alarm alone.
      await registryStub(this.env).markDueNow(this.ctx.id.toString(), now);
    } catch {
      // Same as a refusal: carry on to the purge.
    }
    await this.deleteEverything();
    return "deleted";
  }

  /**
   * Delete everything this object stores. `deleteAll()` is atomic for SQLite-backed objects and,
   * with a compatibility date of 2026-02-24 or later, also clears any alarm. Safe on an object
   * that holds nothing, and writes nothing. It makes no outgoing call, because the registry calls
   * it from its own alarm.
   */
  async purge(): Promise<"empty"> {
    await this.ctx.storage.deleteAll();
    return "empty";
  }

  /**
   * Past `delete_at`: purge, then confirm with the registry. On an object already purged (a
   * confirmation that failed earlier): confirm again. Otherwise run sends (a later task) and set
   * the next alarm. Every path catches its errors and leaves an alarm set when work remains, so
   * the runtime's six retries never run out.
   */
  async alarm(): Promise<void> {
    try {
      const meta = this.readMeta();
      if (meta === null) {
        await this.confirmDeleted();
        return;
      }
      if (Date.now() >= meta.delete_at) {
        await this.deleteEverything();
        return;
      }
      // Sends arrive with the sending task; until then the next alarm is the deletion.
      await this.ctx.storage.setAlarm(meta.delete_at);
      this.retries = 0;
    } catch {
      await this.ctx.storage.setAlarm(Date.now() + this.nextRetryDelay());
    }
  }

  /** Past `delete_at`: delete everything, tell the registry, and report true. */
  private async expireIfDue(now: number): Promise<boolean> {
    const meta = this.readMeta();
    if (meta === null || now < meta.delete_at) return false;
    await this.deleteEverything();
    return true;
  }

  private async deleteEverything(): Promise<void> {
    await this.ctx.storage.deleteAll();
    await this.confirmDeleted();
  }

  /**
   * Ask the registry to drop its entry and the organizer's index entry. On failure the storage is
   * already empty, so only an alarm is left behind to try again.
   */
  private async confirmDeleted(): Promise<void> {
    let ok = false;
    try {
      ok = (await registryStub(this.env).confirmDeleted(this.ctx.id.toString())).ok;
    } catch {
      ok = false;
    }
    if (ok) {
      this.retries = 0;
      return;
    }
    await this.ctx.storage.setAlarm(Date.now() + this.nextRetryDelay());
  }

  private nextRetryDelay(): number {
    const delay = Math.min(RETRY_BASE_MS * 2 ** this.retries, DAY_MS);
    this.retries += 1;
    return delay;
  }

  private authorized(caller: Caller, meta: MetaRow): boolean {
    return isCaller(caller) && canManageDrawing(caller, meta.organizer);
  }

  /** The settings row, or null when nothing has been created (or everything was deleted). */
  private readMeta(): MetaRow | null {
    const sql = this.ctx.storage.sql;
    const table = sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").toArray();
    if (table.length === 0) return null;
    const rows = sql
      .exec<MetaRow & Record<string, SqlStorageValue>>(
        "SELECT organizer, name, mode, allow_mutual, exchange_date, budget, delete_at, version, operation, op_key, op_result, drawn FROM meta LIMIT 1",
      )
      .toArray();
    return rows[0] ?? null;
  }
}

function storedResult(raw: string | null): DrawNamesResult {
  if (raw === null) return { kind: "busy" };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && (parsed as { kind?: unknown }).kind === "drawn") {
      return { kind: "drawn" };
    }
  } catch {
    // A stored result that does not parse is treated as no result.
  }
  return { kind: "busy" };
}

/** The stub for a drawing id, or null when the string is not a valid Drawing object id. */
export function drawingStub(env: Env, id: string): DurableObjectStub<Drawing> | null {
  let objectId: DurableObjectId;
  try {
    objectId = env.DRAWING.idFromString(id);
  } catch {
    return null;
  }
  return env.DRAWING.get(objectId);
}

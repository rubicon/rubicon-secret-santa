// SPDX-License-Identifier: AGPL-3.0-only
import { DurableObject } from "cloudflare:workers";
import { canManageDrawing, type Caller } from "../core/authz";
import { DAY_MS, type Caps } from "../core/caps";
import { draw } from "../core/draw";
import { cryptoRng } from "../core/random";
import {
  MAX_SEND_RETRIES,
  canTransition,
  retryDelayMs,
  type SendOutcome,
  type SendState,
} from "../core/send-state";
import { renderEmail, type Template, type TemplateKind } from "../core/templates";
import { generateToken, hashToken, matchLink } from "../core/token";
import { isWellFormedEmail, normalizeEmail, validateDraft, type DrawingDraft } from "../core/validate";
import { sendEmail, type OutboundEmail } from "../email/mailer";
import { parseConfig, type AppConfig } from "../env";
import { organizerStub } from "./organizer";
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

/** The `operation` value while the alarm's send batch runs. */
const SEND_OPERATION = "send";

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

export type MatchResult =
  | { kind: "match"; drawingName: string; exchangeDate: string | null; budget: string | null; recipientName: string }
  | { kind: "not_found" };

export type SelfResendResult = { kind: "queued" } | { kind: "limited" } | { kind: "not_found" };

export type ResendTarget = { participant: number } | "failed_or_uncertain";

export type OrganizerResendResult = { kind: "queued"; count: number } | { kind: "not_found" } | { kind: "limited" };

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
  // origin: who triggered a Santa record; required on Santa records and NULL on organizer-addressed
  // ones, so a Santa insert that forgets it fails instead of dropping out of organizer status.
  "CREATE TABLE IF NOT EXISTS sends (id INTEGER PRIMARY KEY, kind TEXT CHECK (kind IN ('santa', 'draw_private', 'all_sent')), participant INTEGER, version INTEGER, state TEXT, code TEXT, attempts INTEGER DEFAULT 0, next_at INTEGER, token TEXT, origin TEXT CHECK (origin IN ('draw', 'organizer', 'self')), CHECK ((kind = 'santa') = (origin IS NOT NULL)))",
  "CREATE TABLE IF NOT EXISTS links (id INTEGER PRIMARY KEY, participant INTEGER REFERENCES participants(id), hash TEXT UNIQUE, state TEXT CHECK (state IN ('live', 'pending')), send_id INTEGER)",
  "CREATE TABLE IF NOT EXISTS resend_log (participant INTEGER, at INTEGER)",
];

/** Who triggered a Santa record. */
type Origin = "draw" | "organizer" | "self";

/** A stored token hash: SHA-256 as lowercase hex. */
const HASH_PATTERN = /^[0-9a-f]{64}$/;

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
  return validateDraft(init.draft, cap, init.now + RETENTION_MS).length === 0;
}

/** The name a participant is shown by; the label tells apart two people with the same name (spec 9). */
function displayName(name: string, label: string | null): string {
  return label === null ? name : `${name} (${label})`;
}

function isValidTarget(target: unknown): target is ResendTarget {
  if (target === "failed_or_uncertain") return true;
  return (
    typeof target === "object" &&
    target !== null &&
    Number.isInteger((target as { participant?: unknown }).participant)
  );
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

  /**
   * Storage only. A fresh instance means the previous one stopped, possibly mid-send: every record
   * still `sending` becomes `unknown` (never resent automatically), and a send batch's `operation`
   * flag, which only the stopped instance could clear, is cleared. Writes nothing on an object that
   * was never created.
   */
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    if (!hasTable(sql, "meta")) return;
    ctx.storage.transactionSync(() => {
      markInterruptedSends(sql);
      sql.exec("UPDATE meta SET operation = NULL WHERE operation = ?", SEND_OPERATION);
    });
  }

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

    // Each participant's private link. Hashing is asynchronous, so it runs before the transaction;
    // the transaction re-checks everything, and unused links from a refused draw are dropped.
    let links: Map<number, { token: string; hash: string }> | null = null;
    if (meta.operation === null && meta.drawn === 0) {
      const ids = this.participantIds();
      const tokens = ids.map(() => generateToken());
      const hashes = await Promise.all(tokens.map((t) => hashToken(t)));
      links = new Map(ids.map((id, i) => [id, { token: tokens[i]!, hash: hashes[i]! }]));
    }

    let drewNow = false;
    const result = this.ctx.storage.transactionSync((): DrawNamesResult => {
      const m = this.readMeta();
      if (m === null) return { kind: "not_found" };
      // `operation` is set while a multi-step operation (the alarm's send batch, a later task's
      // edit) is in progress; the draw itself completes inside this transaction and leaves it NULL.
      if (m.operation !== null || m.drawn === 1) {
        return m.op_key === idemKey ? storedResult(m.op_result) : { kind: "busy" };
      }

      const sql = this.ctx.storage.sql;
      const ids = this.participantIds();
      if (links === null || ids.length !== links.size || !ids.every((id) => links!.has(id))) {
        return { kind: "busy" };
      }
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
        const link = links.get(id)!;
        // next_at stays NULL: the alarm reserves a Santa row against the organizer email cap
        // while its next_at is NULL, then sets it (see sendDue).
        const sendId = sql
          .exec<{ id: number }>(
            "INSERT INTO sends (kind, participant, version, state, token, origin) VALUES ('santa', ?, ?, 'pending', ?, 'draw') RETURNING id",
            id,
            version,
            link.token,
          )
          .one().id;
        // The first link for a participant is live at once; there is no older link to keep.
        sql.exec(
          "INSERT INTO links (participant, hash, state, send_id) VALUES (?, ?, 'live', ?)",
          id,
          link.hash,
          sendId,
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
    // The alarm runs the sends (spec section 10: sends run in the alarm, not in the request). A
    // repeated request re-arms it too, in case the first one stopped before setting it.
    if (drewNow || result.kind === "drawn") await this.armSendAlarm();
    return result;
  }

  async organizerView(caller: Caller): Promise<OrganizerView | { kind: "not_found" }> {
    if (await this.expireIfDue(Date.now())) return { kind: "not_found" };
    const meta = this.readMeta();
    if (meta === null || !this.authorized(caller, meta)) return { kind: "not_found" };

    const sql = this.ctx.storage.sql;
    const santa = this.organizerDelivery(meta.version);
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
   * The match page (spec section 8). A `live` or `pending` link's hash gives the drawing details and
   * that participant's recipient, and nothing else. An unknown hash, a removed link, malformed
   * input and any request past `delete_at` all get the identical not_found.
   */
  async lookupMatch(tokenHash: string): Promise<MatchResult> {
    if (await this.expireIfDue(Date.now())) return { kind: "not_found" };
    if (typeof tokenHash !== "string" || !HASH_PATTERN.test(tokenHash)) return { kind: "not_found" };
    const meta = this.readMeta();
    if (meta === null || meta.drawn !== 1) return { kind: "not_found" };
    const recipient = this.ctx.storage.sql
      .exec<{ name: string; label: string | null }>(
        "SELECT p.name, p.label FROM links l JOIN assignment a ON a.giver = l.participant JOIN participants p ON p.id = a.recipient WHERE l.hash = ? AND l.state IN ('live', 'pending')",
        tokenHash,
      )
      .toArray()[0];
    if (recipient === undefined) return { kind: "not_found" };
    return {
      kind: "match",
      drawingName: meta.name,
      exchangeDate: meta.exchange_date,
      budget: meta.budget,
      recipientName: displayName(recipient.name, recipient.label),
    };
  }

  /**
   * "Email this to me again" (spec section 8): the link's own participant, to the stored address,
   * with a fresh link. The caps (rolling 24 hours, per participant and per drawing) are checked
   * and the request appended to `resend_log` in one synchronous transaction, with rows older than
   * the window pruned in the same write, and before anything is queued. Every accepted request is
   * logged, including one that coalesces onto an email already queued. The record is queued with
   * `next_at` set, which marks it as not to be reserved against the organizer email cap: it is
   * participant-triggered. A request from a `pending` link whose email ended `unknown` first makes
   * that link the live one (Ruling R).
   */
  async selfResend(tokenHash: string, now: number): Promise<SelfResendResult> {
    if (await this.expireIfDue(Date.now())) return { kind: "not_found" };
    if (typeof tokenHash !== "string" || !HASH_PATTERN.test(tokenHash) || !Number.isInteger(now)) {
      return { kind: "not_found" };
    }
    const meta = this.readMeta();
    if (meta === null || meta.drawn !== 1) return { kind: "not_found" };
    // Hashing is asynchronous, so the fresh link is made before the transaction.
    const token = generateToken();
    const hash = await hashToken(token);

    const result = this.ctx.storage.transactionSync((): SelfResendResult => {
      const m = this.readMeta();
      if (m === null || m.drawn !== 1) return { kind: "not_found" };
      const sql = this.ctx.storage.sql;
      const link = sql
        .exec<{ id: number; participant: number; state: string; send_state: string | null }>(
          "SELECT l.id, l.participant, l.state, s.state AS send_state FROM links l LEFT JOIN sends s ON s.id = l.send_id WHERE l.hash = ? AND l.state IN ('live', 'pending')",
          tokenHash,
        )
        .toArray()[0];
      if (link === undefined) return { kind: "not_found" };
      if (!resendAllowed(m)) return { kind: "limited" };
      const caps = this.selfResendCaps();
      if (caps === null) return { kind: "limited" };

      // The window is withinWindow's: after now - DAY_MS, and not in the future.
      sql.exec("DELETE FROM resend_log WHERE at <= ?", now - DAY_MS);
      const used = (participant: number | null): number =>
        sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM resend_log WHERE at > ? AND at <= ? AND (? IS NULL OR participant = ?)",
            now - DAY_MS,
            now,
            participant,
            participant,
          )
          .one().n;
      const people = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM participants").one().n;
      if (used(link.participant) + 1 > caps.perParticipant || used(null) + 1 > caps.perDrawingFactor * people) {
        return { kind: "limited" };
      }
      sql.exec("INSERT INTO resend_log (participant, at) VALUES (?, ?)", link.participant, now);
      if (link.state === "pending" && link.send_state === "unknown") {
        // Ruling R: the holder of a link whose email ended `unknown` proves that email arrived. The
        // link becomes the live one and the older live link is voided, as a `sent` outcome would do,
        // so the link in hand keeps working until a newer email is sent. Only links change: the
        // record stays `unknown`, so the organizer's view is unchanged (Ruling K).
        sql.exec("DELETE FROM links WHERE participant = ? AND id != ?", link.participant, link.id);
        sql.exec("UPDATE links SET state = 'live' WHERE id = ?", link.id);
      }
      this.queueResend(m.version, link.participant, token, hash, "self", now);
      return { kind: "queued" };
    });
    if (result.kind === "queued") await this.armSendAlarm();
    return result;
  }

  /**
   * Resend without redraw (spec section 9), to one participant or to every participant whose
   * organizer-facing delivery (organizerDelivery) is `failed` or `unknown`. Reuses the stored assignment with a fresh link.
   * Records are queued with `next_at` NULL, so the alarm reserves each once against the organizer
   * email cap; a refusal there fails the record with E_ORGANIZER_DAILY_CAP and keeps the old link.
   * `count` is the number of participants whose email is now queued or already in flight.
   * `limited` only while another operation (an edit) holds the flag.
   */
  async organizerResend(caller: Caller, target: ResendTarget): Promise<OrganizerResendResult> {
    if (await this.expireIfDue(Date.now())) return { kind: "not_found" };
    const meta = this.readMeta();
    if (meta === null || !this.authorized(caller, meta) || meta.drawn !== 1) return { kind: "not_found" };
    if (!isValidTarget(target)) return { kind: "not_found" };
    const everyone = target === "failed_or_uncertain";
    const candidates = this.participantIds().filter((id) => everyone || id === target.participant);
    if (candidates.length === 0) return { kind: "not_found" };
    const tokens = candidates.map(() => generateToken());
    const hashes = await Promise.all(tokens.map((t) => hashToken(t)));

    const result = this.ctx.storage.transactionSync((): OrganizerResendResult => {
      const m = this.readMeta();
      if (m === null || m.drawn !== 1) return { kind: "not_found" };
      if (!resendAllowed(m)) return { kind: "limited" };
      const delivery = this.organizerDelivery(m.version);
      let count = 0;
      candidates.forEach((id, i) => {
        if (everyone) {
          const state = delivery.get(id)?.state;
          if (state !== "failed" && state !== "unknown") return;
        }
        this.queueResend(m.version, id, tokens[i]!, hashes[i]!, "organizer");
        count += 1;
      });
      return { kind: "queued", count };
    });
    if (result.kind === "queued" && result.count > 0) await this.armSendAlarm();
    return result;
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
   * The email for one send record. A Santa message needs the record's raw token, which exists only
   * while the record is `pending` or `sending`; organizer-addressed kinds read only counts. The
   * alarm uses the same composition with templates and config read once per batch.
   */
  async buildMessage(sendId: number): Promise<OutboundEmail> {
    const config = parseConfig(this.env);
    const templates = await registryStub(this.env).getTemplates();
    return this.composeMessage(sendId, templates, config);
  }

  /**
   * Record the result of one send. The only code that moves a claimed record out of `sending`,
   * and the only place link rules run. A result for a superseded version is recorded and triggers
   * nothing: no link change, and no retry.
   */
  recordOutcome(sendId: number, outcome: SendOutcome, now: number): void {
    this.ctx.storage.transactionSync(() => this.applyOutcome(sendId, outcome, now));
  }

  /**
   * Past `delete_at`: purge, then confirm with the registry. On an object already purged (a
   * confirmation that failed earlier): confirm again. Otherwise run one send batch and set the next
   * alarm to the earliest pending send, capped at `delete_at`. Every path catches its errors and
   * leaves an alarm set when work remains, so the runtime's six retries never run out.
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
      const ran = await this.runSendBatch();
      // Read storage right before setting the alarm, with no await in between, so a draw that
      // committed during the batch is seen and its alarm is not pushed back.
      const after = this.readMeta();
      // Deleted during the batch: deleteNow confirmed, and left its own retry alarm if needed.
      if (after === null) return;
      const now = Date.now();
      // Another operation held the flag: try again shortly.
      const next = ran ? this.nextAlarmAt(after, now) : Math.min(now + RETRY_BASE_MS, after.delete_at);
      await this.ctx.storage.setAlarm(next);
      this.retries = 0;
    } catch {
      // A record this batch claimed and left `sending` would otherwise stay so while this instance
      // lives, and block resends to that participant (review M3). Alarms never overlap, so every
      // `sending` record is this batch's. `unknown` is never resent automatically.
      try {
        const sql = this.ctx.storage.sql;
        this.ctx.storage.transactionSync(() => markInterruptedSends(sql));
      } catch {
        // The retry alarm below is still set.
      }
      await this.ctx.storage.setAlarm(this.capAtDeleteAt(Date.now() + this.nextRetryDelay()));
    }
  }

  /**
   * One send batch under the `operation` flag (spec section 10, "Concurrency guards"), so a draw
   * or edit that arrives while it awaits a send is refused. The flag is cleared on every exit; the
   * constructor clears it if the instance stops mid-batch. No `blockConcurrencyWhile` is held.
   * False when another operation holds the flag.
   */
  private async runSendBatch(): Promise<boolean> {
    const sql = this.ctx.storage.sql;
    const started = this.ctx.storage.transactionSync((): boolean => {
      const m = this.readMeta();
      if (m === null || m.operation !== null) return false;
      sql.exec("UPDATE meta SET operation = ?", SEND_OPERATION);
      return true;
    });
    if (!started) return false;
    try {
      await this.sendDue();
    } finally {
      if (this.readMeta() !== null) {
        sql.exec("UPDATE meta SET operation = NULL WHERE operation = ?", SEND_OPERATION);
      }
    }
    return true;
  }

  /**
   * Send every due `pending` record of the current version, then queue the organizer
   * confirmations. Everything that can fail without sending (config, templates, the cap
   * reservation) runs before any record is claimed, so a failure there leaves every record
   * `pending` for the retry alarm.
   */
  private async sendDue(): Promise<void> {
    const sql = this.ctx.storage.sql;
    const meta = this.readMeta();
    if (meta === null) return;
    const now = Date.now();
    // COALESCE: a Santa record not yet reserved has a NULL next_at and is due at once.
    const due = sql
      .exec<{ id: number; kind: string; next_at: number | null }>(
        "SELECT id, kind, next_at FROM sends WHERE state = 'pending' AND version = ? AND COALESCE(next_at, 0) <= ? ORDER BY id",
        meta.version,
        now,
      )
      .toArray();
    if (due.length > 0) {
      const config = parseConfig(this.env);
      const templates = await registryStub(this.env).getTemplates();
      await this.reserveSantaBatch(meta, due, now);
      const allowed = this.allowedRecipients(meta);
      for (const row of due) {
        if (row.kind !== "santa" && row.next_at === null && !(await this.reserveConfirmation(meta, row.id))) {
          continue;
        }
        if (!this.ctx.storage.transactionSync(() => this.claimRow(row.id))) continue;
        // Make the claim durable before the email can leave. Output gates are documented to hold
        // only "outgoing network messages (responses, fetch requests)"
        // (https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/),
        // not a send_email binding call. sync() "will resolve when [pending writes] complete"
        // (https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/). Without it, a
        // failed claim write could reset the object with the record still pending, and the email
        // would go out twice.
        await this.ctx.storage.sync();
        if (this.readMeta() === null) return;
        let msg: OutboundEmail;
        try {
          msg = this.composeMessage(row.id, templates, config);
        } catch {
          this.recordOutcome(row.id, { state: "failed", code: "E_BUILD_FAILED" }, Date.now());
          continue;
        }
        const outcome = await sendEmail(this.env.EMAIL, msg, allowed, config.sender);
        if (this.readMeta() === null) return;
        this.recordOutcome(row.id, outcome, Date.now());
      }
    }
    this.queueOrganizerEmails();
  }

  /**
   * Reserve every due Santa record that has not been reserved yet (next_at NULL) against the
   * organizer's rolling 24-hour email cap, all or nothing. Accepted: each gets next_at = now, which
   * marks it reserved, so a retry is never counted twice. Refused: each is claimed and failed with
   * E_ORGANIZER_DAILY_CAP in one write. Organizer confirmations are reserved one at a time, just
   * before their claim (reserveConfirmation), with the same marker. A later task's organizer resend
   * must set next_at back to NULL to be reserved.
   */
  private async reserveSantaBatch(
    meta: MetaRow,
    due: Array<{ id: number; kind: string; next_at: number | null }>,
    now: number,
  ): Promise<void> {
    const unreserved = due.filter((r) => r.kind === "santa" && r.next_at === null).map((r) => r.id);
    // reserveEmails refuses a count of 0, so it is never called for an empty batch.
    if (unreserved.length === 0) return;
    const cap = this.organizerEmailCap();
    const ok =
      cap !== null && (await organizerStub(this.env, meta.organizer).reserveEmails(unreserved.length, now, cap));
    const code = cap === null ? "E_CONFIG" : "E_ORGANIZER_DAILY_CAP";
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      for (const id of unreserved) {
        if (ok) {
          sql.exec("UPDATE sends SET next_at = ? WHERE id = ? AND state = 'pending' AND next_at IS NULL", now, id);
        } else if (this.claimRow(id)) {
          this.applyOutcome(id, { state: "failed", code }, now);
        }
      }
    });
  }

  /**
   * Reserve one organizer confirmation against the organizer email cap (spec section 8 counts the
   * draw among organizer-triggered emails), once per record: accepted sets next_at = now, the same
   * marker as a Santa record; refused claims and fails it with E_ORGANIZER_DAILY_CAP, so nothing is
   * sent. True when it may be sent.
   */
  private async reserveConfirmation(meta: MetaRow, sendId: number): Promise<boolean> {
    const now = Date.now();
    const cap = this.organizerEmailCap();
    const ok = cap !== null && (await organizerStub(this.env, meta.organizer).reserveEmails(1, now, cap));
    const code = cap === null ? "E_CONFIG" : "E_ORGANIZER_DAILY_CAP";
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      if (ok) {
        sql.exec("UPDATE sends SET next_at = ? WHERE id = ? AND state = 'pending' AND next_at IS NULL", now, sendId);
      } else if (this.claimRow(sendId)) {
        this.applyOutcome(sendId, { state: "failed", code }, now);
      }
    });
    return ok;
  }

  /** Claim a record, pending -> sending. Must run inside a synchronous transaction. */
  private claimRow(sendId: number): boolean {
    const sql = this.ctx.storage.sql;
    const row = sql.exec<{ state: string }>("SELECT state FROM sends WHERE id = ?", sendId).toArray()[0];
    if (row === undefined || !isSendState(row.state) || !canTransition(row.state, "sending")) return false;
    sql.exec("UPDATE sends SET state = 'sending' WHERE id = ?", sendId);
    return true;
  }

  /**
   * Must run inside a synchronous transaction. The raw token is nulled in the same write that
   * records the outcome, except on a retry, which goes back to `pending` and reuses it.
   */
  private applyOutcome(sendId: number, outcome: SendOutcome, now: number): void {
    const sql = this.ctx.storage.sql;
    const meta = this.readMeta();
    if (meta === null) return;
    const row = sql
      .exec<{ kind: string; version: number; state: string; attempts: number }>(
        "SELECT kind, version, state, attempts FROM sends WHERE id = ?",
        sendId,
      )
      .toArray()[0];
    if (row === undefined || row.state !== "sending") return;
    const current = row.version === meta.version;

    if (outcome.state === "retry") {
      const attempts = row.attempts + 1;
      if (current && attempts < MAX_SEND_RETRIES) {
        sql.exec(
          "UPDATE sends SET state = 'pending', code = ?, attempts = ?, next_at = ? WHERE id = ?",
          outcome.code,
          attempts,
          now + retryDelayMs(row.attempts),
          sendId,
        );
        return;
      }
      sql.exec(
        "UPDATE sends SET state = 'failed', code = ?, attempts = ?, token = NULL WHERE id = ?",
        outcome.code,
        attempts,
        sendId,
      );
      if (current) this.applyLinkRule(sendId, "failed");
      return;
    }

    const state: SendState =
      outcome.state === "sent" ? "sent" : outcome.state === "failed" ? "failed" : "unknown";
    const code = outcome.state === "failed" ? outcome.code : null;
    if (!canTransition("sending", state)) return;
    sql.exec("UPDATE sends SET state = ?, code = ?, token = NULL WHERE id = ?", state, code, sendId);
    if (current && row.kind === "santa") this.applyLinkRule(sendId, state);
  }

  /**
   * Spec section 8, private links. Sent: this record's link becomes live and the participant's
   * older link is voided. Failed: no email carried this record's link, so it is dropped and any
   * older link stays valid. Unknown: the email may have arrived, so every link stays as it is.
   */
  private applyLinkRule(sendId: number, state: SendState): void {
    const sql = this.ctx.storage.sql;
    const link = sql
      .exec<{ id: number; participant: number }>("SELECT id, participant FROM links WHERE send_id = ?", sendId)
      .toArray()[0];
    if (link === undefined) return;
    if (state === "sent") {
      sql.exec("DELETE FROM links WHERE participant = ? AND id != ?", link.participant, link.id);
      sql.exec("UPDATE links SET state = 'live' WHERE id = ?", link.id);
    } else if (state === "failed") {
      sql.exec("DELETE FROM links WHERE id = ?", link.id);
    }
  }

  /**
   * Queue one draw confirmation per version once its Santa records exist, and one all-sent
   * confirmation once every participant's organizer-facing delivery is `sent`. Queued with next_at NULL: due at
   * once, and not yet reserved against the cap.
   */
  private queueOrganizerEmails(): void {
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      const meta = this.readMeta();
      if (meta === null || meta.drawn !== 1) return;
      const v = meta.version;
      const delivery = [...this.organizerDelivery(v).values()];
      if (delivery.length === 0) return;
      const exists = (kind: TemplateKind): boolean =>
        sql.exec("SELECT 1 FROM sends WHERE kind = ? AND version = ? LIMIT 1", kind, v).toArray().length > 0;
      const queue = (kind: TemplateKind): void => {
        sql.exec(
          "INSERT INTO sends (kind, participant, version, state, next_at) VALUES (?, NULL, ?, 'pending', NULL)",
          kind,
          v,
        );
      };
      if (!exists("draw_private")) queue("draw_private");
      if (delivery.every((d) => d.state === "sent") && !exists("all_sent")) queue("all_sent");
    });
  }

  /**
   * What the organizer may see of each participant's delivery in a version (Ruling K; spec 9, "own
   * original delivery"). Built only from records the organizer triggered, the draw's and their own
   * resends, so a participant's self-resend never shows: `sent` when any of them is `sent`, since
   * that person then has their assignment and a link that a later failed resend never voids (spec
   * 8); otherwise the latest of them. The single source for the per-person status row, `all_sent`,
   * the sent count, and which participants `failed_or_uncertain` selects.
   */
  private organizerDelivery(version: number): Map<number, { state: string; code: string | null }> {
    const delivery = new Map<number, { state: string; code: string | null }>();
    for (const row of this.ctx.storage.sql
      .exec<{ participant: number; state: string; code: string | null }>(
        "SELECT participant, state, code FROM sends WHERE kind = 'santa' AND version = ? AND origin IN ('draw', 'organizer') ORDER BY id",
        version,
      )
      .toArray()) {
      if (delivery.get(row.participant)?.state === "sent") continue;
      delivery.set(row.participant, { state: row.state, code: row.code });
    }
    return delivery;
  }

  /** The participant's latest Santa record of a version, if any. */
  private latestSanta(version: number, participant: number): { id: number; state: string } | undefined {
    return this.ctx.storage.sql
      .exec<{ id: number; state: string }>(
        "SELECT id, state FROM sends WHERE kind = 'santa' AND version = ? AND participant = ? ORDER BY id DESC LIMIT 1",
        version,
        participant,
      )
      .toArray()[0];
  }

  /**
   * Queue one resend for a participant. Must run inside a synchronous transaction. Coalescing keys
   * on the participant's latest Santa record of the current version (R), not on link state,
   * because a first-draw link is `live` before its email is sent:
   *
   * - R `sending`: nothing is created; the email in flight carries a working link.
   * - R `pending` with a `pending` link (an unsent resend): its token and link hash are replaced in
   *   place. Keeping the record keeps its retry backoff and its organizer-cap reservation marker,
   *   so one email is counted once.
   * - R `pending` with a `live` link (an unsent first-draw email): nothing is created. Its token
   *   has never left the object (a retry follows only an error that rules out acceptance), and
   *   there is no older link to protect, so the email it will send carries a working link.
   * - R `sent`, `failed` or `unknown`: the participant's `pending` link is replaced by a new
   *   `pending` link and record. An `unknown` email may have arrived: when it carries the
   *   participant's only remaining link, that link is kept, as `live`, instead of being dropped.
   *
   * So a participant never has more than one `live` and one `pending` link, nor more than one
   * open record.
   *
   * `origin` (Ruling K): an organizer resend that coalesces onto a `pending` or `sending`
   * self-resend takes it over, so it shows on the organizer's status row. The takeover rewrites only
   * `origin` to `organizer` and leaves `next_at` unchanged: it never re-reserves the email against
   * the organizer cap, because the email is already counted against the self-resend caps and the
   * organizer's request adds no email. A self-resend that coalesces onto an organizer record leaves
   * it `organizer`. A rotation keeps the record's `attempts`, so a coalesced request inherits its
   * remaining retries.
   */
  private queueResend(
    version: number,
    participant: number,
    token: string,
    hash: string,
    origin: Exclude<Origin, "draw">,
    nextAt: number | null = null,
  ): void {
    const sql = this.ctx.storage.sql;
    const latest = this.latestSanta(version, participant);
    if (origin === "organizer" && latest !== undefined && (latest.state === "sending" || latest.state === "pending")) {
      // The organizer asked for this email, so it becomes theirs and shows on their status row.
      // Only origin changes: next_at is left as it is, so the email is never reserved against the
      // organizer cap a second time; it is already counted against the self-resend caps.
      sql.exec("UPDATE sends SET origin = 'organizer' WHERE id = ? AND origin = 'self'", latest.id);
    }
    if (latest?.state === "sending") return;
    if (latest?.state === "pending") {
      const link = sql
        .exec<{ id: number; state: string }>("SELECT id, state FROM links WHERE send_id = ?", latest.id)
        .toArray()[0];
      if (link?.state === "pending") {
        sql.exec("UPDATE sends SET token = ? WHERE id = ?", token, latest.id);
        sql.exec("UPDATE links SET hash = ? WHERE id = ?", hash, link.id);
      }
      return;
    }
    const hasLive =
      sql.exec("SELECT 1 FROM links WHERE participant = ? AND state = 'live' LIMIT 1", participant).toArray().length > 0;
    if (!hasLive) {
      sql.exec(
        "UPDATE links SET state = 'live' WHERE id = (SELECT MAX(id) FROM links WHERE participant = ? AND state = 'pending')",
        participant,
      );
    }
    sql.exec("DELETE FROM links WHERE participant = ? AND state = 'pending'", participant);
    const sendId = sql
      .exec<{ id: number }>(
        "INSERT INTO sends (kind, participant, version, state, next_at, token, origin) VALUES ('santa', ?, ?, 'pending', ?, ?, ?) RETURNING id",
        participant,
        version,
        nextAt,
        token,
        origin,
      )
      .one().id;
    sql.exec("INSERT INTO links (participant, hash, state, send_id) VALUES (?, ?, 'pending', ?)", participant, hash, sendId);
  }

  /** The stored self-resend caps, or null when they are missing or not clean integers (fail closed). */
  private selfResendCaps(): { perParticipant: number; perDrawingFactor: number } | null {
    try {
      const { caps } = this.ctx.storage.sql.exec<{ caps: string }>("SELECT caps FROM meta LIMIT 1").one();
      const parsed = JSON.parse(caps) as Partial<Caps> | null;
      const perParticipant = parsed?.maxSelfResendPerParticipantPerDay;
      const perDrawingFactor = parsed?.selfResendPerDrawingFactor;
      if (!isCount(perParticipant) || !isCount(perDrawingFactor)) return null;
      return { perParticipant, perDrawingFactor };
    } catch {
      return null;
    }
  }

  /** Synchronous: the subject and both bodies from the templates, for one send record. */
  private composeMessage(
    sendId: number,
    templates: Record<TemplateKind, Template>,
    config: AppConfig,
  ): OutboundEmail {
    const sql = this.ctx.storage.sql;
    const meta = this.readMeta();
    if (meta === null) throw new Error("The drawing holds nothing.");
    const row = sql
      .exec<{ kind: string; participant: number | null; version: number; token: string | null }>(
        "SELECT kind, participant, version, token FROM sends WHERE id = ?",
        sendId,
      )
      .toArray()[0];
    if (row === undefined) throw new Error("No such send record.");
    const { organizer_name } = sql
      .exec<{ organizer_name: string | null }>("SELECT organizer_name FROM meta LIMIT 1")
      .one();
    const common = {
      drawing_name: meta.name,
      exchange_date: meta.exchange_date ?? "",
      budget: meta.budget ?? "",
      organizer_name: organizer_name ?? "",
    };

    if (row.kind === "santa") {
      // The assignment table holds only the current version's assignment.
      if (row.version !== meta.version) throw new Error("The send record belongs to a voided assignment.");
      if (typeof row.token !== "string") throw new Error("The send record holds no link token.");
      const giver = sql
        .exec<{ name: string; email: string }>("SELECT name, email FROM participants WHERE id = ?", row.participant)
        .toArray()[0];
      const recipient = sql
        .exec<{ name: string; label: string | null }>(
          "SELECT p.name, p.label FROM assignment a JOIN participants p ON p.id = a.recipient WHERE a.giver = ?",
          row.participant,
        )
        .toArray()[0];
      if (giver === undefined || recipient === undefined) throw new Error("The send record has no assignment.");
      const rendered = renderEmail(
        "santa",
        templates.santa,
        {
          ...common,
          participant_name: giver.name,
          recipient_name: displayName(recipient.name, recipient.label),
          match_link: matchLink(config.origin, this.ctx.id.toString(), row.token),
        },
        config.appName,
      );
      return { to: giver.email, from: config.sender, ...rendered };
    }

    if (row.kind !== "draw_private" && row.kind !== "all_sent") throw new Error("Unknown send kind.");
    // Counts only: no name, email or pairing reaches an organizer-addressed message.
    const sent = [...this.organizerDelivery(row.version).values()].filter((d) => d.state === "sent").length;
    const total = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM participants").one().n;
    const rendered = renderEmail(
      row.kind,
      templates[row.kind],
      { ...common, sent_count: String(sent), participant_count: String(total) },
      config.appName,
    );
    return { to: meta.organizer, from: config.sender, ...rendered };
  }

  /** Spec section 10: a send goes only to a participant of this drawing or to its organizer. */
  private allowedRecipients(meta: MetaRow): Set<string> {
    const allowed = new Set(
      this.ctx.storage.sql
        .exec<{ email: string }>("SELECT email FROM participants")
        .toArray()
        .map((r) => r.email),
    );
    allowed.add(meta.organizer);
    return allowed;
  }

  /**
   * The stored cap; null when it is missing, unreadable or not a clean integer. That is a fault in
   * the configuration, not the organizer's daily limit, so it fails sends with E_CONFIG (review M4).
   */
  private organizerEmailCap(): number | null {
    try {
      const { caps } = this.ctx.storage.sql.exec<{ caps: string }>("SELECT caps FROM meta LIMIT 1").one();
      const parsed = JSON.parse(caps) as Partial<Caps> | null;
      const cap = parsed?.maxOrganizerEmailsPerDay;
      return isCount(cap) ? cap : null;
    } catch {
      return null;
    }
  }

  /** The earliest pending send of the current version (due now if unreserved), else `delete_at`. */
  private nextAlarmAt(meta: MetaRow, now: number): number {
    const { at } = this.ctx.storage.sql
      .exec<{ at: number | null }>(
        "SELECT MIN(COALESCE(next_at, 0)) AS at FROM sends WHERE state = 'pending' AND version = ?",
        meta.version,
      )
      .one();
    if (at === null) return meta.delete_at;
    return Math.min(Math.max(at, now), meta.delete_at);
  }

  /** Move the alarm earlier if a pending send needs it; never later. */
  private async armSendAlarm(): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    const meta = this.readMeta();
    if (meta === null) return;
    const target = this.nextAlarmAt(meta, Date.now());
    if (current === null || target < current) await this.ctx.storage.setAlarm(target);
  }

  private capAtDeleteAt(at: number): number {
    try {
      const meta = this.readMeta();
      return meta === null ? at : Math.min(at, meta.delete_at);
    } catch {
      return at;
    }
  }

  private participantIds(): number[] {
    return this.ctx.storage.sql
      .exec<{ id: number }>("SELECT id FROM participants ORDER BY id")
      .toArray()
      .map((r) => r.id);
  }

  /** Past `delete_at`: delete everything, tell the registry, and report true. */
  private async expireIfDue(now: number): Promise<boolean> {
    const meta = this.readMeta();
    if (meta === null || now < meta.delete_at) return false;
    await this.deleteEverything();
    return true;
  }

  /**
   * The organizer is read before `deleteAll()` and handed to the registry, so the organizer's index
   * entry is removed even when the registry holds no row for this drawing (review I1).
   */
  private async deleteEverything(): Promise<void> {
    const organizer = this.readMeta()?.organizer;
    await this.ctx.storage.deleteAll();
    await this.confirmDeleted(organizer);
  }

  /**
   * Ask the registry to drop its entry and the organizer's index entry. On failure the storage is
   * already empty, so only an alarm is left behind to try again. That retry no longer knows the
   * organizer, so it relies on the registry's own row.
   */
  private async confirmDeleted(organizer?: string): Promise<void> {
    let ok = false;
    try {
      ok = (await registryStub(this.env).confirmDeleted(this.ctx.id.toString(), organizer)).ok;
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

const SEND_STATES: ReadonlySet<string> = new Set(["pending", "sending", "sent", "failed", "unknown"]);

function isSendState(value: string): value is SendState {
  return SEND_STATES.has(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/**
 * Resends add or replace only `pending` records, which the alarm's send batch tolerates, so they
 * may run while it holds the flag. Any other operation (a later task's edit) refuses them.
 */
function resendAllowed(meta: MetaRow): boolean {
  return meta.operation === null || meta.operation === SEND_OPERATION;
}

function hasTable(sql: SqlStorage, name: string): boolean {
  return sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name).toArray().length > 0;
}

/**
 * Every send record still `sending` becomes `unknown`, with its raw token nulled in the same write:
 * the instance that claimed it stopped, so acceptance cannot be ruled out and it is never resent
 * automatically (spec section 10). Returns the number of records marked.
 */
export function markInterruptedSends(sql: SqlStorage): number {
  if (!hasTable(sql, "sends")) return 0;
  return sql.exec("UPDATE sends SET state = 'unknown', token = NULL WHERE state = 'sending' RETURNING id").toArray()
    .length;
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

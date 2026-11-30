// SPDX-License-Identifier: AGPL-3.0-only
import { DurableObject } from "cloudflare:workers";
import { DAY_MS, DEFAULT_CAPS, type Caps } from "../core/caps";
import { DEFAULT_TEMPLATES, type Template, type TemplateKind } from "../core/templates";
import { drawingStub } from "./drawing";
import { organizerStub } from "./organizer";
import { normalizeEmail } from "../core/validate";

export interface RegistryEntry {
  id: string;
  name: string;
  organizer: string;
  createdAt: number;
  deleteAt: number;
}

export interface OverdueEntry {
  id: string;
  name: string;
  organizer: string;
  deleteAt: number;
}

export type RegistryWriteResult = { ok: true } | { ok: false; error: "invalid" };

export type ConfirmDeletedResult = { ok: true } | { ok: false; error: "failed" };

/** True for a non-negative integer; false for NaN, null, fractions, negatives and non-numbers. */
function isValidCap(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0;
}

/**
 * The admin registry: one object with a fixed name (spec section 11). It holds the admin's
 * templates and caps, and it is the durable deletion work list: an entry for a drawing is removed
 * only after the Drawing object confirms its storage is empty. Its daily alarm retries every entry
 * past `delete_at` and records each attempt.
 */
export class Registry extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      const sql = ctx.storage.sql;
      sql.exec("CREATE TABLE IF NOT EXISTS templates (kind TEXT PRIMARY KEY, subject TEXT, body TEXT)");
      sql.exec("CREATE TABLE IF NOT EXISTS caps (key TEXT PRIMARY KEY, value INTEGER)");
      sql.exec(
        "CREATE TABLE IF NOT EXISTS drawings (id TEXT PRIMARY KEY, name TEXT, organizer TEXT, created_at INTEGER, delete_at INTEGER, attempts INTEGER DEFAULT 0, last_attempt_at INTEGER)",
      );
      if ((await ctx.storage.getAlarm()) === null) {
        await ctx.storage.setAlarm(Date.now() + DAY_MS);
      }
    });
  }

  async getTemplates(): Promise<Record<TemplateKind, Template>> {
    const result: Record<TemplateKind, Template> = {
      santa: { ...DEFAULT_TEMPLATES.santa },
      draw_private: { ...DEFAULT_TEMPLATES.draw_private },
      all_sent: { ...DEFAULT_TEMPLATES.all_sent },
    };
    const rows = this.ctx.storage.sql
      .exec<{ kind: string; subject: SqlStorageValue; body: SqlStorageValue }>("SELECT kind, subject, body FROM templates")
      .toArray();
    for (const row of rows) {
      if (!Object.hasOwn(DEFAULT_TEMPLATES, row.kind)) continue;
      if (typeof row.subject !== "string" || typeof row.body !== "string") continue;
      result[row.kind as TemplateKind] = { subject: row.subject, body: row.body };
    }
    return result;
  }

  /** Stored overrides over the defaults; an override that is not a non-negative integer is ignored. */
  async getCaps(): Promise<Caps> {
    const caps: Caps = { ...DEFAULT_CAPS };
    const rows = this.ctx.storage.sql
      .exec<{ key: string; value: SqlStorageValue }>("SELECT key, value FROM caps")
      .toArray();
    for (const row of rows) {
      if (!Object.hasOwn(DEFAULT_CAPS, row.key) || !isValidCap(row.value)) continue;
      caps[row.key as keyof Caps] = row.value;
    }
    return caps;
  }

  /**
   * Add a drawing to the work list. Returns a result instead of throwing (a throw across Durable
   * Object RPC is reported as an uncaught exception). Input that would store a NULL or nonsensical
   * `delete_at`, which no query could ever match, is refused without storing anything. An id that is
   * already registered is left untouched, so a re-registration with different values is ignored and
   * the recorded attempts are kept.
   */
  async registerDrawing(e: RegistryEntry): Promise<RegistryWriteResult> {
    const organizer = typeof e?.organizer === "string" ? normalizeEmail(e.organizer) : "";
    if (
      typeof e?.id !== "string" ||
      e.id.length === 0 ||
      organizer.length === 0 ||
      !Number.isInteger(e.createdAt) ||
      !Number.isInteger(e.deleteAt) ||
      e.deleteAt < e.createdAt
    ) {
      return { ok: false, error: "invalid" };
    }
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO drawings (id, name, organizer, created_at, delete_at) VALUES (?, ?, ?, ?, ?)",
      e.id,
      typeof e.name === "string" ? e.name : "",
      organizer,
      e.createdAt,
      e.deleteAt,
    );
    return { ok: true };
  }

  /**
   * Delete now: the entry becomes due immediately and the next alarm purges it. It never moves
   * `delete_at` later, so an entry already overdue stays overdue (and visible) and a bad `now` cannot
   * extend the 90-day rule.
   */
  async markDueNow(id: string, now: number): Promise<RegistryWriteResult> {
    if (!Number.isInteger(now)) return { ok: false, error: "invalid" };
    this.ctx.storage.sql.exec("UPDATE drawings SET delete_at = MIN(delete_at, ?) WHERE id = ?", now, id);
    return { ok: true };
  }

  /**
   * Called once the Drawing object's storage is empty: remove the organizer's index entry, then the
   * registry entry. The registry entry goes last, so a failure here leaves it on the work list. An
   * id with no entry has nothing left here; its index entry is still removed when the Drawing object
   * names its `organizer` (review I1: a drawing whose registration never happened must not stay in
   * the organizer's index). The entry's own organizer always wins over the one passed. A failure is
   * returned rather than thrown, because a throw across Durable Object RPC is reported as an
   * uncaught exception even when the caller (the Drawing object, which retries) catches it.
   */
  async confirmDeleted(id: string, organizer?: string): Promise<ConfirmDeletedResult> {
    try {
      const rows = this.ctx.storage.sql
        .exec<{ organizer: string }>("SELECT organizer FROM drawings WHERE id = ?", id)
        .toArray();
      if (rows.length === 0) {
        if (typeof organizer === "string" && organizer.length > 0) {
          await organizerStub(this.env, organizer).forgetDrawing(id);
        }
        return { ok: true };
      }
      await organizerStub(this.env, rows[0]!.organizer).forgetDrawing(id);
      this.ctx.storage.sql.exec("DELETE FROM drawings WHERE id = ?", id);
      return { ok: true };
    } catch {
      return { ok: false, error: "failed" };
    }
  }

  /**
   * Retry deletion of every entry past `delete_at`. Every error is caught per entry so one bad entry
   * never blocks the others, and the next alarm is always set, so the retry budget never runs out.
   */
  async alarm(): Promise<void> {
    const now = Date.now();
    try {
      const due = this.ctx.storage.sql
        .exec<{ id: string }>("SELECT id FROM drawings WHERE delete_at <= ? ORDER BY delete_at, id", now)
        .toArray();
      for (const { id } of due) {
        try {
          this.ctx.storage.sql.exec(
            "UPDATE drawings SET attempts = attempts + 1, last_attempt_at = ? WHERE id = ?",
            now,
            id,
          );
          const stub = drawingStub(this.env, id);
          if (stub === null) continue;
          if ((await stub.purge()) !== "empty") continue;
          // A failed confirmation leaves the entry on the work list for the next alarm.
          await this.confirmDeleted(id);
        } catch {
          // The entry stays on the work list with its attempt recorded; the next alarm retries it.
        }
      }
    } finally {
      await this.ctx.storage.setAlarm(Date.now() + DAY_MS);
    }
  }

  /** Entries more than 24 hours past `delete_at` and still not confirmed. */
  async listOverdue(now: number): Promise<OverdueEntry[]> {
    return this.ctx.storage.sql
      .exec<{ id: string; name: string; organizer: string; delete_at: number }>(
        "SELECT id, name, organizer, delete_at FROM drawings WHERE delete_at < ? ORDER BY delete_at, id",
        now - DAY_MS,
      )
      .toArray()
      .map((r) => ({ id: r.id, name: r.name, organizer: r.organizer, deleteAt: r.delete_at }));
  }
}

export function registryStub(env: Env): DurableObjectStub<Registry> {
  return env.REGISTRY.get(env.REGISTRY.idFromName("registry"));
}

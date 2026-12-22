// SPDX-License-Identifier: AGPL-3.0-only
import { DurableObject } from "cloudflare:workers";
import { DAY_MS, type Caps } from "../core/caps";
import { MAX_NAME_LENGTH, isWellFormedEmail, normalizeEmail } from "../core/validate";

export interface DrawingIndexEntry {
  id: string;
  name: string;
  createdAt: number;
  deleteAt: number;
}

export interface SavedPerson {
  id: number;
  name: string;
  email: string;
}

export type AddPersonResult = { ok: true; id: number } | { ok: false; error: string };
/** True for a non-negative integer; false for NaN, Infinity, fractions, negatives and non-numbers. */
function isValidCap(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0;
}

function isFiniteInteger(value: unknown): value is number {
  return Number.isInteger(value);
}

export type ReserveDrawingResult = { ok: true } | { ok: false; error: "active_cap" | "daily_cap" };

/**
 * One Organizer object per organizer, keyed by the lowercase email (spec section 11). It holds the
 * organizer's display name, saved people, an index of their drawings, and the rolling 24-hour
 * usage that backs the per-organizer caps.
 *
 * Every check-and-record below is one synchronous `transactionSync` block with no `await` in it, so
 * two concurrent calls cannot both pass the check (spec section 10, "Concurrency guards").
 */
export class Organizer extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS profile (display_name TEXT)");
    sql.exec(
      "CREATE TABLE IF NOT EXISTS people (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS drawings (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL, delete_at INTEGER NOT NULL)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS usage (kind TEXT NOT NULL CHECK (kind IN ('drawing', 'email')), at INTEGER NOT NULL, count INTEGER NOT NULL)",
    );
  }

  async getProfile(): Promise<{ displayName: string | null }> {
    const rows = this.ctx.storage.sql
      .exec<{ display_name: string | null }>("SELECT display_name FROM profile LIMIT 1")
      .toArray();
    return { displayName: rows[0]?.display_name ?? null };
  }

  /**
   * Returns a result instead of throwing: an exception thrown from a Durable Object RPC method is
   * reported by the runtime as an uncaught exception even when the caller handles it.
   */
  async setDisplayName(name: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const trimmed = typeof name === "string" ? name.trim() : "";
    if (trimmed.length < 1 || trimmed.length > MAX_NAME_LENGTH) {
      return { ok: false, error: `The name must be 1 to ${MAX_NAME_LENGTH} characters.` };
    }
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM profile");
      this.ctx.storage.sql.exec("INSERT INTO profile (display_name) VALUES (?)", trimmed);
    });
    return { ok: true };
  }

  async listPeople(): Promise<SavedPerson[]> {
    return this.ctx.storage.sql
      .exec<{ id: number; name: string; email: string }>(
        "SELECT id, name, email FROM people ORDER BY id",
      )
      .toArray()
      .map((r) => ({ id: r.id, name: r.name, email: r.email }));
  }

  /** Add a saved person, unless the list already holds `cap` people (fails closed, as reserveDrawing). */
  async addPerson(name: string, email: string, cap: number): Promise<AddPersonResult> {
    const trimmedName = typeof name === "string" ? name.trim() : "";
    if (trimmedName.length === 0) return { ok: false, error: "Enter a name." };
    const normalized = typeof email === "string" ? normalizeEmail(email) : "";
    if (!isWellFormedEmail(normalized)) return { ok: false, error: "Enter a valid email address." };
    if (!isValidCap(cap)) {
      return { ok: false, error: "No one can be added: the settings of this app are incomplete. Tell the person who runs it." };
    }
    const full = `Your list already has ${cap} people, the most allowed. Remove someone before adding another.`;

    return this.ctx.storage.transactionSync((): AddPersonResult => {
      const sql = this.ctx.storage.sql;
      const existing = sql.exec("SELECT id FROM people WHERE email = ?", normalized).toArray();
      if (existing.length > 0) return { ok: false, error: "This person is already in your list." };
      const count = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM people").one().n;
      if (count >= cap) return { ok: false, error: full };
      const { id } = sql
        .exec<{ id: number }>(
          "INSERT INTO people (name, email) VALUES (?, ?) RETURNING id",
          trimmedName,
          normalized,
        )
        .one();
      return { ok: true, id };
    });
  }

  async removePerson(id: number): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM people WHERE id = ?", id);
  }

  async listDrawings(): Promise<DrawingIndexEntry[]> {
    return this.ctx.storage.sql
      .exec<{ id: string; name: string; created_at: number; delete_at: number }>(
        "SELECT id, name, created_at, delete_at FROM drawings ORDER BY created_at DESC, id",
      )
      .toArray()
      .map((r) => ({ id: r.id, name: r.name, createdAt: r.created_at, deleteAt: r.delete_at }));
  }

  /**
   * Check both drawing caps and, if neither is hit, record the drawing in the index and in the
   * creation usage, all in one synchronous transaction. The window is the rolling 24 hours ending
   * at `e.createdAt`. A drawing already past its `delete_at` no longer counts as active.
   */
  async reserveDrawing(e: DrawingIndexEntry, caps: Caps): Promise<ReserveDrawingResult> {
    // Fail closed: a cap that is missing or not a non-negative integer (for example NaN from a bad
    // admin form) would make every comparison below false and grant the reservation.
    if (!isValidCap(caps?.maxActiveDrawings)) return { ok: false, error: "active_cap" };
    if (!isValidCap(caps.maxDrawingsPerDay)) return { ok: false, error: "daily_cap" };
    if (!isFiniteInteger(e?.createdAt) || !isFiniteInteger(e.deleteAt)) {
      return { ok: false, error: "daily_cap" };
    }
    return this.ctx.storage.transactionSync((): ReserveDrawingResult => {
      const sql = this.ctx.storage.sql;
      const now = e.createdAt;
      sql.exec("DELETE FROM usage WHERE kind = 'drawing' AND at <= ?", now - DAY_MS);
      const active = sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM drawings WHERE delete_at > ?", now)
        .one().n;
      if (active >= caps.maxActiveDrawings) return { ok: false, error: "active_cap" };
      const created = sql
        .exec<{ n: number }>("SELECT COALESCE(SUM(count), 0) AS n FROM usage WHERE kind = 'drawing'")
        .one().n;
      if (created >= caps.maxDrawingsPerDay) return { ok: false, error: "daily_cap" };
      sql.exec(
        "INSERT INTO drawings (id, name, created_at, delete_at) VALUES (?, ?, ?, ?)",
        e.id,
        e.name,
        e.createdAt,
        e.deleteAt,
      );
      sql.exec("INSERT INTO usage (kind, at, count) VALUES ('drawing', ?, 1)", now);
      return { ok: true };
    });
  }

  /** Remove a drawing from the index. Its creation still counts toward the daily cap. */
  async forgetDrawing(id: string): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM drawings WHERE id = ?", id);
  }

  /**
   * All or nothing: record `count` organizer-triggered emails at `now` only if the total of the
   * rolling 24 hours ending at `now`, plus `count`, stays within `cap`.
   */
  async reserveEmails(count: number, now: number, cap: number): Promise<boolean> {
    // Fail closed, as in reserveDrawing: refuse anything that is not a clean integer.
    if (!isValidCap(cap) || !isFiniteInteger(now)) return false;
    if (!Number.isInteger(count) || count < 1) return false;
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      sql.exec("DELETE FROM usage WHERE kind = 'email' AND at <= ?", now - DAY_MS);
      const used = sql
        .exec<{ n: number }>("SELECT COALESCE(SUM(count), 0) AS n FROM usage WHERE kind = 'email'")
        .one().n;
      if (used + count > cap) return false;
      sql.exec("INSERT INTO usage (kind, at, count) VALUES ('email', ?, ?)", now, count);
      return true;
    });
  }
}

export function organizerStub(env: Env, email: string): DurableObjectStub<Organizer> {
  return env.ORGANIZER.get(env.ORGANIZER.idFromName(normalizeEmail(email)));
}

// SPDX-License-Identifier: AGPL-3.0-only
import { DurableObject } from "cloudflare:workers";

/**
 * One Drawing object per drawing, keyed by a unique id (spec section 11). Only the deletion path
 * exists so far; the rest of the object arrives with the drawing tasks.
 */
export class Drawing extends DurableObject<Env> {
  /**
   * Delete everything this object stores. `deleteAll()` is atomic for SQLite-backed objects and,
   * with a compatibility date of 2026-02-24 or later, also clears any alarm. Safe on an object
   * that holds nothing, and writes nothing.
   */
  async purge(): Promise<"empty"> {
    await this.ctx.storage.deleteAll();
    return "empty";
  }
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

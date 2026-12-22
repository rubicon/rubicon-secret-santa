// SPDX-License-Identifier: AGPL-3.0-only
import type { AppConfig } from "../env";
import { normalizeEmail } from "./validate";

export type Caller = { email: string; isAdmin: boolean };

export function authorizeOrganizer(email: string | null, config: AppConfig): Caller | null {
  if (email === null) return null;
  const normalized = normalizeEmail(email);
  if (!config.organizers.has(normalized)) return null;
  return { email: normalized, isAdmin: config.admins.has(normalized) };
}

export function canManageDrawing(caller: Caller, drawingOrganizer: string): boolean {
  return caller.isAdmin || caller.email === normalizeEmail(drawingOrganizer);
}

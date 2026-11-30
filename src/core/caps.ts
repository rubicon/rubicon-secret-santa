// SPDX-License-Identifier: AGPL-3.0-only

export interface Caps {
  maxParticipants: number;
  maxActiveDrawings: number;
  maxDrawingsPerDay: number;
  maxOrganizerEmailsPerDay: number;
  maxSelfResendPerParticipantPerDay: number;
  selfResendPerDrawingFactor: number;
  maxSavedPeople: number;
}

export const DEFAULT_CAPS: Caps = {
  maxParticipants: 50,
  maxActiveDrawings: 10,
  maxDrawingsPerDay: 10,
  maxOrganizerEmailsPerDay: 300,
  maxSelfResendPerParticipantPerDay: 20,
  selfResendPerDrawingFactor: 2,
  maxSavedPeople: 200,
};

export const DAY_MS = 86_400_000;

/** Rolling 24 hours: true when `at` is after `now - DAY_MS` and not in the future. */
export function withinWindow(at: number, now: number): boolean {
  return at > now - DAY_MS && at <= now;
}

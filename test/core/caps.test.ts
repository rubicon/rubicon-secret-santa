// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { DAY_MS, DEFAULT_CAPS, withinWindow } from "../../src/core/caps";

describe("DEFAULT_CAPS", () => {
  it("matches the documented defaults", () => {
    expect(DEFAULT_CAPS).toEqual({
      maxParticipants: 50,
      maxActiveDrawings: 10,
      maxDrawingsPerDay: 10,
      maxOrganizerEmailsPerDay: 300,
      maxSelfResendPerParticipantPerDay: 20,
      selfResendPerDrawingFactor: 2,
      maxSavedPeople: 200,
    });
  });
});

describe("withinWindow", () => {
  const now = 1_800_000_000_000;

  it("is a rolling 24 hours", () => {
    expect(DAY_MS).toBe(86_400_000);
  });

  it("includes an instant just inside the window", () => {
    expect(withinWindow(now - DAY_MS + 1, now)).toBe(true);
  });

  it("excludes an instant exactly one day old", () => {
    expect(withinWindow(now - DAY_MS, now)).toBe(false);
  });

  it("includes now and excludes the future", () => {
    expect(withinWindow(now, now)).toBe(true);
    expect(withinWindow(now + 1, now)).toBe(false);
  });
});

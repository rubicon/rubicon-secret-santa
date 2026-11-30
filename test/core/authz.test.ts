// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { authorizeOrganizer, canManageDrawing } from "../../src/core/authz";
import type { AppConfig } from "../../src/env";

const config: AppConfig = {
  appName: "Secret Santa",
  origin: "https://santa.example.com",
  sender: "santa@mail.example.com",
  organizers: new Set(["organizer@example.com", "admin@example.com"]),
  admins: new Set(["admin@example.com"]),
  teamDomain: "example.cloudflareaccess.com",
  aud: "test-aud",
};

describe("authorizeOrganizer", () => {
  it("returns a non-admin caller for a listed organizer", () => {
    expect(authorizeOrganizer("organizer@example.com", config)).toEqual({
      email: "organizer@example.com",
      isAdmin: false,
    });
  });

  it("returns an admin caller for a listed admin", () => {
    expect(authorizeOrganizer("admin@example.com", config)).toEqual({
      email: "admin@example.com",
      isAdmin: true,
    });
  });

  it("normalizes the email before comparing", () => {
    expect(authorizeOrganizer("  Organizer@Example.COM ", config)).toEqual({
      email: "organizer@example.com",
      isAdmin: false,
    });
  });

  it("returns null for an unlisted email", () => {
    expect(authorizeOrganizer("stranger@example.com", config)).toBeNull();
  });

  it("returns null when there is no email", () => {
    expect(authorizeOrganizer(null, config)).toBeNull();
    expect(authorizeOrganizer("", config)).toBeNull();
  });
});

describe("canManageDrawing", () => {
  const owner = { email: "organizer@example.com", isAdmin: false };
  const otherOrganizer = { email: "second@example.com", isAdmin: false };
  const admin = { email: "admin@example.com", isAdmin: true };

  it("lets the owner manage the drawing", () => {
    expect(canManageDrawing(owner, "organizer@example.com")).toBe(true);
  });

  it("compares the owner address after normalizing", () => {
    expect(canManageDrawing(owner, " Organizer@Example.com")).toBe(true);
  });

  it("does not let another organizer manage it", () => {
    expect(canManageDrawing(otherOrganizer, "organizer@example.com")).toBe(false);
  });

  it("lets an admin manage any drawing", () => {
    expect(canManageDrawing(admin, "organizer@example.com")).toBe(true);
  });
});

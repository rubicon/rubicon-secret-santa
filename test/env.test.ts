// SPDX-License-Identifier: AGPL-3.0-only
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/env";

function withVars(vars: Partial<Pick<Env, "ORGANIZERS" | "ADMINS" | "SENDER" | "APP_ORIGIN" | "ACCESS_TEAM_DOMAIN" | "ACCESS_AUD">>): Env {
  return { ...env, ...vars };
}

describe("parseConfig", () => {
  it("reads the template values", () => {
    expect(parseConfig(env)).toEqual({
      appName: "Secret Santa",
      origin: "https://santa.example.com",
      sender: "santa@mail.example.com",
      organizers: new Set(["organizer@example.com", "admin@example.com"]),
      admins: new Set(["admin@example.com"]),
      teamDomain: "example.cloudflareaccess.com",
      aud: "test-aud",
    });
  });

  it("splits, trims and lowercases the organizer and admin lists", () => {
    const config = parseConfig(
      withVars({
        ORGANIZERS: " Organizer@Example.com, ADMIN@example.com ,,second@example.com ",
        ADMINS: "Admin@Example.com",
      }),
    );
    expect([...config.organizers]).toEqual([
      "organizer@example.com",
      "admin@example.com",
      "second@example.com",
    ]);
    expect([...config.admins]).toEqual(["admin@example.com"]);
  });

  it("accepts an empty admin list", () => {
    expect(parseConfig(withVars({ ADMINS: "" })).admins.size).toBe(0);
  });

  it("lowercases the sender", () => {
    expect(parseConfig(withVars({ SENDER: "Santa@Mail.Example.com" })).sender).toBe(
      "santa@mail.example.com",
    );
  });

  it("throws when an admin is not also an organizer", () => {
    expect(() =>
      parseConfig(withVars({ ORGANIZERS: "organizer@example.com", ADMINS: "admin@example.com" })),
    ).toThrow(/admin/i);
  });

  it("throws when the origin is not https", () => {
    expect(() => parseConfig(withVars({ APP_ORIGIN: "http://santa.example.com" }))).toThrow(/https/);
    expect(() => parseConfig(withVars({ APP_ORIGIN: "santa.example.com" }))).toThrow(/https/);
    expect(() => parseConfig(withVars({ APP_ORIGIN: "" }))).toThrow(/https/);
  });

  it("throws when the origin carries a path, query or credentials", () => {
    expect(() => parseConfig(withVars({ APP_ORIGIN: "https://santa.example.com/app" }))).toThrow();
    expect(() => parseConfig(withVars({ APP_ORIGIN: "https://santa.example.com?x=1" }))).toThrow();
    expect(() => parseConfig(withVars({ APP_ORIGIN: "https://u:p@santa.example.com" }))).toThrow();
  });

  it("accepts an origin with a trailing slash and returns it without one", () => {
    expect(parseConfig(withVars({ APP_ORIGIN: "https://santa.example.com/" })).origin).toBe(
      "https://santa.example.com",
    );
  });

  it("throws when the Access team domain or audience is missing or not a hostname", () => {
    expect(() => parseConfig(withVars({ ACCESS_TEAM_DOMAIN: "" }))).toThrow(/ACCESS_TEAM_DOMAIN/);
    expect(() => parseConfig(withVars({ ACCESS_TEAM_DOMAIN: "https://example.cloudflareaccess.com" }))).toThrow(
      /ACCESS_TEAM_DOMAIN/,
    );
    expect(() => parseConfig(withVars({ ACCESS_AUD: "  " }))).toThrow(/ACCESS_AUD/);
  });
});

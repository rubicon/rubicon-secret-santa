// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { generateToken, hashToken, matchLink, parseMatchFragment } from "../../src/core/token";

const ID = "0123456789abcdef".repeat(4);
const TOKEN = "A".repeat(43);

describe("generateToken", () => {
  it("returns 43 base64url characters without padding", () => {
    for (let i = 0; i < 50; i += 1) {
      expect(generateToken()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    }
  });

  it("returns distinct tokens", () => {
    const tokens = new Set<string>();
    for (let i = 0; i < 1000; i += 1) tokens.add(generateToken());
    expect(tokens.size).toBe(1000);
  });
});

describe("hashToken", () => {
  it("is the lowercase hex SHA-256 of the token", async () => {
    expect(await hashToken("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});

describe("parseMatchFragment", () => {
  it("accepts a fragment with or without the leading #", () => {
    expect(parseMatchFragment(`${ID}.${TOKEN}`)).toEqual({ drawingId: ID, token: TOKEN });
    expect(parseMatchFragment(`#${ID}.${TOKEN}`)).toEqual({ drawingId: ID, token: TOKEN });
  });

  it("rejects anything that does not match exactly", () => {
    const bad = [
      "",
      "#",
      "##" + `${ID}.${TOKEN}`,
      `${ID.slice(1)}.${TOKEN}`,
      `${ID.toUpperCase()}.${TOKEN}`,
      `${ID}.${TOKEN.slice(1)}`,
      `${ID}.${TOKEN}A`,
      `${ID}.${TOKEN}.`,
      `${ID}.${TOKEN}.x`,
      `${ID}.${TOKEN}?x=1`,
      `${ID}.${TOKEN}/`,
      `?${ID}.${TOKEN}`,
      `${ID}/.${TOKEN}`,
      `${ID}.${TOKEN}\n`,
      ` ${ID}.${TOKEN}`,
    ];
    for (const fragment of bad) expect(parseMatchFragment(fragment)).toBeNull();
  });

  it("round-trips matchLink output", () => {
    const token = generateToken();
    const link = matchLink("https://santa.example.com", ID, token);
    expect(link).toBe(`https://santa.example.com/m#${ID}.${token}`);
    const fragment = link.slice(link.indexOf("#"));
    expect(parseMatchFragment(fragment)).toEqual({ drawingId: ID, token });
  });
});

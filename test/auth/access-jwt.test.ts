// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it } from "vitest";
import { verifyAccessJwt, type AccessJwk } from "../../src/auth/access-jwt";

const TEAM = "example.cloudflareaccess.com";
const AUD = "test-aud";
const NOW = 1_800_000_000;
const OPTS = { teamDomain: TEAM, aud: AUD, now: NOW };

const RSA = {
  name: "RSASSA-PKCS1-v1_5",
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
  hash: "SHA-256",
} as const;

const enc = new TextEncoder();

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function segment(value: unknown): string {
  return b64url(enc.encode(JSON.stringify(value)));
}

interface TestKey {
  privateKey: CryptoKey;
  jwk: AccessJwk;
}

async function makeKey(kid: string): Promise<TestKey> {
  const pair = (await crypto.subtle.generateKey(RSA, true, ["sign", "verify"])) as CryptoKeyPair;
  // The workers types give exportKey a union return; the "jwk" format always yields a JsonWebKey.
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  return { privateKey: pair.privateKey, jwk: { ...jwk, kid, alg: "RS256", use: "sig" } };
}

function goodClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: `https://${TEAM}`,
    aud: [AUD],
    email: "Organizer@Example.com",
    exp: NOW + 3600,
    nbf: NOW - 10,
    iat: NOW - 10,
    ...overrides,
  };
}

async function sign(
  key: TestKey,
  claims: Record<string, unknown>,
  header: Record<string, unknown> = { alg: "RS256", kid: "k1", typ: "JWT" },
): Promise<string> {
  const input = `${segment(header)}.${segment(claims)}`;
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key.privateKey, enc.encode(input));
  return `${input}.${b64url(new Uint8Array(sig))}`;
}

let key1: TestKey;
let other: TestKey;

beforeAll(async () => {
  key1 = await makeKey("k1");
  other = await makeKey("k1");
});

describe("verifyAccessJwt", () => {
  it("returns the lowercased, trimmed email for a valid token", async () => {
    const jwt = await sign(key1, goodClaims({ email: "  Organizer@Example.com " }));
    expect(await verifyAccessJwt(jwt, [key1.jwk], OPTS)).toEqual({ email: "organizer@example.com" });
  });

  it("picks the key whose kid matches among several", async () => {
    const k2 = await makeKey("k2");
    const jwt = await sign(k2, goodClaims(), { alg: "RS256", kid: "k2" });
    expect(await verifyAccessJwt(jwt, [key1.jwk, k2.jwk], OPTS)).toEqual({
      email: "organizer@example.com",
    });
  });

  it("accepts a string aud equal to the expected one", async () => {
    const jwt = await sign(key1, goodClaims({ aud: AUD }));
    expect(await verifyAccessJwt(jwt, [key1.jwk], OPTS)).not.toBeNull();
  });

  it("accepts an aud list that contains the expected one among others", async () => {
    const jwt = await sign(key1, goodClaims({ aud: ["another", AUD] }));
    expect(await verifyAccessJwt(jwt, [key1.jwk], OPTS)).not.toBeNull();
  });

  it("rejects a signature made by a different key with the same kid", async () => {
    const jwt = await sign(other, goodClaims());
    expect(await verifyAccessJwt(jwt, [key1.jwk], OPTS)).toBeNull();
  });

  it("rejects a tampered payload", async () => {
    const jwt = await sign(key1, goodClaims());
    const [h, , s] = jwt.split(".");
    const forged = `${h}.${segment(goodClaims({ email: "admin@example.com" }))}.${s}`;
    expect(await verifyAccessJwt(forged, [key1.jwk], OPTS)).toBeNull();
  });

  it("rejects an expired token", async () => {
    const jwt = await sign(key1, goodClaims({ exp: NOW - 61 }));
    expect(await verifyAccessJwt(jwt, [key1.jwk], OPTS)).toBeNull();
  });

  it("allows 60 seconds of skew past exp", async () => {
    const jwt = await sign(key1, goodClaims({ exp: NOW - 59 }));
    expect(await verifyAccessJwt(jwt, [key1.jwk], OPTS)).not.toBeNull();
  });

  it("rejects a token that is not valid yet", async () => {
    const jwt = await sign(key1, goodClaims({ nbf: NOW + 61 }));
    expect(await verifyAccessJwt(jwt, [key1.jwk], OPTS)).toBeNull();
  });

  it("allows 60 seconds of skew before nbf", async () => {
    const jwt = await sign(key1, goodClaims({ nbf: NOW + 59 }));
    expect(await verifyAccessJwt(jwt, [key1.jwk], OPTS)).not.toBeNull();
  });

  it("rejects a token without exp", async () => {
    const claims = goodClaims();
    delete claims.exp;
    expect(await verifyAccessJwt(await sign(key1, claims), [key1.jwk], OPTS)).toBeNull();
  });

  it("rejects a non-numeric exp or nbf", async () => {
    expect(
      await verifyAccessJwt(await sign(key1, goodClaims({ exp: "9999999999" })), [key1.jwk], OPTS),
    ).toBeNull();
    expect(
      await verifyAccessJwt(await sign(key1, goodClaims({ nbf: "0" })), [key1.jwk], OPTS),
    ).toBeNull();
  });

  it("rejects the wrong issuer", async () => {
    const jwt = await sign(key1, goodClaims({ iss: "https://evil.example.com" }));
    expect(await verifyAccessJwt(jwt, [key1.jwk], OPTS)).toBeNull();
  });

  it("rejects the wrong audience", async () => {
    const jwt = await sign(key1, goodClaims({ aud: ["not-this-one"] }));
    expect(await verifyAccessJwt(jwt, [key1.jwk], OPTS)).toBeNull();
  });

  it("rejects a token without aud", async () => {
    const claims = goodClaims();
    delete claims.aud;
    expect(await verifyAccessJwt(await sign(key1, claims), [key1.jwk], OPTS)).toBeNull();
  });

  it("rejects alg none", async () => {
    const input = `${segment({ alg: "none", kid: "k1" })}.${segment(goodClaims())}`;
    expect(await verifyAccessJwt(`${input}.`, [key1.jwk], OPTS)).toBeNull();
    expect(await verifyAccessJwt(`${input}.AAAA`, [key1.jwk], OPTS)).toBeNull();
  });

  it("rejects alg HS256", async () => {
    const input = `${segment({ alg: "HS256", kid: "k1" })}.${segment(goodClaims())}`;
    expect(await verifyAccessJwt(`${input}.AAAA`, [key1.jwk], OPTS)).toBeNull();
  });

  it("rejects an RS256 token whose alg differs only in case", async () => {
    const jwt = await sign(key1, goodClaims(), { alg: "rs256", kid: "k1" });
    expect(await verifyAccessJwt(jwt, [key1.jwk], OPTS)).toBeNull();
  });

  it("rejects a missing, empty or blank email", async () => {
    const claims = goodClaims();
    delete claims.email;
    expect(await verifyAccessJwt(await sign(key1, claims), [key1.jwk], OPTS)).toBeNull();
    expect(
      await verifyAccessJwt(await sign(key1, goodClaims({ email: "" })), [key1.jwk], OPTS),
    ).toBeNull();
    expect(
      await verifyAccessJwt(await sign(key1, goodClaims({ email: "   " })), [key1.jwk], OPTS),
    ).toBeNull();
    expect(
      await verifyAccessJwt(await sign(key1, goodClaims({ email: 42 })), [key1.jwk], OPTS),
    ).toBeNull();
  });

  it("rejects an unknown kid", async () => {
    const jwt = await sign(key1, goodClaims(), { alg: "RS256", kid: "unknown" });
    expect(await verifyAccessJwt(jwt, [key1.jwk], OPTS)).toBeNull();
  });

  it("rejects a header without kid", async () => {
    const jwt = await sign(key1, goodClaims(), { alg: "RS256" });
    expect(await verifyAccessJwt(jwt, [key1.jwk], OPTS)).toBeNull();
  });

  it("rejects a key that is not RSA", async () => {
    const jwt = await sign(key1, goodClaims());
    const bad = { kid: "k1", kty: "oct", k: "AAAA" } satisfies AccessJwk;
    expect(await verifyAccessJwt(jwt, [bad], OPTS)).toBeNull();
  });

  it("rejects malformed tokens without throwing", async () => {
    const good = await sign(key1, goodClaims());
    const [h, p, s] = good.split(".") as [string, string, string];
    const cases = [
      "",
      "abc",
      "a.b",
      `${h}.${p}`,
      `${h}.${p}.${s}.extra`,
      `${h}..${s}`,
      `.${p}.${s}`,
      `${h}.${p}.`,
      `!!!.${p}.${s}`,
      `${h}.%%%.${s}`,
      `${h}.${p}.@@@`,
      `${segment("not an object")}.${p}.${s}`,
      `${b64url(enc.encode("{not json"))}.${p}.${s}`,
      `${h}.${b64url(enc.encode("{not json"))}.${s}`,
      `${h}.${segment([1, 2])}.${s}`,
      `${h}.${segment(null)}.${s}`,
    ];
    for (const jwt of cases) {
      expect(await verifyAccessJwt(jwt, [key1.jwk], OPTS), jwt).toBeNull();
    }
  });
});

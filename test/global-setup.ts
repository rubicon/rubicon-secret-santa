// SPDX-License-Identifier: AGPL-3.0-only
import type { TestProject } from "vitest/node";
import type { TestSigningKey } from "./helpers/provided-context";

const RSA = {
  name: "RSASSA-PKCS1-v1_5",
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
  hash: "SHA-256",
} as const;

async function signingKey(kid: string): Promise<TestSigningKey> {
  const pair = (await crypto.subtle.generateKey(RSA, true, ["sign", "verify"])) as CryptoKeyPair;
  const privateJwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
  const publicJwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  return { kid, privateJwk, publicJwk: { ...publicJwk, kid, alg: "RS256", use: "sig" } as JsonWebKey };
}

/**
 * Generates the RS256 key pairs that stand in for the Access signing keys. The public halves are
 * served by the outbound handler in vitest.config.ts; tests sign with the private halves.
 */
export default async function setup(project: TestProject): Promise<void> {
  project.provide("accessKeys", { k1: await signingKey("k1"), k2: await signingKey("k2") });
}

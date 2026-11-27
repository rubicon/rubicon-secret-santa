// SPDX-License-Identifier: AGPL-3.0-only
import { normalizeEmail } from "../core/validate";

const SKEW_SECONDS = 60;
const KEY_TTL_MS = 10 * 60 * 1000;
const REFETCH_MIN_INTERVAL_MS = 60 * 1000;

/** A JWK as published by Access; the workers `JsonWebKey` type has no `kid`. */
export type AccessJwk = JsonWebKey & { kid?: string };

export interface VerifyOptions {
  teamDomain: string;
  aud: string;
  /** Current time in seconds since the epoch. */
  now: number;
}

const encoder = new TextEncoder();

function base64urlToBytes(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const padded = value.replace(/-/g, "+").replace(/_/g, "/");
  try {
    const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function decodeJsonObject(segment: string): Record<string, unknown> | null {
  const bytes = base64urlToBytes(segment);
  if (bytes === null) return null;
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    return value as Record<string, unknown>;
  } catch {
    return null;
  }
}

function splitToken(jwt: string): [string, string, string] | null {
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  const [header, payload, signature] = parts as [string, string, string];
  if (header === "" || payload === "" || signature === "") return null;
  return [header, payload, signature];
}

/** The header's kid, or null if the token is malformed or not RS256. Performs no key lookup. */
function headerKid(jwt: string): string | null {
  const parts = splitToken(jwt);
  if (parts === null) return null;
  const header = decodeJsonObject(parts[0]);
  if (header === null || header.alg !== "RS256" || typeof header.kid !== "string") return null;
  return header.kid;
}

export async function verifyAccessJwt(
  jwt: string,
  keys: AccessJwk[],
  opts: VerifyOptions,
): Promise<{ email: string } | null> {
  const parts = splitToken(jwt);
  if (parts === null) return null;
  const [headerSegment, payloadSegment, signatureSegment] = parts;

  const header = decodeJsonObject(headerSegment);
  if (header === null || header.alg !== "RS256") return null;
  if (typeof header.kid !== "string") return null;

  const jwk = keys.find((k) => k.kid === header.kid);
  if (jwk === undefined || jwk.kty !== "RSA") return null;

  const signature = base64urlToBytes(signatureSegment);
  if (signature === null) return null;

  let verified: boolean;
  try {
    const key = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    verified = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      signature,
      encoder.encode(`${headerSegment}.${payloadSegment}`),
    );
  } catch {
    return null;
  }
  if (!verified) return null;

  const claims = decodeJsonObject(payloadSegment);
  if (claims === null) return null;

  if (claims.iss !== `https://${opts.teamDomain}`) return null;

  const aud = claims.aud;
  const audOk = Array.isArray(aud) ? aud.includes(opts.aud) : aud === opts.aud;
  if (!audOk) return null;

  if (typeof claims.exp !== "number" || !(claims.exp + SKEW_SECONDS > opts.now)) return null;
  if (claims.nbf !== undefined) {
    if (typeof claims.nbf !== "number" || !(claims.nbf - SKEW_SECONDS <= opts.now)) return null;
  }

  if (typeof claims.email !== "string") return null;
  const email = normalizeEmail(claims.email);
  if (email.length === 0) return null;
  return { email };
}

interface KeyCache {
  keys: AccessJwk[];
  fetchedAt: number;
}

const cache = new Map<string, KeyCache>();

async function downloadKeys(teamDomain: string): Promise<AccessJwk[]> {
  const res = await fetch(`https://${teamDomain}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`Access certs request failed with status ${res.status}.`);
  const body: unknown = await res.json();
  const keys =
    typeof body === "object" && body !== null ? (body as { keys?: unknown }).keys : undefined;
  if (!Array.isArray(keys)) throw new Error("Access certs response has no keys list.");
  return keys.filter(
    (k): k is AccessJwk =>
      typeof k === "object" && k !== null && typeof (k as { kid?: unknown }).kid === "string",
  );
}

/** Public keys for the Access team, cached in module memory for 10 minutes. */
export async function fetchAccessKeys(teamDomain: string): Promise<AccessJwk[]> {
  const hit = cache.get(teamDomain);
  if (hit !== undefined && Date.now() - hit.fetchedAt < KEY_TTL_MS) return hit.keys;
  const keys = await downloadKeys(teamDomain);
  cache.set(teamDomain, { keys, fetchedAt: Date.now() });
  return keys;
}

/**
 * Verifies a token against the team's published keys. When the token's kid is not among the
 * cached keys the keys are fetched once more (at most once a minute, so garbage tokens cannot
 * drive repeated fetches) before the token is rejected.
 */
export async function verifyAccessToken(
  jwt: string,
  opts: VerifyOptions,
): Promise<{ email: string } | null> {
  let keys = await fetchAccessKeys(opts.teamDomain);
  const kid = headerKid(jwt);
  if (kid !== null && !keys.some((k) => k.kid === kid)) {
    const cached = cache.get(opts.teamDomain);
    if (cached === undefined || Date.now() - cached.fetchedAt >= REFETCH_MIN_INTERVAL_MS) {
      const fresh = await downloadKeys(opts.teamDomain);
      cache.set(opts.teamDomain, { keys: fresh, fetchedAt: Date.now() });
      keys = fresh;
    }
  }
  return verifyAccessJwt(jwt, keys, opts);
}

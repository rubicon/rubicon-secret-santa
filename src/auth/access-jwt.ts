// SPDX-License-Identifier: AGPL-3.0-only
import { normalizeEmail } from "../core/validate";

const SKEW_SECONDS = 60;
const KEY_TTL_MS = 10 * 60 * 1000;
const REFETCH_MIN_INTERVAL_MS = 60 * 1000;
/** How long one certs request may take before it is abandoned. */
const FETCH_TIMEOUT_MS = 5000;
/** How long any one request waits for a certs download, its own or one it joined. */
const WAIT_MS = 5000;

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
  /** The last keys downloaded successfully; empty before the first success. */
  keys: AccessJwk[];
  /** When `keys` were downloaded, in ms; -Infinity before the first success. */
  fetchedAt: number;
  /** When the last download started, successful or not, in ms. */
  attemptedAt: number;
}

const cache = new Map<string, KeyCache>();
/** At most one download per team domain at a time; concurrent callers share it. */
const inFlight = new Map<string, Promise<AccessJwk[]>>();

async function downloadKeys(teamDomain: string): Promise<AccessJwk[]> {
  const res = await fetch(`https://${teamDomain}/cdn-cgi/access/certs`, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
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

/**
 * Start a download. The caller has checked that none is running. The attempt time is recorded
 * before the request goes out, so the once-a-minute limit also holds while it is in flight and
 * after it fails. A failed download keeps the last good keys (an empty list if there never were
 * any) and never rejects.
 */
function refresh(teamDomain: string, nowMs: number): Promise<AccessJwk[]> {
  const entry = cache.get(teamDomain) ?? { keys: [], fetchedAt: -Infinity, attemptedAt: nowMs };
  entry.attemptedAt = nowMs;
  cache.set(teamDomain, entry);
  const download = downloadKeys(teamDomain)
    .then(
      (keys) => {
        entry.keys = keys;
        entry.fetchedAt = nowMs;
        return keys;
      },
      () => entry.keys,
    )
    .finally(() => {
      if (inFlight.get(teamDomain) === download) inFlight.delete(teamDomain);
    });
  inFlight.set(teamDomain, download);
  return download;
}

/**
 * Wait for a download, but never longer than this request's own timer. The download may belong
 * to another request, and if that request is cancelled its promise never settles (workerd tears
 * down the I/O of a cancelled request). On timeout the download is forgotten, so a later request
 * may start a new one, and the current keys are used: stale, or empty, which refuses the token.
 */
async function awaitBounded(teamDomain: string, download: Promise<AccessJwk[]>): Promise<AccessJwk[]> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timedOut = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), WAIT_MS);
  });
  try {
    const keys = await Promise.race([download, timedOut]);
    if (keys !== null) return keys;
  } finally {
    clearTimeout(timer);
  }
  if (inFlight.get(teamDomain) === download) inFlight.delete(teamDomain);
  return cache.get(teamDomain)?.keys ?? [];
}

/**
 * The keys to verify with. Fresh keys (under 10 minutes old) are used as they are, at once and
 * even while a download is running, unless `kid` is given and missing from them. Otherwise the
 * request joins the running download, or starts one at most once a minute per team domain;
 * inside that minute the current keys are used, stale or empty. Each request waits at most
 * `WAIT_MS` for a download.
 */
async function keysFor(teamDomain: string, nowMs: number, kid: string | null): Promise<AccessJwk[]> {
  const entry = cache.get(teamDomain);
  if (
    entry !== undefined &&
    nowMs - entry.fetchedAt < KEY_TTL_MS &&
    (kid === null || entry.keys.some((k) => k.kid === kid))
  ) {
    return entry.keys;
  }
  const pending = inFlight.get(teamDomain);
  if (pending !== undefined) return awaitBounded(teamDomain, pending);
  if (entry !== undefined && nowMs - entry.attemptedAt < REFETCH_MIN_INTERVAL_MS) return entry.keys;
  return awaitBounded(teamDomain, refresh(teamDomain, nowMs));
}

/**
 * Public keys for the Access team, cached in module memory for 10 minutes. Never throws: if the
 * certs endpoint fails, the last good keys are returned, or an empty list (which verifies nothing)
 * if there never were any. The unknown-kid refetch is not here but in `verifyAccessToken`, because
 * only it sees the token.
 */
export async function fetchAccessKeys(teamDomain: string): Promise<AccessJwk[]> {
  return keysFor(teamDomain, Date.now(), null);
}

/**
 * Verifies a token against the team's published keys; the entry point for every organizer
 * request. The key cache is timed by `opts.now`. Keys are reused for 10 minutes. When the token's
 * kid is not among them they are fetched again before the token is rejected, at most once a minute
 * per team domain, and concurrent requests share one download, so garbage tokens cannot drive
 * repeated fetches. If the certs endpoint fails, the last good keys are used; with none, the token
 * is refused. Never throws.
 */
export async function verifyAccessToken(
  jwt: string,
  opts: VerifyOptions,
): Promise<{ email: string } | null> {
  const keys = await keysFor(opts.teamDomain, opts.now * 1000, headerKid(jwt));
  return verifyAccessJwt(jwt, keys, opts);
}

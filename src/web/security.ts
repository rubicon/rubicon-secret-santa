// SPDX-License-Identifier: AGPL-3.0-only

/**
 * `connect-src 'self'` lets public/match.js post the fragment to /api/match; without it, fetch
 * falls back to `default-src 'none'` and is blocked.
 */
const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

/** Every powerful browser feature off: the app uses none of them (MDN, Permissions-Policy). */
const PERMISSIONS_POLICY =
  "accelerometer=(), camera=(), display-capture=(), geolocation=(), gyroscope=(), hid=(), magnetometer=(), microphone=(), midi=(), payment=(), serial=(), usb=()";

/**
 * `page` is public content. `organizer` pages show names, emails and the form token, so like the
 * match page and the API they must not be cached or indexed.
 */
export type ResponseKind = "page" | "organizer" | "match" | "api";

/**
 * Every response leaves through here (spec sections 8 and 12). Every kind but `page` also gets
 * `no-store` and `noindex`. The response is copied first, because one from `fetch()` or the
 * assets binding has immutable headers.
 */
export function withSecurityHeaders(res: Response, kind: ResponseKind): Response {
  const out = new Response(res.body, res);
  out.headers.set("Content-Security-Policy", CSP);
  out.headers.set("X-Content-Type-Options", "nosniff");
  // One year, with no includeSubDomains or preload: those reach the operator's other hostnames, so
  // they are the zone owner's choice.
  out.headers.set("Strict-Transport-Security", "max-age=31536000");
  out.headers.set("Permissions-Policy", PERMISSIONS_POLICY);
  // Organizer pages hold the forms. Under `no-referrer` a browser sends `Origin: null` on a plain
  // form POST (Fetch Standard, "append a request `Origin` header"), which checkStateChange refuses.
  // `same-origin` keeps the real Origin on the app's own forms and still sends no referrer to any
  // other site. Every other kind, the match page included (spec section 8), sends none at all.
  out.headers.set("Referrer-Policy", kind === "organizer" ? "same-origin" : "no-referrer");
  if (kind !== "page") {
    out.headers.set("Cache-Control", "no-store");
    out.headers.set("X-Robots-Tag", "noindex");
  }
  return out;
}

const encoder = new TextEncoder();

function base64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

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

function hmacKey(secret: string, usage: "sign" | "verify"): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [usage]);
}

/** The organizer's form token: HMAC-SHA256 of the email under CSRF_SECRET, base64url. */
export async function csrfToken(secret: string, email: string): Promise<string> {
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret, "sign"), encoder.encode(email));
  return base64url(new Uint8Array(sig));
}

/**
 * A state change is allowed only as a POST whose `Origin` is exactly the app's origin and whose
 * form field `csrf` is this organizer's token (spec section 12). The form is read from a clone, so
 * the handler can still read the body.
 *
 * The token is checked with `crypto.subtle.verify`, which recomputes the HMAC and compares it in
 * constant time. A plain string comparison stops at the first differing character, so its timing
 * would tell an attacker how much of a guessed token is right.
 */
export async function checkStateChange(
  req: Request,
  origin: string,
  secret: string,
  email: string,
): Promise<boolean> {
  if (req.method !== "POST") return false;
  if (secret.length === 0) return false;
  if (req.headers.get("Origin") !== origin) return false;
  let submitted: File | string | null;
  try {
    submitted = (await req.clone().formData()).get("csrf");
  } catch {
    return false;
  }
  if (typeof submitted !== "string") return false;
  const bytes = base64urlToBytes(submitted);
  if (bytes === null) return false;
  try {
    return await crypto.subtle.verify("HMAC", await hmacKey(secret, "verify"), bytes, encoder.encode(email));
  } catch {
    return false;
  }
}

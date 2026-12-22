// SPDX-License-Identifier: AGPL-3.0-only
import { inject } from "vitest";
import "./provided-context";

/** The team domain and audience in wrangler.template.jsonc. */
export const TEAM_DOMAIN = "example.cloudflareaccess.com";
export const AUD = "test-aud";

/** The outbound handler's counter endpoint (vitest.config.ts). */
const CONTROL_HOST = "outbound-control.example.com";

const enc = new TextEncoder();

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function segment(value: unknown): string {
  return b64url(enc.encode(JSON.stringify(value)));
}

export interface TokenOptions {
  /** Which provided key signs the token (default k1). */
  kid?: "k1" | "k2";
  /** Team domain for `iss` (default the configured one). */
  teamDomain?: string;
  /** Seconds since the epoch that `exp`, `nbf` and `iat` are relative to (default now). */
  now?: number;
  /** Claims merged over the defaults. */
  claims?: Record<string, unknown>;
}

/** An Access-style RS256 JWT signed with one of the keys global-setup generated. */
export async function signAccessJwt(email: string, opts: TokenOptions = {}): Promise<string> {
  const signer = inject("accessKeys")[opts.kid ?? "k1"];
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const claims = {
    iss: `https://${opts.teamDomain ?? TEAM_DOMAIN}`,
    aud: [AUD],
    email,
    exp: now + 3600,
    nbf: now - 10,
    iat: now - 10,
    ...opts.claims,
  };
  const key = await crypto.subtle.importKey(
    "jwk",
    signer.privateJwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const input = `${segment({ alg: "RS256", kid: signer.kid, typ: "JWT" })}.${segment(claims)}`;
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc.encode(input));
  return `${input}.${b64url(new Uint8Array(sig))}`;
}

/** The header Access adds in front of the Worker, for `email`. */
export async function accessHeaders(email: string, overrides: TokenOptions = {}): Promise<Record<string, string>> {
  return { "Cf-Access-Jwt-Assertion": await signAccessJwt(email, overrides) };
}

/** How many certs requests the outbound handler has served for `host`. */
export async function certsRequests(host: string): Promise<number> {
  const res = await fetch(`https://${CONTROL_HOST}/count?host=${encodeURIComponent(host)}`);
  const body = (await res.json()) as { count: number };
  return body.count;
}

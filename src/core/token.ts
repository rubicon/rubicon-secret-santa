// SPDX-License-Identifier: AGPL-3.0-only

const TOKEN_BYTES = 32;
const FRAGMENT_PATTERN = /^([0-9a-f]{64})\.([A-Za-z0-9_-]{43})$/;

/** A fresh private-link token: 32 random bytes as 43 unpadded base64url characters. */
export function generateToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(TOKEN_BYTES));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** SHA-256 of the token, as lowercase hex. Only this hash is ever stored. */
export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  let hex = "";
  for (const byte of new Uint8Array(digest)) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

/** Parse a URL fragment of the form `<drawing id>.<token>`; null unless it matches exactly. */
export function parseMatchFragment(fragment: string): { drawingId: string; token: string } | null {
  const body = fragment.startsWith("#") ? fragment.slice(1) : fragment;
  const match = FRAGMENT_PATTERN.exec(body);
  if (match === null) return null;
  return { drawingId: match[1]!, token: match[2]! };
}

/** The participant link. The token sits in the fragment, so it is never sent to the server. */
export function matchLink(origin: string, drawingId: string, token: string): string {
  return `${origin}/m#${drawingId}.${token}`;
}

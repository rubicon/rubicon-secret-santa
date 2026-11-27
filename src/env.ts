// SPDX-License-Identifier: AGPL-3.0-only
import { normalizeEmail } from "./core/validate";

export interface AppConfig {
  appName: string;
  origin: string;
  sender: string;
  organizers: ReadonlySet<string>;
  admins: ReadonlySet<string>;
  teamDomain: string;
  aud: string;
}

function emailList(raw: string): Set<string> {
  const out = new Set<string>();
  for (const part of raw.split(",")) {
    const email = normalizeEmail(part);
    if (email.length > 0) out.add(email);
  }
  return out;
}

function parseOrigin(raw: string): string {
  const value = raw.trim();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("APP_ORIGIN must be an https:// origin.");
  }
  if (url.protocol !== "https:") throw new Error("APP_ORIGIN must be an https:// origin.");
  if (url.origin !== value.replace(/\/$/, "")) {
    throw new Error("APP_ORIGIN must be only a scheme and host, with no path, query or credentials.");
  }
  return url.origin;
}

export function parseConfig(env: Env): AppConfig {
  const organizers = emailList(env.ORGANIZERS);
  const admins = emailList(env.ADMINS);
  for (const admin of admins) {
    if (!organizers.has(admin)) throw new Error("Every admin must also be listed in ORGANIZERS.");
  }

  const teamDomain = env.ACCESS_TEAM_DOMAIN.trim();
  if (!/^[A-Za-z0-9.-]+$/.test(teamDomain)) {
    throw new Error("ACCESS_TEAM_DOMAIN must be a bare hostname.");
  }
  const aud = env.ACCESS_AUD.trim();
  if (aud.length === 0) throw new Error("ACCESS_AUD must not be empty.");

  return {
    appName: env.APP_NAME,
    origin: parseOrigin(env.APP_ORIGIN),
    sender: normalizeEmail(env.SENDER),
    organizers,
    admins,
    teamDomain,
    aud,
  };
}

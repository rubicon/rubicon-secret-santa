// SPDX-License-Identifier: AGPL-3.0-only
// The Access key cache, refetch limit and outage fallback, against the certs endpoint served by
// the outbound handler in vitest.config.ts. Each test owns one team domain there, so neither the
// module-level cache nor the request counters are shared between tests. Time is the `now` passed
// to verifyAccessToken.
import { describe, expect, it } from "vitest";
import { verifyAccessToken } from "../../src/auth/access-jwt";
import { AUD, certsRequests, signAccessJwt } from "../helpers/access";

const T0 = 1_900_000_000;
const EMAIL = "organizer@example.com";

function opts(teamDomain: string, now: number) {
  return { teamDomain, aud: AUD, now };
}

async function verify(teamDomain: string, now: number, kid: "k1" | "k2" = "k1") {
  const jwt = await signAccessJwt(EMAIL, { kid, teamDomain, now });
  return verifyAccessToken(jwt, opts(teamDomain, now));
}

describe("verifyAccessToken key cache", () => {
  it("reuses the keys for 10 minutes and fetches again after", async () => {
    const host = "ttl.access.example.com";
    expect(await verify(host, T0)).toEqual({ email: EMAIL });
    expect(await certsRequests(host)).toBe(1);
    expect(await verify(host, T0 + 599)).toEqual({ email: EMAIL });
    expect(await certsRequests(host)).toBe(1);
    expect(await verify(host, T0 + 600)).toEqual({ email: EMAIL });
    expect(await certsRequests(host)).toBe(2);
  });

  it("fetches again for an unknown kid, at most once a minute", async () => {
    const host = "rotate.access.example.com";
    expect(await verify(host, T0)).toEqual({ email: EMAIL });
    expect(await certsRequests(host)).toBe(1);
    // k2 is not served yet; within the minute it is refused without a fetch.
    expect(await verify(host, T0 + 30, "k2")).toBeNull();
    expect(await certsRequests(host)).toBe(1);
    expect(await verify(host, T0 + 59, "k2")).toBeNull();
    expect(await certsRequests(host)).toBe(1);
    // A minute after the last fetch, the unknown kid triggers one refetch, which now serves k2.
    expect(await verify(host, T0 + 60, "k2")).toEqual({ email: EMAIL });
    expect(await certsRequests(host)).toBe(2);
    expect(await verify(host, T0 + 61, "k2")).toEqual({ email: EMAIL });
    expect(await verify(host, T0 + 62)).toEqual({ email: EMAIL });
    expect(await certsRequests(host)).toBe(2);
  });

  it("coalesces concurrent unknown-kid refetches into one request", async () => {
    const host = "concurrent.access.example.com";
    expect(await verify(host, T0)).toEqual({ email: EMAIL });
    const results = await Promise.all([verify(host, T0 + 60, "k2"), verify(host, T0 + 60, "k2")]);
    expect(results).toEqual([{ email: EMAIL }, { email: EMAIL }]);
    expect(await certsRequests(host)).toBe(2);
  });

  it("coalesces concurrent first fetches into one request", async () => {
    const host = "cold.access.example.com";
    const results = await Promise.all([verify(host, T0), verify(host, T0), verify(host, T0)]);
    expect(results).toEqual([{ email: EMAIL }, { email: EMAIL }, { email: EMAIL }]);
    expect(await certsRequests(host)).toBe(1);
  });

  it("keeps using the last good keys while the certs endpoint fails, retrying once a minute", async () => {
    const host = "outage.access.example.com";
    expect(await verify(host, T0)).toEqual({ email: EMAIL });
    expect(await certsRequests(host)).toBe(1);
    // The TTL has run out and the endpoint now answers 503: the stale keys still verify.
    expect(await verify(host, T0 + 600)).toEqual({ email: EMAIL });
    expect(await certsRequests(host)).toBe(2);
    expect(await verify(host, T0 + 630)).toEqual({ email: EMAIL });
    expect(await certsRequests(host)).toBe(2);
    expect(await verify(host, T0 + 660)).toEqual({ email: EMAIL });
    expect(await certsRequests(host)).toBe(3);
    // An unknown kid during the outage is refused, not thrown.
    expect(await verify(host, T0 + 720, "k2")).toBeNull();
  });

  it("gives up on a certs request after 5 seconds and ignores its late answer", { timeout: 20_000 }, async () => {
    const host = "hang.access.example.com";
    const started = Date.now();
    expect(await verify(host, T0)).toBeNull();
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(4900);
    expect(elapsed).toBeLessThan(6900);
    expect(await certsRequests(host)).toBe(1);
    // The handler answers at 7 s. The abandoned request must not fill the cache when it does.
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, 7500 - (Date.now() - started))));
    expect(await verify(host, T0 + 30)).toBeNull();
    expect(await certsRequests(host)).toBe(1);
  });

  it("serves a cached kid at once while a refetch for an unknown kid is in flight", { timeout: 20_000 }, async () => {
    const host = "busy.access.example.com";
    expect(await verify(host, T0)).toEqual({ email: EMAIL });
    // An unknown kid a minute later starts a refetch that takes 3 s.
    const refetch = verify(host, T0 + 60, "k2");
    const started = Date.now();
    expect(await verify(host, T0 + 60)).toEqual({ email: EMAIL });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(await refetch).toEqual({ email: EMAIL });
    expect(await certsRequests(host)).toBe(2);
  });

  it("falls back to the expired keys when their refetch times out", { timeout: 20_000 }, async () => {
    const host = "stale.access.example.com";
    expect(await verify(host, T0)).toEqual({ email: EMAIL });
    // Past the TTL; the refetch answers only after 7 s, so the bounded wait gives up first.
    const started = Date.now();
    expect(await verify(host, T0 + 600)).toEqual({ email: EMAIL });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(4900);
    expect(elapsed).toBeLessThan(6900);
    expect(await certsRequests(host)).toBe(2);
  });

  it("refuses, and does not throw, when no keys were ever fetched", async () => {
    const host = "down.access.example.com";
    expect(await verify(host, T0)).toBeNull();
    expect(await certsRequests(host)).toBe(1);
    expect(await verify(host, T0 + 30)).toBeNull();
    expect(await certsRequests(host)).toBe(1);
    expect(await verify(host, T0 + 60)).toBeNull();
    expect(await certsRequests(host)).toBe(2);
  });
});

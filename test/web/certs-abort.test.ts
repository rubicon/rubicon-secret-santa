// SPDX-License-Identifier: AGPL-3.0-only
// Review I1: a request cancelled while it is the one fetching Access certs must not stall the
// sign-ins that share that fetch. The outbound handler answers the configured team domain after
// one second, and this file's module state is its own, so request A below starts the fetch.
import { exports } from "cloudflare:workers";
import { expect, it } from "vitest";
import { accessHeaders } from "../helpers/access";

const URL_ = "https://santa.example.com/organizer";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The response status, or "TIMEOUT" if none came within `ms`. */
function statusWithin(res: Promise<Response>, ms: number): Promise<number | "TIMEOUT"> {
  return Promise.race([res.then((r) => r.status), sleep(ms).then(() => "TIMEOUT" as const)]);
}

it("later organizer requests finish after the fetching request is cancelled", { timeout: 30_000 }, async () => {
  const headers = await accessHeaders("organizer@example.com");
  const controller = new AbortController();
  const a = exports.default
    .fetch(URL_, { headers, signal: controller.signal })
    .then((r) => r.status, () => "aborted" as const);
  await sleep(200);
  const b = statusWithin(exports.default.fetch(URL_, { headers }), 9000);
  await sleep(200);
  controller.abort();
  expect(await a).toBe("aborted");

  // B shared A's fetch. It answers within its own bound: 200 or the generic 403, never a hang.
  expect([200, 403]).toContain(await b);
  // B's timeout forgot the dead fetch, so C does not wait on it at all.
  const c = await statusWithin(exports.default.fetch(URL_, { headers }), 3000);
  expect([200, 403]).toContain(c);
});

// SPDX-License-Identifier: AGPL-3.0-only
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const CERTS_PATH = "/cdn-cgi/access/certs";

/**
 * Answers GET /count?host=<host> with how many certs requests that host has served. Must match
 * CONTROL_HOST in test/helpers/access.ts.
 */
const CONTROL_HOST = "outbound-control.example.com";

type Step = ReadonlyArray<"k1" | "k2"> | 503;

/**
 * What each test team domain's certs endpoint returns on its first, second, ... request; the last
 * step repeats. Each key-cache test uses its own host, so the Worker's module-level key cache and
 * these counters never leak between tests.
 */
const PLANS: Record<string, readonly Step[]> = {
  "example.cloudflareaccess.com": [["k1"]],
  "ttl.access.example.com": [["k1"]],
  "rotate.access.example.com": [["k1"], ["k1", "k2"]],
  "concurrent.access.example.com": [["k1"], ["k1", "k2"]],
  "cold.access.example.com": [["k1"]],
  "outage.access.example.com": [["k1"], 503],
  "down.access.example.com": [503],
};

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
}

export default defineConfig({
  plugins: [
    cloudflareTest(({ inject }) => {
      const keys = inject("accessKeys");
      const counts = new Map<string, number>();
      return {
        wrangler: { configPath: "./wrangler.template.jsonc" },
        miniflare: {
          bindings: { CSRF_SECRET: "test-csrf-secret" },
          // Every global fetch() from the Worker and the tests lands here (Miniflare
          // WorkerOptions.outboundService, function form). Nothing reaches the network.
          outboundService: (request) => {
            const url = new URL(request.url);
            if (url.hostname === CONTROL_HOST && url.pathname === "/count") {
              return json({ count: counts.get(url.searchParams.get("host") ?? "") ?? 0 });
            }
            const plan = PLANS[url.hostname];
            if (plan === undefined || url.pathname !== CERTS_PATH || request.method !== "GET") {
              return new Response("Not found", { status: 404 });
            }
            const served = (counts.get(url.hostname) ?? 0) + 1;
            counts.set(url.hostname, served);
            const step = plan[Math.min(served, plan.length) - 1]!;
            if (step === 503) return new Response("Service unavailable", { status: 503 });
            return json({ keys: step.map((kid) => keys[kid].publicJwk) });
          },
        },
      };
    }),
  ],
  test: {
    globalSetup: ["./test/global-setup.ts"],
  },
});

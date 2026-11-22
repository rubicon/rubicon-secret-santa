// SPDX-License-Identifier: AGPL-3.0-only
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.template.jsonc" },
      miniflare: { bindings: { CSRF_SECRET: "test-csrf-secret" } },
    }),
  ],
  test: {
    globalSetup: ["./test/global-setup.ts"],
  },
});

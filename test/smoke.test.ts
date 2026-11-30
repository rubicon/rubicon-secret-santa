// SPDX-License-Identifier: AGPL-3.0-only
import { env, exports } from "cloudflare:workers";
import { expect, it } from "vitest";

it("serves the home page", async () => {
  const res = await exports.default.fetch("https://santa.example.com/");
  expect(res.status).toBe(200);
});

// Runtime fact 1: a Durable Object id from newUniqueId().toString() is 64 lowercase hex
// characters. Anything that stores or validates a drawing id relies on this length.
it("issues 64-character lowercase hex Durable Object ids", () => {
  const id = env.DRAWING.newUniqueId().toString();
  expect(id).toHaveLength(64);
  expect(id).toMatch(/^[0-9a-f]{64}$/);
});

// Runtime fact 2: under the Workers Vitest plugin, env.EMAIL.send() is callable with a
// structured message and resolves with a messageId. Email sending is tested against this
// real binding, not a mock.
it("sends email through the EMAIL binding and resolves a messageId", async () => {
  const result = await env.EMAIL.send({
    to: "recipient@example.com",
    from: "santa@mail.example.com",
    subject: "Smoke test",
    text: "Plain text body",
    html: "<p>HTML body</p>",
  });
  expect(typeof result.messageId).toBe("string");
  expect(result.messageId.length).toBeGreaterThan(0);
});

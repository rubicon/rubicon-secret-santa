// SPDX-License-Identifier: AGPL-3.0-only
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { sendEmail, type OutboundEmail } from "../../src/email/mailer";

const SENDER = "santa@mail.example.com";
const ALLOWED: ReadonlySet<string> = new Set(["ana@example.com", "organizer@example.com"]);

function message(overrides: Partial<OutboundEmail> = {}): OutboundEmail {
  return {
    to: "ana@example.com",
    from: SENDER,
    subject: "Your Secret Santa match",
    text: "Hello",
    html: "<p>Hello</p>",
    ...overrides,
  };
}

// The real local send_email binding from wrangler.template.jsonc. It accepts any recipient and
// refuses (with an error that has no code) a sender outside allowed_sender_addresses, so an
// E_RELAY_REFUSED result can only come from sendEmail's own check.
describe("sendEmail", () => {
  it("refuses a recipient outside the allowed set without sending", async () => {
    expect(await sendEmail(env.EMAIL, message({ to: "stranger@example.com" }), ALLOWED, SENDER)).toEqual({
      state: "failed",
      code: "E_RELAY_REFUSED",
    });
  });

  it("refuses a from address other than the sender without sending", async () => {
    expect(
      await sendEmail(env.EMAIL, message({ from: "someone@mail.example.com" }), ALLOWED, SENDER),
    ).toEqual({ state: "failed", code: "E_RELAY_REFUSED" });
  });

  it("sends an allowed message and returns its message id", async () => {
    const outcome = await sendEmail(env.EMAIL, message(), ALLOWED, SENDER);
    expect(outcome.state).toBe("sent");
    if (outcome.state !== "sent") throw new Error("expected sent");
    expect(typeof outcome.messageId).toBe("string");
    expect(outcome.messageId.length).toBeGreaterThan(0);
  });

  it("compares the recipient after trimming and lowercasing", async () => {
    const outcome = await sendEmail(env.EMAIL, message({ to: " Ana@Example.com " }), ALLOWED, SENDER);
    expect(outcome.state).toBe("sent");
  });
});

// SPDX-License-Identifier: AGPL-3.0-only
import { classifySendError, type SendOutcome } from "../core/send-state";
import { normalizeEmail } from "../core/validate";

/** One message to one recipient. There is no cc, bcc, header or attachment field. */
export interface OutboundEmail {
  to: string;
  from: string;
  subject: string;
  text: string;
  html: string;
}

/**
 * Send one message through the `send_email` binding (spec section 10, anti-relay rules).
 *
 * Refuses, without calling the binding, unless the recipient is in `allowed` (compared lowercase,
 * after trimming) and `from` is exactly the configured sender. Every argument is built before the
 * `try`, so a `TypeError` that `classifySendError` sees came from the call itself.
 */
export async function sendEmail(
  binding: Env["EMAIL"],
  msg: OutboundEmail,
  allowed: ReadonlySet<string>,
  sender: string,
): Promise<SendOutcome> {
  const to = normalizeEmail(msg.to);
  if (!allowed.has(to) || msg.from !== sender) return { state: "failed", code: "E_RELAY_REFUSED" };
  const message = { to, from: msg.from, subject: msg.subject, text: msg.text, html: msg.html };
  try {
    const result = await binding.send(message);
    return { state: "sent", messageId: result.messageId };
  } catch (err) {
    return classifySendError(err);
  }
}

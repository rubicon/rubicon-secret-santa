// SPDX-License-Identifier: AGPL-3.0-only

export type SendState = "pending" | "sending" | "sent" | "failed" | "unknown";

export type SendOutcome =
  | { state: "sent"; messageId: string }
  | { state: "failed"; code: string }
  | { state: "unknown" }
  | { state: "retry"; code: string };

const TRANSITIONS: Record<SendState, readonly SendState[]> = {
  pending: ["sending"],
  sending: ["sent", "failed", "unknown", "pending"],
  sent: [],
  failed: ["pending"],
  unknown: ["pending"],
};

/** failed -> pending and unknown -> pending happen only on an explicit organizer resend. */
export function canTransition(from: SendState, to: SendState): boolean {
  return TRANSITIONS[from].includes(to);
}

export const MAX_SEND_RETRIES = 3;

const BASE_RETRY_DELAY_MS = 30_000;

export function retryDelayMs(attempt: number): number {
  return BASE_RETRY_DELAY_MS * 2 ** attempt;
}

const RETRY_CODES: ReadonlySet<string> = new Set([
  "E_RATE_LIMIT_EXCEEDED",
  "E_EMAIL_SENDING_NOT_READY",
]);

/**
 * Codes that do not rule out that the message was accepted: "Internal service error" and "Could
 * not deliver the email" (owner's decision, 2026-11-29).
 */
const UNKNOWN_CODES: ReadonlySet<string> = new Set([
  "E_INTERNAL_SERVER_ERROR",
  "E_DELIVERY_FAILED",
]);

/**
 * Classify an error thrown by the Workers `send_email` binding. The error code is read from
 * `err.code`: https://developers.cloudflare.com/email-service/api/send-emails/workers-api/
 * ("Email Service errors have .code and .message properties").
 *
 * `failed` is used only when the error establishes the message was not accepted. An error with
 * no code (transport or runtime failure, or a `TypeError` from the call itself, since the mailer
 * builds every argument before the call, review M2) and the codes above are `unknown`, which is
 * never resent automatically.
 */
export function classifySendError(err: unknown): SendOutcome {
  const code =
    typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
  if (typeof code !== "string" || code === "") return { state: "unknown" };
  if (UNKNOWN_CODES.has(code)) return { state: "unknown" };
  if (RETRY_CODES.has(code)) return { state: "retry", code };
  return { state: "failed", code };
}

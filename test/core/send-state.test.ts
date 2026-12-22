// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import {
  MAX_SEND_RETRIES,
  canTransition,
  classifySendError,
  retryDelayMs,
  type SendState,
} from "../../src/core/send-state";

const STATES: SendState[] = ["pending", "sending", "sent", "failed", "unknown"];

function coded(code: string): Error & { code: string } {
  return Object.assign(new Error("send failed"), { code });
}

describe("canTransition", () => {
  const allowed: Array<[SendState, SendState]> = [
    ["pending", "sending"],
    ["sending", "sent"],
    ["sending", "failed"],
    ["sending", "unknown"],
    ["sending", "pending"],
    ["failed", "pending"],
    ["unknown", "pending"],
  ];

  it("allows exactly the listed transitions", () => {
    for (const from of STATES) {
      for (const to of STATES) {
        const expected = allowed.some(([f, t]) => f === from && t === to);
        expect(canTransition(from, to), `${from} -> ${to}`).toBe(expected);
      }
    }
  });

  it("never lets a sent record go back to pending", () => {
    expect(canTransition("sent", "pending")).toBe(false);
  });
});

describe("classifySendError", () => {
  it("retries on E_RATE_LIMIT_EXCEEDED", () => {
    expect(classifySendError(coded("E_RATE_LIMIT_EXCEEDED"))).toEqual({
      state: "retry",
      code: "E_RATE_LIMIT_EXCEEDED",
    });
  });

  it("retries on E_EMAIL_SENDING_NOT_READY", () => {
    expect(classifySendError(coded("E_EMAIL_SENDING_NOT_READY"))).toEqual({
      state: "retry",
      code: "E_EMAIL_SENDING_NOT_READY",
    });
  });

  it("fails on E_DAILY_LIMIT_EXCEEDED", () => {
    expect(classifySendError(coded("E_DAILY_LIMIT_EXCEEDED"))).toEqual({
      state: "failed",
      code: "E_DAILY_LIMIT_EXCEEDED",
    });
  });

  it("fails on E_RECIPIENT_SUPPRESSED", () => {
    expect(classifySendError(coded("E_RECIPIENT_SUPPRESSED"))).toEqual({
      state: "failed",
      code: "E_RECIPIENT_SUPPRESSED",
    });
  });

  it("fails with the code for any other code", () => {
    expect(classifySendError(coded("E_SOMETHING_NEW"))).toEqual({
      state: "failed",
      code: "E_SOMETHING_NEW",
    });
  });

  it("is unknown for an error with no code", () => {
    expect(classifySendError(new Error("network down"))).toEqual({ state: "unknown" });
  });

  it("is unknown for an empty or non-string code", () => {
    expect(classifySendError(Object.assign(new Error("x"), { code: "" }))).toEqual({
      state: "unknown",
    });
    expect(classifySendError(Object.assign(new Error("x"), { code: 500 }))).toEqual({
      state: "unknown",
    });
  });

  it("is unknown for a thrown non-object", () => {
    expect(classifySendError("boom")).toEqual({ state: "unknown" });
    expect(classifySendError(undefined)).toEqual({ state: "unknown" });
    expect(classifySendError(null)).toEqual({ state: "unknown" });
  });

  it("is unknown for E_INTERNAL_SERVER_ERROR and E_DELIVERY_FAILED: acceptance is not ruled out", () => {
    expect(classifySendError(coded("E_INTERNAL_SERVER_ERROR"))).toEqual({ state: "unknown" });
    expect(classifySendError(coded("E_DELIVERY_FAILED"))).toEqual({ state: "unknown" });
  });

  it("is unknown for a TypeError thrown during the call (review M2)", () => {
    // The mailer builds every argument before the try, so a TypeError here came from the call.
    expect(classifySendError(new TypeError("bad"))).toEqual({ state: "unknown" });
  });
});

describe("retry policy", () => {
  it("caps retries at 3", () => {
    expect(MAX_SEND_RETRIES).toBe(3);
  });

  it("backs off 30 s times 2 to the attempt", () => {
    expect(retryDelayMs(0)).toBe(30_000);
    expect(retryDelayMs(1)).toBe(60_000);
    expect(retryDelayMs(2)).toBe(120_000);
  });
});

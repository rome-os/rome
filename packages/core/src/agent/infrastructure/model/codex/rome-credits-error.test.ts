import { describe, expect, it } from "@rstest/core";
import {
  isRomeCreditsExhaustedError,
  isRomeCreditsModelNotServedError,
  isRomeCreditsRequestTooLargeError,
} from "./rome-credits-error.js";

describe("Rome credits error", () => {
  it("recognizes the gateway's body_too_large 413 by status and message", () => {
    expect(
      isRomeCreditsRequestTooLargeError({
        message:
          "unexpected status 413 Payload Too Large: The request exceeds the gateway limit., url: http://127.0.0.1:4141/_internal/rome-credits/v1/responses",
      }),
    ).toBe(true);
    expect(
      isRomeCreditsRequestTooLargeError({
        error: { code: "body_too_large" },
        codexErrorInfo: { responseStreamConnectionFailed: { httpStatusCode: 413 } },
      }),
    ).toBe(true);
    // A 413 from elsewhere, or the words without the status, is not the gateway's limit.
    expect(isRomeCreditsRequestTooLargeError({ message: "413 Payload Too Large" })).toBe(false);
    expect(
      isRomeCreditsRequestTooLargeError({ message: "The request exceeds the gateway limit." }),
    ).toBe(false);
  });

  it("recognizes the gateway's model_not_allowed by code or message", () => {
    expect(
      isRomeCreditsModelNotServedError({
        error: { code: "model_not_allowed" },
        codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 403 } },
      }),
    ).toBe(true);
    expect(isRomeCreditsModelNotServedError({ error: { code: "model_not_allowed" } })).toBe(false);
    expect(
      isRomeCreditsModelNotServedError({
        message:
          "unexpected status 403 Forbidden: This model is not available from Rome credits., url: http://test",
      }),
    ).toBe(true);
    expect(isRomeCreditsModelNotServedError({ message: "403 Forbidden" })).toBe(false);
  });

  it("recognizes #124's insufficient_credits 402", () => {
    expect(
      isRomeCreditsExhaustedError({
        message: "Rome credits are used up. insufficient_credits",
        codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 402 } },
      }),
    ).toBe(true);
  });

  it("recognizes the 402 message preserved by bundled Codex", () => {
    expect(
      isRomeCreditsExhaustedError({
        message:
          "unexpected status 402 Payment Required: Rome credits are used up., url: http://test",
        codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 402 } },
        additionalDetails: null,
      }),
    ).toBe(true);
  });

  it("does not treat an unrelated 402 or bare code as exhausted credits", () => {
    expect(
      isRomeCreditsExhaustedError({
        codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 402 } },
      }),
    ).toBe(false);
    expect(isRomeCreditsExhaustedError({ message: "insufficient_credits" })).toBe(false);
  });
});

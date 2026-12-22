import { describe, expect, it } from "@rstest/core";
import { Effect } from "effect";
import { CredentialRejected } from "../errors.js";
import type { Credential } from "../types.js";
import { renewal } from "./renewal.js";

const renewed: Credential = { material: { token: "new" }, expiresAt: "never" };

describe("renewal", () => {
  it("answers refused only when the platform refused", async () => {
    const refusing = () => {
      throw new CredentialRejected({ cause: new Error("invalid_grant") });
    };
    expect(await Effect.runPromise(renewal(refusing, 1, () => true))).toEqual({
      answer: "refused",
      reason: "invalid_grant",
    });
    expect(
      await Effect.runPromise(
        renewal(
          async () => "needs-fix",
          1,
          () => true,
        ),
      ),
    ).toMatchObject({ answer: "refused" });
  });

  it("answers unavailable, not refused, for a renewer that fails some other way", async () => {
    // A bug or an unwrapped network error says nothing about the credential.
    const broken = () => {
      throw new TypeError("Cannot read properties of undefined");
    };
    expect(await Effect.runPromise(renewal(broken, 1, () => true))).toEqual({
      answer: "unavailable",
      reason: "Cannot read properties of undefined",
    });
  });

  it("tries again while the platform cannot answer, and stops once nothing waits", async () => {
    let calls = 0;
    const unavailable = () => {
      calls++;
      throw new Error("offline");
    };
    expect(await Effect.runPromise(renewal(unavailable, 1, () => true))).toMatchObject({
      answer: "unavailable",
    });
    expect(calls).toBe(4);

    calls = 0;
    await Effect.runPromise(renewal(unavailable, 1, () => false));
    expect(calls).toBe(1);
  });

  it("answers renewed with the platform's credential", async () => {
    expect(
      await Effect.runPromise(
        renewal(
          async () => renewed,
          1,
          () => true,
        ),
      ),
    ).toEqual({
      answer: "renewed",
      credential: renewed,
    });
  });
});

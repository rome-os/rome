import { describe, expect, it } from "@rstest/core";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { CredentialRejected, RenewalUnavailable } from "../errors.js";
import type { Credential } from "../types.js";
import { renewal } from "./renewal.js";

const renewed: Credential = { material: { token: "new" }, expiresAt: "never" };
const wanted = () => true;

describe("renewal", () => {
  it("answers refused only when the platform refused, and asks it once", async () => {
    let calls = 0;
    const refusing = () =>
      Effect.suspend(() => {
        calls++;
        return Effect.fail(new CredentialRejected({ cause: new Error("invalid_grant") }));
      });
    expect(await Effect.runPromise(renewal(refusing, 1, wanted))).toEqual({
      answer: "refused",
      reason: "invalid_grant",
    });
    expect(calls).toBe(1);
  });

  it("answers unavailable, not refused, for a renewer that throws", async () => {
    // A bug says nothing about the credential.
    const broken = () => {
      throw new TypeError("Cannot read properties of undefined");
    };
    expect(await Effect.runPromise(renewal(broken, 1, wanted))).toEqual({
      answer: "unavailable",
      reason: "Cannot read properties of undefined",
    });
  });

  it("tries again while the platform cannot answer, and stops once nothing waits", async () => {
    let calls = 0;
    const unavailable = () =>
      Effect.suspend(() => {
        calls++;
        return Effect.fail(new RenewalUnavailable({ message: "offline" }));
      });
    expect(await Effect.runPromise(renewal(unavailable, 1, wanted))).toEqual({
      answer: "unavailable",
      reason: "offline",
    });
    expect(calls).toBe(4);

    calls = 0;
    await Effect.runPromise(renewal(unavailable, 1, () => false));
    expect(calls).toBe(1);
  });

  it("ends the kind's request when no answer comes within 30 s", async () => {
    let ended = false;
    const hanging = () =>
      Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => (ended = true))));
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const running = yield* Effect.forkChild(renewal(hanging, 1, wanted));
        yield* TestClock.adjust("30 seconds");
        return yield* Fiber.join(running);
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(outcome).toEqual({ answer: "unavailable", reason: "no answer within 30s" });
    expect(ended).toBe(true);
  });

  it("answers renewed with the platform's credential", async () => {
    expect(await Effect.runPromise(renewal(() => Effect.succeed(renewed), 1, wanted))).toEqual({
      answer: "renewed",
      credential: renewed,
    });
  });
});

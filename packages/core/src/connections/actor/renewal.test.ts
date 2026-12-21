import { describe, expect, it } from "@rstest/core";
import { Effect } from "effect";
import { RenewalUnavailable } from "../errors.js";
import type { Credential } from "../types.js";
import { renewal } from "./renewal.js";

const renewed: Credential = { material: { token: "new" }, expiresAt: "never" };

describe("renewal", () => {
  it("answers refused for a renewer that throws before it returns a promise", async () => {
    const outcome = await Effect.runPromise(
      renewal(
        () => {
          throw new Error("invalid_grant");
        },
        1,
        () => true,
      ),
    );
    expect(outcome).toEqual({ answer: "refused", reason: "invalid_grant" });
  });

  it("tries again while the platform cannot answer, and stops once nothing waits", async () => {
    let calls = 0;
    const unavailable = () => {
      calls++;
      throw new RenewalUnavailable("offline");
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

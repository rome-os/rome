// The ways to renew a credential.

import { describe, expect, it, rs } from "@rstest/core";
import { Effect } from "effect";
import { CredentialRejected } from "./errors.js";
import { renewThroughRomeCloud } from "./schemes.js";
import { heldAccount } from "./test-fixtures.js";

describe("a renewal through Rome Cloud", () => {
  it("refuses to renew when no refresh is wired", async () => {
    const renew = renewThroughRomeCloud();
    await expect(
      Effect.runPromise(
        renew(
          heldAccount({
            material: { accessToken: "gho_x", refreshToken: "ghr_y" },
            expiresAt: "never",
          }),
        ),
      ),
    ).rejects.toBeInstanceOf(CredentialRejected);
  });

  it("renews through the wired refresh with the credential's refresh token", async () => {
    const next = { material: { accessToken: "shpat_new" }, expiresAt: new Date(0) };
    const refresh = rs.fn(async () => next);
    const renew = renewThroughRomeCloud(refresh);

    await expect(
      Effect.runPromise(
        renew(
          heldAccount({
            material: { accessToken: "shpat_old", refreshToken: "shprt_old" },
            expiresAt: new Date(0),
          }),
        ),
      ),
    ).resolves.toBe(next);
    expect(refresh).toHaveBeenCalledWith("shprt_old");
  });

  it("tells the provider's refusal from no answer", async () => {
    const renewing = (failure: Error) =>
      Effect.runPromise(
        Effect.flip(
          renewThroughRomeCloud(() => Promise.reject(failure))(
            heldAccount({
              material: { accessToken: "old", refreshToken: "spent" },
              expiresAt: new Date(0),
            }),
          ),
        ),
      );
    const refused = new CredentialRejected({ cause: new Error("invalid_grant") });
    expect(await renewing(refused)).toBe(refused);
    expect(await renewing(new Error("Rome Cloud is offline"))).toMatchObject({
      _tag: "RenewalUnavailable",
      message: "Rome Cloud is offline",
    });
  });

  it("refuses when the credential carries no refresh token", async () => {
    const refresh = rs.fn(async () => ({ material: {}, expiresAt: "never" as const }));
    const renew = renewThroughRomeCloud(refresh);

    await expect(
      Effect.runPromise(
        renew(heldAccount({ material: { accessToken: "shpat_old" }, expiresAt: new Date(0) })),
      ),
    ).rejects.toBeInstanceOf(CredentialRejected);
    expect(refresh).not.toHaveBeenCalled();
  });
});

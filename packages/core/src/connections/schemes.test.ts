// The shipped auth-scheme builders.

import { describe, expect, it, rs } from "@rstest/core";
import { Effect } from "effect";
import { CredentialRejected } from "./errors.js";
import { pasted, romeCloudOAuth } from "./schemes.js";
import { heldAccount } from "./test-fixtures.js";

describe("pasted", () => {
  it("refuses to renew: only the guardian gives a new credential", async () => {
    await expect(
      Effect.runPromise(pasted().renew(heldAccount({ material: {}, expiresAt: "never" }))),
    ).rejects.toBeInstanceOf(CredentialRejected);
  });

  it("carries the kind's setup", () => {
    const setup = async function* () {} as unknown as NonNullable<
      ReturnType<typeof pasted>["setup"]
    >;
    expect(pasted(setup).setup).toBe(setup);
  });
});

describe("romeCloudOAuth", () => {
  it("refuses to renew when no refresh is wired", async () => {
    const scheme = romeCloudOAuth({});
    await expect(
      Effect.runPromise(
        scheme.renew(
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
    const scheme = romeCloudOAuth({ refresh });

    await expect(
      Effect.runPromise(
        scheme.renew(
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
          romeCloudOAuth({ refresh: () => Promise.reject(failure) }).renew(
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
    const scheme = romeCloudOAuth({ refresh });

    await expect(
      Effect.runPromise(
        scheme.renew(
          heldAccount({ material: { accessToken: "shpat_old" }, expiresAt: new Date(0) }),
        ),
      ),
    ).rejects.toBeInstanceOf(CredentialRejected);
    expect(refresh).not.toHaveBeenCalled();
  });
});

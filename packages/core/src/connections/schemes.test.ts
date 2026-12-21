// The shipped auth-scheme builders.

import { describe, expect, it, rs } from "@rstest/core";
import { pasted, romeCloudOAuth } from "./schemes.js";

describe("pasted", () => {
  it("answers fix from renew: only the guardian gives a new credential", async () => {
    await expect(pasted().renew({ material: {}, expiresAt: "never" })).resolves.toBe("needs-fix");
  });

  it("carries the kind's setup", () => {
    const setup = async function* () {} as unknown as NonNullable<
      ReturnType<typeof pasted>["setup"]
    >;
    expect(pasted(setup).setup).toBe(setup);
  });
});

describe("romeCloudOAuth", () => {
  it("answers fix from renew when no refresh is wired", async () => {
    const scheme = romeCloudOAuth({ provider: "github" });
    await expect(
      scheme.renew({
        material: { accessToken: "gho_x", refreshToken: "ghr_y" },
        expiresAt: "never",
      }),
    ).resolves.toBe("needs-fix");
  });

  it("renews through the wired refresh with the credential's refresh token", async () => {
    const next = { material: { accessToken: "shpat_new" }, expiresAt: new Date(0) };
    const refresh = rs.fn(async () => next);
    const scheme = romeCloudOAuth({ provider: "shopify", refresh });

    await expect(
      scheme.renew({
        material: { accessToken: "shpat_old", refreshToken: "shprt_old" },
        expiresAt: new Date(0),
      }),
    ).resolves.toBe(next);
    expect(refresh).toHaveBeenCalledWith("shprt_old");
  });

  it("answers fix when the credential carries no refresh token", async () => {
    const refresh = rs.fn(async () => ({ material: {}, expiresAt: "never" as const }));
    const scheme = romeCloudOAuth({ provider: "shopify", refresh });

    await expect(
      scheme.renew({ material: { accessToken: "shpat_old" }, expiresAt: new Date(0) }),
    ).resolves.toBe("needs-fix");
    expect(refresh).not.toHaveBeenCalled();
  });
});

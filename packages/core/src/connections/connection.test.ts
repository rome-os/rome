import { describe, expect, it } from "@rstest/core";
import { brokenGrant, givenGrant, renewedGrant } from "./connection.js";

const now = new Date("2026-10-26T00:00:00Z");
const credential = { material: { token: "t" }, expiresAt: "never" as const };
const account = { id: "100", name: "@rome_bot" };
const reaches = { platform: "telegram", accountId: "100" };
const grantEpoch = "grant-1";

describe("connection rules", () => {
  it("breaks a grant in place, keeping its credential and account", () => {
    const held = givenGrant(now, credential, grantEpoch, { id: 100 }, account, reaches);
    const broken = brokenGrant(held, "rejected", now);

    expect(broken).toMatchObject({
      state: "degraded",
      degraded: { at: now, reason: "rejected" },
      credential: held.credential,
      account,
      reaches,
    });
  });

  it("clears a break when the grant is renewed", () => {
    const broken = brokenGrant(givenGrant(now, credential, grantEpoch), "rejected", now);
    const renewed = renewedGrant(broken, { material: { token: "u" }, expiresAt: "never" }, now);

    expect(renewed.state).toBe("authorized");
    expect(renewed.degraded).toBeUndefined();
    expect(renewed.lastRenewedAt).toBe(now);
  });

  it("keeps the scopes through a renewal that names none, and takes those it names", () => {
    const held = givenGrant(now, { ...credential, scopes: ["read", "send"] }, grantEpoch);
    const next = { material: { token: "u" }, expiresAt: "never" as const };

    expect(renewedGrant(held, next, now).credential?.scopes).toEqual(["read", "send"]);
    expect(renewedGrant(held, { ...next, scopes: ["read"] }, now).credential?.scopes).toEqual([
      "read",
    ]);
  });
});

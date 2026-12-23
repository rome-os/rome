import { afterEach, expect, it, rs } from "@rstest/core";
import { Effect } from "effect";
import type { SetupContext, SetupInteraction } from "../setup/types.js";
import { outlook } from "./service.js";

const fetch = rs.fn();
afterEach(() => {
  rs.unstubAllGlobals();
  fetch.mockReset();
});

/** What Rome keeps of an account that signed in with `profile`. */
async function connected(profile: Record<string, unknown>) {
  rs.stubGlobal("fetch", fetch);
  const service = outlook({
    connect: () =>
      Effect.succeed({
        credential: { material: { accessToken: "token" }, expiresAt: "never" },
        profile,
      }),
    renew: () => Effect.die("not renewed here"),
  });
  const connect = service.connect({} as SetupInteraction, {} as SetupContext);
  return (await Effect.runPromise(Effect.scoped(connect))).profile;
}

it("keeps the mailbox's own address for an account whose sign-in gave no email", async () => {
  fetch.mockResolvedValue(Response.json({ mail: null, userPrincipalName: "Yu@Example.com" }));
  const signedIn = { subject: "s", displayName: "Yu" };
  expect(await connected(signedIn)).toEqual({ ...signedIn, email: "yu@example.com" });
});

it("asks nothing when the sign-in gave an email", async () => {
  const signedIn = { subject: "s", email: "yu@example.com" };
  expect(await connected(signedIn)).toEqual(signedIn);
  expect(fetch).not.toHaveBeenCalled();
});

it("does not connect an account whose address Microsoft does not say", async () => {
  fetch.mockResolvedValueOnce(Response.json({}, { status: 403 }));
  await expect(connected({ displayName: "Yu" })).rejects.toThrow("did not say which address");
  fetch.mockRejectedValueOnce(new TypeError("offline"));
  await expect(connected({ displayName: "Yu" })).rejects.toThrow("did not say which address");
});

import { afterEach, expect, it, rs } from "@rstest/core";
import { Effect } from "effect";
import type { SetupContext, SetupInteraction } from "../setup/types.js";
import { outlook } from "./service.js";

afterEach(() => {
  rs.unstubAllGlobals();
});

const connected = (profile: Record<string, unknown>) =>
  Effect.runPromise(
    Effect.scoped(
      outlook({
        connect: () =>
          Effect.succeed({
            credential: { material: { accessToken: "token" }, expiresAt: "never" },
            profile,
          }),
        renew: Effect.succeed,
      }).connect({} as SetupInteraction, {} as SetupContext),
    ),
  );

it("connects an account under the address Graph sends from, also when the sign-in names none", async () => {
  const fetch = rs.fn(async () =>
    Response.json({ mail: null, userPrincipalName: "Guardian@Example.com" }),
  );
  rs.stubGlobal("fetch", fetch);
  for (const signedIn of [{ subject: "s" }, { subject: "s", email: "login@example.com" }])
    expect((await connected(signedIn)).profile).toEqual({
      subject: "s",
      email: "guardian@example.com",
    });
});

it("connects under the sign-in's address when Graph does not say", async () => {
  const profile = { subject: "s", email: "login@example.com" };
  rs.stubGlobal("fetch", async () => Response.json({}, { status: 403 }));
  expect((await connected(profile)).profile).toEqual(profile);
  rs.stubGlobal("fetch", async () => Promise.reject(new TypeError("offline")));
  expect((await connected(profile)).profile).toEqual(profile);
});

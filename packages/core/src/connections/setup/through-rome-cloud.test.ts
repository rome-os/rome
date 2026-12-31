import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { Effect } from "effect";
import { SetupSession } from "./session.js";
import { throughRomeCloud } from "./through-rome-cloud.js";

describe("a setup of a kind Rome Cloud connects", () => {
  afterEach(() => {
    rs.unstubAllEnvs();
  });

  it("fails with the reason on a Rome not linked to Rome Cloud, and runs on a linked one", async () => {
    const outcome = async () => {
      const session = new SetupSession({
        fn: throughRomeCloud(() =>
          Effect.succeed({
            access: {
              credential: { material: {}, expiresAt: "never" },
              account: { id: "1", name: "Yu" },
            },
          }),
        ),
        commit: async () => {},
      });
      await session.started();
      return session.state;
    };
    rs.stubEnv("PANTHEON_BASE_ORIGIN", "");
    rs.stubEnv("PANTHEON_DOMAIN", "");
    expect(await outcome()).toEqual({
      status: "failed",
      reason: "This Rome is not connected to Rome Cloud, which connects this service.",
    });
    rs.stubEnv("PANTHEON_BASE_ORIGIN", "https://rome-cloud.example");
    expect((await outcome()).status).toBe("done");
  });
});

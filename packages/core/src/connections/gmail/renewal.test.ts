import { afterEach, expect, it, rs } from "@rstest/core";
import { NO_EVENTS } from "../../test/no-events.js";
import { createTestDb } from "../../test/db.js";
import { makeOAuthProviderDescriptor } from "../oauth/descriptor.js";
import { DrizzleConnectionsRepository } from "../repository-db.js";
import { ConnectionRegistry } from "../registry.js";
import { heldConnections } from "../held-connections.js";
import { ConnectionActions } from "../connection-actions.js";
import { RomeConnections } from "../connection-layer/connections.js";
import { NO_POSTED_EVENTS } from "../../test/no-posted-events.js";

rs.mock("../oauth/provider-token-files.js", () => ({
  syncOtherGithubTokenFiles: rs.fn(async () => {}),
  githubTokenUsage: rs.fn(() => []),
  syncProviderTokenFile: rs.fn(),
  clearProviderTokenFile: rs.fn(),
}));
rs.mock("../oauth/github-shell-integration.js", () => ({
  syncGithubShellIntegrationForProvider: rs.fn(),
  clearGithubShellIntegrationForProvider: rs.fn(),
}));
afterEach(() => {
  rs.unstubAllGlobals();
});

it("recovers a Gmail read rejected during a Cloud renewal outage without reconnecting", async () => {
  const testDb = createTestDb();
  try {
    const registry = new ConnectionRegistry({
      repository: new DrizzleConnectionsRepository(testDb.db),
      // Retries of a renewal Rome Cloud cannot answer wait 1, 2 and 4 ms.
      backoff: { baseMs: 1, maxMs: 1 },
    });
    let offline = true;
    const refresh = rs.fn(async () => {
      if (offline) throw new Error("Test Cloud outage");
      return {
        material: { accessToken: "test-renewed", refreshToken: "test-stable" },
        expiresAt: new Date(Date.now() + 3600_000),
      };
    });
    registry.register(
      makeOAuthProviderDescriptor(
        "google",
        {
          beginRedirect: async () => "https://example.test",
          redeem: async () => {
            throw new Error("No real consent in tests");
          },
          refresh,
        },
        NO_POSTED_EVENTS,
      ),
    );
    const connection = await registry.connect("google");
    await registry.giveGrant(
      "google",
      connection.id,
      "user",
      {
        material: { accessToken: "test-expired", refreshToken: "test-stable" },
        expiresAt: new Date(0),
      },
      {
        subject: "test-user",
        email: "guardian@example.com",
        scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
      },
    );
    await registry.renewExpiring(60_000);
    const fetch = rs
      .fn()
      .mockResolvedValueOnce(Response.json({}, { status: 401 }))
      .mockResolvedValue(Response.json({ emailAddress: "guardian@example.com" }));
    rs.stubGlobal("fetch", fetch);
    const connections = new RomeConnections({
      events: NO_EVENTS,
      held: heldConnections(registry),
      claimApproval: async () => false,
      offersCard: () => true,
    });
    const read = new ConnectionActions(connections).get("gmail:read")!;
    expect(await read.execute({ path: "/gmail/v1/users/me/profile" }, {} as never)).toMatchObject({
      status: "error",
    });
    // The boot pass and the rejection each renew once and retry three times.
    await rs.waitFor(() => expect(refresh).toHaveBeenCalledTimes(8));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(connection.state()).toBe("working");
    offline = false;
    await registry.renewExpiring(60_000);
    expect(await read.execute({ path: "/gmail/v1/users/me/profile" }, {} as never)).toMatchObject({
      status: "ok",
    });
    expect(fetch.mock.calls[1][1].headers.get("Authorization")).toBe("Bearer test-renewed");
  } finally {
    testDb.close();
  }
});

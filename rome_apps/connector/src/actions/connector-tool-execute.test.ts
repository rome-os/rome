import type { ActionConfig, AppActionRuntimeDeps } from "@rome-os/app-runtime";
import { describe, expect, it, rs } from "@rstest/core";
import { ComposioProjectUnconfirmedError } from "../api/composio-client.js";
import * as sharedModule from "../shared.js" with { rstest: "importActual" };

// Composio is the external system here; fake the connector client so the
// tool-result mapping can be exercised as a black box (given a provider
// response, assert the action result), without a live Composio account.
const loadConnectorClient = rs.fn();
// Keep the real shared helpers (ROME_USER_ID, isRomeManagedToolkit,
// romeManagedConnectHint, …) and fake only the Composio client — so the action's
// real Rome-managed routing is exercised and adding a shared export can't silently
// leave it undefined here.
rs.mock("../shared.js", () => ({
  ...sharedModule,
  loadConnectorClient: () => loadConnectorClient(),
}));

const { createAction } = await import("./connector-tool-execute/index.js");

const config: ActionConfig = {
  name: "connector_tool_execute",
  type: "custom",
  description: "connector_tool_execute",
  complexity: "simple",
  speed: "moderate",
  reliability: "medium",
  sideEffects: "write",
};
const runAction = rs.fn();
const deps = { appContext: { db: {}, runAction } } as unknown as AppActionRuntimeDeps;

// A connected, unambiguous managed account — the happy resolution so each test
// reaches the executeTool mapping under test.
function clientWithExecute(executeTool: () => Promise<unknown>) {
  return {
    findActiveConnectedAccount: async () => ({ kind: "ok", id: "acc_1" }),
    executeTool: () => executeTool(),
  };
}

const run = (input: Record<string, unknown>) => createAction(config, deps).execute(input);

describe("connector_tool_execute result mapping", () => {
  it("fails closed when the provider rejects the operation (ok:false -> action error)", async () => {
    loadConnectorClient.mockResolvedValueOnce(
      clientWithExecute(async () => ({
        ok: false,
        data: {},
        error: "Recipient address is invalid",
      })),
    );
    const result = await run({
      toolkit: "linear",
      slug: "LINEAR_CREATE_LINEAR_ISSUE",
      args: { to: "bad" },
    });
    // The whole point of the fix: a refused upstream call must NOT read as ok.
    expect(result.status).toBe("error");
    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/Recipient address is invalid/);
  });

  it("returns the tool's raw payload as data on success (no nested envelope)", async () => {
    loadConnectorClient.mockResolvedValueOnce(
      clientWithExecute(async () => ({
        ok: true,
        data: { id: "msg_1", threadId: "t_1" },
        error: null,
      })),
    );
    const result = await run({
      toolkit: "linear",
      slug: "LINEAR_CREATE_LINEAR_ISSUE",
      args: { to: "a@b.com" },
    });
    expect(result).toMatchObject({ status: "ok", data: { id: "msg_1", threadId: "t_1" } });
  });

  it("fails closed when the toolkit is not connected", async () => {
    loadConnectorClient.mockResolvedValueOnce({
      findActiveConnectedAccount: async () => ({ kind: "none" }),
      executeTool: async () => {
        throw new Error("executeTool must not be reached when no account is connected");
      },
    });
    const result = await run({ toolkit: "linear", slug: "LINEAR_CREATE_LINEAR_ISSUE", args: {} });
    expect(result).toMatchObject({
      status: "error",
      error: expect.stringMatching(/connector_connect/),
    });
  });

  it("routes GitHub tool execution to its native API and connect card", async () => {
    loadConnectorClient.mockResolvedValueOnce({
      findActiveConnectedAccount: async () => ({ kind: "none" }),
      executeTool: async () => {
        throw new Error("executeTool must not be reached when no account is connected");
      },
    });
    const result = await run({
      toolkit: "github",
      slug: "GITHUB_GET_THE_AUTHENTICATED_USER",
      args: {},
    });
    expect(result.status).toBe("error");
    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/settings/i);
    expect(result.error).toContain('connect_service tool with {"kind":"github"}');
    expect(result.error).not.toMatch(/can.t be connected from here/);
  });

  it("routes Shopify tool execution to its native API and connect card", async () => {
    loadConnectorClient.mockClear();
    const result = await run({ toolkit: "shopify", slug: "SHOPIFY_GET_PRODUCTS", args: {} });
    expect(result.status).toBe("error");
    if (result.status !== "error") throw new Error(`got ${result.status}`);
    expect(result.error).toContain("connector_proxy");
    expect(result.error).toContain('connect_service tool with {"kind":"shopify"}');
    expect(result.error).not.toMatch(/can.t be connected from here/);
    expect(loadConnectorClient).not.toHaveBeenCalled();
  });

  it("redirects a Rome-managed toolkit without a shell (Slack) to connector_proxy, before Composio", async () => {
    // No per-test mock reset in this file, so clear the shared spy's accumulated
    // call count before asserting Composio is never reached for Slack.
    loadConnectorClient.mockClear();
    loadConnectorClient.mockImplementation(() => {
      throw new Error("Composio must not be reached for a Rome-managed toolkit");
    });
    const result = await run({
      toolkit: "slack",
      slug: "SLACK_SENDS_A_MESSAGE_TO_A_SLACK_CHANNEL",
      args: {},
    });
    expect(result.status).toBe("error");
    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/connector_proxy/);
    expect(loadConnectorClient).not.toHaveBeenCalled();
  });
});

describe("connector_tool_execute while the Composio project is unconfirmed", () => {
  it("refuses, so no tool runs in another project's account", async () => {
    // No client is built, so no account is looked up and no tool runs.
    loadConnectorClient.mockReset();
    loadConnectorClient.mockRejectedValue(new ComposioProjectUnconfirmedError());
    await expect(
      run({ toolkit: "linear", slug: "LINEAR_CREATE_LINEAR_ISSUE", args: {} }),
    ).rejects.toThrow("Couldn't confirm this Rome's Composio project; try again.");
  });
});

describe("connector_tool_execute with Rome's own Notion connection", () => {
  const trash = { toolkit: "notion", slug: "NOTION_ARCHIVE_NOTION_PAGE", args: { page_id: "p" } };

  it("refuses Composio's Notion tools while Rome's Notion is connected or broken", async () => {
    for (const answer of [
      { status: "ok", data: { status: 200, data: {}, connectionId: "notion-1" } },
      { status: "error", error: "notion_connection_broken: The Notion connection is unavailable." },
      { status: "error", error: "notion_connection_ambiguous: More than one Notion workspace." },
      { status: "error", error: "Notion read failed. Check the Notion connection and retry." },
    ]) {
      runAction.mockResolvedValueOnce(answer);
      loadConnectorClient.mockClear();
      const result = await run(trash);
      expect(result).toMatchObject({
        status: "error",
        error: expect.stringContaining("core:notion_write"),
      });
      if (answer.status === "error" && result.status === "error") {
        expect(result.error).toContain(answer.error);
      }
      // Refused before Composio is reached.
      expect(loadConnectorClient).not.toHaveBeenCalled();
    }
    expect(runAction).toHaveBeenCalledWith("core:notion_call", {
      path: "/v1/users/me",
      method: "GET",
    });
  });

  it("holds a Notion tool named under another toolkit to the same rule", async () => {
    runAction.mockResolvedValueOnce({ status: "ok", data: { status: 200, data: {} } });
    loadConnectorClient.mockClear();
    const result = await run({ ...trash, toolkit: "linear" });
    expect(result).toMatchObject({
      status: "error",
      error: expect.stringContaining("core:notion_write"),
    });
    expect(loadConnectorClient).not.toHaveBeenCalled();
  });

  it("runs Composio's Notion tools only when Rome has no Notion connection", async () => {
    runAction.mockResolvedValueOnce({
      status: "error",
      error: "notion_not_connected: No Rome-managed Notion connection.",
    });
    loadConnectorClient.mockResolvedValueOnce(
      clientWithExecute(async () => ({ ok: true, data: { id: "p" }, error: null })),
    );
    expect(await run(trash)).toMatchObject({ status: "ok" });
  });

  it("leaves other toolkits alone", async () => {
    runAction.mockClear();
    loadConnectorClient.mockResolvedValueOnce(
      clientWithExecute(async () => ({ ok: true, data: {}, error: null })),
    );
    await run({ toolkit: "linear", slug: "LINEAR_LIST_ISSUES", args: {} });
    expect(runAction).not.toHaveBeenCalled();
  });
});

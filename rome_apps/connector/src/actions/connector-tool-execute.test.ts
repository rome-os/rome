import type { ActionConfig, AppActionRuntimeDeps } from "@rome-os/app-runtime";
import { beforeEach, describe, expect, it, rs } from "@rstest/core";
import { fakeCoreComposio } from "../testing/core-composio.js";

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

// Core's `core:composio` is the only way out, faked with `execute` answering.
let composioCalls: Record<string, unknown>[];
function answerWith(execute: (args: Record<string, unknown>) => unknown) {
  runAction.mockImplementation(
    fakeCoreComposio({
      execute: (args) => {
        composioCalls.push(args);
        return execute(args);
      },
    }),
  );
}

beforeEach(() => {
  runAction.mockReset();
  composioCalls = [];
  answerWith(() => ({ successful: true, data: {}, error: null }));
});

const run = (input: Record<string, unknown>) => createAction(config, deps).execute(input);

describe("connector_tool_execute result mapping", () => {
  it("fails closed when the provider rejects the operation (ok:false -> action error)", async () => {
    answerWith(() => ({ successful: false, data: {}, error: "Recipient address is invalid" }));
    const result = await run({
      toolkit: "linear",
      slug: "LINEAR_CREATE_LINEAR_ISSUE",
      args: { to: "bad" },
    });
    // A refused upstream call must NOT read as ok.
    expect(result.status).toBe("error");
    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/Recipient address is invalid/);
  });

  it("returns the tool's raw payload as data on success (no nested envelope)", async () => {
    answerWith(() => ({ successful: true, data: { id: "msg_1", threadId: "t_1" }, error: null }));
    const result = await run({
      toolkit: "linear",
      slug: "LINEAR_CREATE_LINEAR_ISSUE",
      args: { to: "a@b.com" },
    });
    expect(result).toMatchObject({ status: "ok", data: { id: "msg_1", threadId: "t_1" } });
    expect(composioCalls).toEqual([
      {
        op: "execute",
        toolkit: "linear",
        slug: "LINEAR_CREATE_LINEAR_ISSUE",
        arguments: { to: "a@b.com" },
      },
    ]);
  });

  it("fails closed when the toolkit is not connected", async () => {
    answerWith(() => {
      throw new Error("composio_not_connected: linear has no active account.");
    });
    const result = await run({ toolkit: "linear", slug: "LINEAR_CREATE_LINEAR_ISSUE", args: {} });
    expect(result).toMatchObject({
      status: "error",
      error: expect.stringMatching(/connector_connect/),
    });
  });

  it("routes GitHub tool execution to its native API and connect card", async () => {
    const result = await run({
      toolkit: "github",
      slug: "GITHUB_GET_THE_AUTHENTICATED_USER",
      args: {},
    });
    expect(result.status).toBe("error");
    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/settings/i);
    expect(result.error).toContain('connect_service tool with {"kind":"github"}');
    expect(composioCalls).toEqual([]);
  });

  it("routes Shopify tool execution to its native API and connect card", async () => {
    const result = await run({ toolkit: "shopify", slug: "SHOPIFY_GET_PRODUCTS", args: {} });
    expect(result.status).toBe("error");
    if (result.status !== "error") throw new Error(`got ${result.status}`);
    expect(result.error).toContain("connector_proxy");
    expect(result.error).toContain('connect_service tool with {"kind":"shopify"}');
    expect(composioCalls).toEqual([]);
  });

  it("sends Notion to Rome's own connection, connected or not, before Composio", async () => {
    const result = await run({ toolkit: "notion", slug: "NOTION_ARCHIVE_NOTION_PAGE", args: {} });
    if (result.status !== "error") throw new Error(`got ${result.status}`);
    expect(result.error).toContain("connector_proxy");
    expect(result.error).toContain("core:notion_write");
    expect(result.error).toContain('connect_service tool with {"kind":"notion"}');
    expect(composioCalls).toEqual([]);
  });

  it("refuses a Notion tool named under another toolkit", async () => {
    const result = await run({ toolkit: "linear", slug: "NOTION_ARCHIVE_NOTION_PAGE", args: {} });
    expect(result).toMatchObject({
      status: "error",
      error: expect.stringContaining("core:notion_write"),
    });
    expect(composioCalls).toEqual([]);
  });

  it("redirects a Rome-managed toolkit without a shell (Slack) to connector_proxy, before Composio", async () => {
    const result = await run({
      toolkit: "slack",
      slug: "SLACK_SENDS_A_MESSAGE_TO_A_SLACK_CHANNEL",
      args: {},
    });
    expect(result.status).toBe("error");
    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/connector_proxy/);
    expect(composioCalls).toEqual([]);
  });

  it("says Composio is unavailable when Rome cannot reach it", async () => {
    answerWith(() => {
      throw new Error("composio_unavailable: This Rome is not linked to Rome Cloud.");
    });
    const result = await run({ toolkit: "linear", slug: "LINEAR_LIST_ISSUES", args: {} });
    expect(result).toMatchObject({
      status: "error",
      error: expect.stringContaining("Composio is unavailable"),
    });
  });
});

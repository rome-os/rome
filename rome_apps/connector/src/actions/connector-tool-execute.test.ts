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

// Core is the only way out: `core:notion_call` for Rome's own Notion, and
// `core:composio` for Composio, faked with `execute` answering `ran`.
let notionAnswer: unknown;
let composioCalls: Record<string, unknown>[];
function answerWith(execute: (args: Record<string, unknown>) => unknown) {
  const composio = fakeCoreComposio({
    execute: (args) => {
      composioCalls.push(args);
      return execute(args);
    },
  });
  runAction.mockImplementation(async (name: string, args: Record<string, unknown>) =>
    name === "core:notion_call" ? notionAnswer : composio(name, args),
  );
}

beforeEach(() => {
  runAction.mockReset();
  composioCalls = [];
  notionAnswer = {
    status: "error",
    error: "notion_not_connected: No Rome-managed Notion connection.",
  };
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

describe("connector_tool_execute with Rome's own Notion connection", () => {
  const trash = { toolkit: "notion", slug: "NOTION_ARCHIVE_NOTION_PAGE", args: { page_id: "p" } };

  it("refuses Composio's Notion tools while Rome's Notion is connected or broken", async () => {
    for (const answer of [
      { status: "ok", data: { status: 200, data: {}, connectionId: "notion-1" } },
      { status: "error", error: "notion_connection_broken: The Notion connection is unavailable." },
      { status: "error", error: "notion_connection_ambiguous: More than one Notion workspace." },
      { status: "error", error: "Notion read failed. Check the Notion connection and retry." },
    ]) {
      notionAnswer = answer;
      const result = await run(trash);
      expect(result).toMatchObject({
        status: "error",
        error: expect.stringContaining("core:notion_write"),
      });
      if (answer.status === "error" && result.status === "error") {
        expect(result.error).toContain(answer.error);
      }
    }
    // Refused before Composio is reached.
    expect(composioCalls).toEqual([]);
    expect(runAction).toHaveBeenCalledWith("core:notion_call", {
      path: "/v1/users/me",
      method: "GET",
    });
  });

  it("holds a Notion tool named under another toolkit to the same rule", async () => {
    notionAnswer = { status: "ok", data: { status: 200, data: {} } };
    const result = await run({ ...trash, toolkit: "linear" });
    expect(result).toMatchObject({
      status: "error",
      error: expect.stringContaining("core:notion_write"),
    });
    expect(composioCalls).toEqual([]);
  });

  it("runs Composio's Notion tools only when Rome has no Notion connection", async () => {
    answerWith(() => ({ successful: true, data: { id: "p" }, error: null }));
    expect(await run(trash)).toMatchObject({ status: "ok" });
  });

  it("leaves other toolkits alone", async () => {
    await run({ toolkit: "linear", slug: "LINEAR_LIST_ISSUES", args: {} });
    expect(runAction).not.toHaveBeenCalledWith("core:notion_call", expect.anything());
  });
});

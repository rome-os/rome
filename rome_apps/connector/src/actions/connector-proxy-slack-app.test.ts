import type { ActionConfig, ActionResult, AppActionRuntimeDeps } from "@rome-os/app-runtime";
import { describe, expect, it, rs } from "@rstest/core";

// connector_proxy answers Slack through the tools of Rome's own Slack app
// account, never with a token.
const { createAction } = await import("./connector-proxy/index.js");

const config: ActionConfig = {
  name: "connector_proxy",
  type: "custom",
  description: "connector_proxy",
  complexity: "simple",
  speed: "moderate",
  reliability: "medium",
  sideEffects: "write",
};

function proxy(answer: ActionResult) {
  const runAction = rs.fn(async (_name: string, _args: unknown) => answer);
  const deps = { appContext: { db: {}, runAction } } as unknown as AppActionRuntimeDeps;
  return {
    runAction,
    run: (input: Record<string, unknown>) =>
      createAction(config, deps).execute({ toolkit: "slack", ...input }),
  };
}

describe("connector_proxy for Slack", () => {
  it("calls the account's tool and answers as Slack's Web API does", async () => {
    const { run, runAction } = proxy({
      status: "ok",
      data: { channel: "D1", ts: "1700000000.000200" },
    });

    const result = await run({
      path: "/api/chat.postMessage",
      method: "POST",
      body: { channel: "D1", text: "hi" },
    });

    expect(runAction).toHaveBeenCalledWith("system:call_account_tool", {
      service: "slack_app",
      tool: "send_message",
      args: { channel: "D1", text: "hi" },
    });
    expect(result).toEqual({
      status: "ok",
      data: {
        status: 200,
        data: { ok: true, channel: "D1", ts: "1700000000.000200" },
        headers: {},
      },
    });
  });

  it("reads parameters from the path's query string, letting query win a clash", async () => {
    const { run, runAction } = proxy({ status: "ok", data: { messages: [], has_more: false } });

    await run({
      path: "/api/conversations.history?channel=D_PATH&limit=5",
      method: "GET",
      query: { channel: "D1" },
    });

    expect(runAction).toHaveBeenCalledWith(
      "system:call_account_tool",
      expect.objectContaining({ args: { channel: "D1", limit: 5 } }),
    );
  });

  it("answers a failed call in the tool's own words", async () => {
    const failed = { status: "error", error: "slack_app_not_connected" } as const;
    const { run } = proxy(failed);
    expect(await run({ path: "/api/conversations.list", method: "GET" })).toEqual(failed);
  });

  it("refuses an off-provider host and a method it does not offer, calling nothing", async () => {
    const { run, runAction } = proxy({ status: "ok", data: {} });

    expect(
      await run({ path: "/api/chat.postMessage", host: "evil.example.com", method: "POST" }),
    ).toMatchObject({ status: "error", error: expect.stringMatching(/Refusing to proxy/) });
    expect(await run({ path: "/api/auth.test", method: "POST" })).toMatchObject({
      status: "error",
      error: expect.stringContaining("isn't offered"),
    });
    expect(runAction).not.toHaveBeenCalled();
  });
});

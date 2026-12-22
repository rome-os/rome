import type { ActionConfig, AppActionRuntimeDeps } from "@rome-os/app-runtime";
import { describe, expect, it, rs } from "@rstest/core";

import { SLACK_APP_CONNECT_HINT } from "../api/slack-app-proxy.js";
import { createAction as createConnectorConnect } from "./connector-connect/index.js";
import { createAction as createConnectorEventSchema } from "./connector-event-schema/index.js";
import { createAction as createConnectorEventSearch } from "./connector-event-search/index.js";
import { createAction as createConnectorEventSubscribe } from "./connector-event-subscribe/index.js";
import { createAction as createConnectorProxy } from "./connector-proxy/index.js";
import { createAction as createConnectorSearch } from "./connector-search/index.js";
import { createAction as createConnectorToolExecute } from "./connector-tool-execute/index.js";
import { createAction as createConnectorToolSchema } from "./connector-tool-schema/index.js";

// Core answers every Composio op as unavailable, as it does when this Rome is
// not linked to Rome Cloud.
const runAction = rs.fn(async () => ({
  status: "error",
  error: "composio_unavailable: This Rome is not linked to Rome Cloud.",
}));
const deps = { appContext: { db: {}, runAction } } as unknown as AppActionRuntimeDeps;

const config = (name: string): ActionConfig => ({
  name,
  type: "custom",
  description: name,
  complexity: "simple",
  speed: "fast",
  reliability: "medium",
  sideEffects: "read-only",
});

describe("connector actions when Rome cannot reach Composio", () => {
  it("connector_search says Composio is unavailable", async () => {
    const action = createConnectorSearch(config("connector_search"), deps);
    const result = await action.execute({ query: "create a github issue" });
    expect(result).toMatchObject({
      status: "error",
      error: expect.stringMatching(/Composio is unavailable/),
    });
  });

  it("connector_connect says Composio is unavailable instead of rendering a card", async () => {
    // A Composio-brokered toolkit (Linear), since a Rome-managed one (github,
    // slack) short-circuits before Composio is asked.
    const action = createConnectorConnect(config("connector_connect"), deps);
    const result = await action.execute({ toolkit: "linear" });
    expect(result).toMatchObject({
      status: "error",
      error: expect.stringMatching(/Composio is unavailable/),
    });
  });

  it.each([
    "github",
    "shopify",
    "notion",
  ])("connector_connect sends the agent to core's connect_service for %s, never a Composio connect", async (toolkit) => {
    // Rome connects these itself; a Composio connect here would create a
    // second, unmanaged connection.
    const action = createConnectorConnect(config("connector_connect"), deps);
    const result = await action.execute({ toolkit });
    expect(result).toMatchObject({ status: "error" });
    if (result.status !== "error") throw new Error(`got ${result.status}`);
    expect(result.error).toContain(`connect_service tool with {"kind":"${toolkit}"}`);
    expect(result.error).toContain("Settings → Connections");
    expect(result.error).not.toMatch(/Composio is unavailable/);
  });

  it("connector_connect sends the agent to Rome's Slack app for slack, never a Composio connect", async () => {
    const action = createConnectorConnect(config("connector_connect"), deps);
    const result = await action.execute({ toolkit: "slack" });
    expect(result).toMatchObject({ status: "error", error: SLACK_APP_CONNECT_HINT });
  });

  it("connector_connect refuses an unsupported toolkit and never renders a connect card", async () => {
    // connector_search exposes Composio's full catalog, so the agent can hand a
    // slug Rome can't broker (no managed auth config, e.g. twitter). The action
    // must reject it with a plain error — never a pending_interaction connect
    // card, before Composio is asked.
    const action = createConnectorConnect(config("connector_connect"), deps);
    const result = await action.execute({ toolkit: "twitter" });
    expect(result.status).toBe("error");
    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toContain("twitter");
    expect(result.error).not.toMatch(/Composio is unavailable/);
  });

  it("connector_search rejects an empty query before any network call", async () => {
    const action = createConnectorSearch(config("connector_search"), deps);
    const result = await action.execute({});
    expect(result.status).toBe("error");
  });

  it("connector_search rejects a search scoped to an unsupported toolkit before any network call", async () => {
    // Scoping to a toolkit Rome can't OAuth into could only return tools the
    // owner can never authorize — reject with the same guidance connector_connect
    // gives, before Composio is asked.
    const action = createConnectorSearch(config("connector_search"), deps);
    const result = await action.execute({ query: "post a tweet", toolkit: "twitter" });
    expect(result.status).toBe("error");
    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toContain("twitter");
    expect(result.error).not.toMatch(/Composio is unavailable/);
  });

  it("connector_connect rejects a missing toolkit before any network call", async () => {
    const action = createConnectorConnect(config("connector_connect"), deps);
    const result = await action.execute({});
    expect(result.status).toBe("error");
  });

  it("connector_tool_schema says Composio is unavailable", async () => {
    const action = createConnectorToolSchema(config("connector_tool_schema"), deps);
    const result = await action.execute({ toolkit: "linear", slug: "LINEAR_CREATE_LINEAR_ISSUE" });
    expect(result).toMatchObject({
      status: "error",
      error: expect.stringMatching(/Composio is unavailable/),
    });
  });

  it("connector_tool_schema rejects a missing slug before any network call", async () => {
    const action = createConnectorToolSchema(config("connector_tool_schema"), deps);
    const result = await action.execute({ toolkit: "linear" });
    expect(result.status).toBe("error");
  });

  it("connector_tool_execute says Composio is unavailable", async () => {
    const action = createConnectorToolExecute(config("connector_tool_execute"), deps);
    const result = await action.execute({
      toolkit: "linear",
      slug: "LINEAR_CREATE_LINEAR_ISSUE",
      args: {},
    });
    expect(result).toMatchObject({
      status: "error",
      error: expect.stringMatching(/Composio is unavailable/),
    });
  });

  it("connector_tool_execute rejects missing args before any network call", async () => {
    const action = createConnectorToolExecute(config("connector_tool_execute"), deps);
    const result = await action.execute({ toolkit: "linear", slug: "LINEAR_CREATE_LINEAR_ISSUE" });
    expect(result.status).toBe("error");
  });

  it("connector_proxy says Composio is unavailable", async () => {
    const action = createConnectorProxy(config("connector_proxy"), deps);
    const result = await action.execute({
      toolkit: "linear",
      path: "/graphql",
      method: "POST",
    });
    expect(result).toMatchObject({
      status: "error",
      error: expect.stringMatching(/Composio is unavailable/),
    });
  });

  it("connector_proxy rejects a missing path before any network call", async () => {
    const action = createConnectorProxy(config("connector_proxy"), deps);
    const result = await action.execute({ toolkit: "linear", method: "POST" });
    expect(result.status).toBe("error");
  });

  it("connector_event_search says Composio is unavailable", async () => {
    const action = createConnectorEventSearch(config("connector_event_search"), deps);
    const result = await action.execute({ toolkit: "linear" });
    expect(result).toMatchObject({
      status: "error",
      error: expect.stringMatching(/Composio is unavailable/),
    });
  });

  it("connector_event_search rejects an invalid regex before any network call", async () => {
    // The regex is validated before Composio is asked, so a malformed
    // pattern fails closed deterministically.
    const action = createConnectorEventSearch(config("connector_event_search"), deps);
    const result = await action.execute({ toolkit: "linear", regex: "[" });
    expect(result).toMatchObject({
      status: "error",
      error: expect.stringMatching(/invalid regex/i),
    });
  });

  it("connector_event_search rejects a missing toolkit before any network call", async () => {
    const action = createConnectorEventSearch(config("connector_event_search"), deps);
    const result = await action.execute({});
    expect(result.status).toBe("error");
  });

  it("connector_event_schema says Composio is unavailable", async () => {
    const action = createConnectorEventSchema(config("connector_event_schema"), deps);
    const result = await action.execute({
      toolkit: "linear",
      slug: "LINEAR_ISSUE_CREATED_TRIGGER",
    });
    expect(result).toMatchObject({
      status: "error",
      error: expect.stringMatching(/Composio is unavailable/),
    });
  });

  it("connector_event_schema rejects a missing slug before any network call", async () => {
    const action = createConnectorEventSchema(config("connector_event_schema"), deps);
    const result = await action.execute({ toolkit: "linear" });
    expect(result.status).toBe("error");
  });

  it("connector_event_subscribe says Composio is unavailable", async () => {
    const action = createConnectorEventSubscribe(config("connector_event_subscribe"), deps);
    const result = await action.execute({
      toolkit: "linear",
      slug: "LINEAR_ISSUE_CREATED_TRIGGER",
      config: {},
    });
    expect(result).toMatchObject({
      status: "error",
      error: expect.stringMatching(/Composio is unavailable/),
    });
  });

  it("connector_event_subscribe rejects a missing config before any network call", async () => {
    // config is required (pass {} when none is needed) so the agent must have
    // consulted connector_event_schema rather than silently subscribing blind.
    const action = createConnectorEventSubscribe(config("connector_event_subscribe"), deps);
    const result = await action.execute({
      toolkit: "linear",
      slug: "LINEAR_ISSUE_CREATED_TRIGGER",
    });
    expect(result.status).toBe("error");
  });
});

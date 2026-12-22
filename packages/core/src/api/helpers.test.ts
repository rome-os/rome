import { describe, expect, it } from "@rstest/core";
import { decodeAppIdPathSegment, toTraceEvent, toWebchatSessionResponse } from "./helpers.js";
import { appMainChatIdOf, mainChatIdOf } from "../concierge/main-chat.js";

describe("decodeAppIdPathSegment", () => {
  it("decodes a complete scoped app id from one route segment", () => {
    expect(decodeAppIdPathSegment("%40foo%2Fbar")).toBe("@foo/bar");
  });

  it("rejects a slash that is not a valid scoped app id", () => {
    expect(() => decodeAppIdPathSegment("foo%2Fbar")).toThrow(/Invalid app id route segment/);
  });
});

describe("toTraceEvent", () => {
  it("keeps a tool result's isError flag, including false", () => {
    for (const isError of [true, false]) {
      expect(
        toTraceEvent({ type: "tool_result", toolUseId: "t1", tool: "Bash", output: "x", isError }),
      ).toMatchObject({ type: "tool_result", toolUseId: "t1", isError });
    }
    expect(
      toTraceEvent({ type: "tool_result", toolUseId: "t1", tool: "Bash", output: "x" }),
    ).not.toHaveProperty("isError");
  });

  it("keeps the session renewal a turn_start announces, and adds none to another", () => {
    const start = { type: "turn_start" as const, turnId: "t1", sessionId: "s2", userPrompt: "hi" };
    expect(
      toTraceEvent({ ...start, sessionRenewal: { reason: "setup", sessionId: "s2" } }),
    ).toMatchObject({ sessionRenewal: { reason: "setup", sessionId: "s2" } });
    expect(toTraceEvent(start)).not.toHaveProperty("sessionRenewal");
  });

  it("preserves an opaque Rome session reference on session_init", () => {
    expect(
      toTraceEvent({
        type: "session_init",
        sessionId: "runtime-session",
        romeSession: { _romeSessionId: "action:execution-1:reviewer", _type: "action" },
        agent: "reviewer",
      }),
    ).toEqual({
      type: "session_init",
      sessionId: "runtime-session",
      romeSession: { _romeSessionId: "action:execution-1:reviewer", _type: "action" },
      systemPrompt: undefined,
      userPrompt: undefined,
      projectPath: undefined,
      agent: "reviewer",
    });
  });

  it("keeps legacy session_init blocks valid without a Rome reference", () => {
    expect(toTraceEvent({ type: "session_init", sessionId: "runtime-session" })).toMatchObject({
      type: "session_init",
      sessionId: "runtime-session",
      romeSession: undefined,
    });
  });

  it("maps provider-neutral plan updates to durable trace blocks", () => {
    expect(
      toTraceEvent({
        type: "plan_update",
        plan: {
          explanation: "Working through the request",
          steps: [
            { text: "Inspect the provider", status: "completed" },
            { text: "Render the plan", activeText: "Rendering the plan", status: "in_progress" },
          ],
        },
      }),
    ).toEqual({
      type: "plan_update",
      plan: {
        explanation: "Working through the request",
        steps: [
          { text: "Inspect the provider", status: "completed" },
          { text: "Render the plan", activeText: "Rendering the plan", status: "in_progress" },
        ],
      },
      agent: undefined,
    });
  });
});

describe("a pinned chat always reports it is pinned, in the chat API", () => {
  const chat = {
    id: "c1",
    name: "Chat",
    projectName: "default",
    ownerKey: null,
    parentSessionId: null,
    createdAt: new Date("2026-11-22T00:00:00.000Z"),
    activityAt: new Date("2026-11-22T00:00:00.000Z"),
  };

  it("adds followsDefault and pinnedModel beside the fields the iOS app reads", () => {
    expect(
      toWebchatSessionResponse(
        {
          ...chat,
          largeModelSelection: "anthropic/claude-haiku-5-5",
          largeModelSelectionBy: "owner",
        },
        0,
      ),
    ).toMatchObject({
      largeModelSelection: "anthropic/claude-haiku-5-5",
      followsDefault: false,
      pinnedModel: {
        by: "owner",
        providerId: "anthropic",
        selection: "anthropic/claude-haiku-5-5",
        model: "claude-haiku-5-5",
        modelName: "Haiku 5.5",
      },
    });
  });

  it("reports a chat held on a provider with no model of its own, such as a fork", () => {
    // As a fork chat reads: top level, with its parent chat, and no stored model.
    const fork = {
      ...chat,
      parentSessionId: "parent-chat",
      triggerKind: "fork",
      agentName: null,
      largeModelSelection: null,
      largeModelSelectionBy: null,
    };
    expect(toWebchatSessionResponse(fork, 3, "openai")).toMatchObject({
      followsDefault: false,
      pinnedModel: {
        by: "kept",
        providerId: "openai",
        selection: null,
        model: null,
        modelName: null,
      },
    });
  });

  it("reports a model Rome chose as pinned while its conversation is held", () => {
    expect(
      toWebchatSessionResponse(
        {
          ...chat,
          largeModelSelection: "anthropic/claude-opus-5-5[1m]",
          largeModelSelectionBy: "auto",
        },
        0,
        "anthropic",
      ),
    ).toMatchObject({
      followsDefault: false,
      pinnedModel: {
        by: "kept",
        providerId: "anthropic",
        selection: "anthropic/claude-opus-5-5[1m]",
      },
    });
  });

  it("reports nothing pinned for a model Rome chose", () => {
    expect(
      toWebchatSessionResponse(
        {
          ...chat,
          largeModelSelection: "anthropic/claude-opus-5-5[1m]",
          largeModelSelectionBy: "auto",
        },
        0,
      ),
    ).toMatchObject({ followsDefault: true, pinnedModel: null });
  });
});

describe("every chat in the chat API says what kind it is", () => {
  const chat = {
    id: "c1",
    name: "Chat",
    projectName: "default",
    ownerKey: null,
    parentSessionId: null,
    createdAt: new Date("2026-12-17T00:00:00.000Z"),
    activityAt: new Date("2026-12-17T00:00:00.000Z"),
  };

  it("names another owner's main chat and an archived topic chat by their kinds", () => {
    const member = "visitor:acct-ann";
    expect(
      toWebchatSessionResponse(
        { ...chat, id: mainChatIdOf(member), ownerKey: member, agentName: "core:concierge" },
        0,
      ),
    ).toMatchObject({ kind: "main" });
    const archived = toWebchatSessionResponse(
      {
        ...chat,
        ownerKey: member,
        agentName: "core:concierge",
        archivedAt: new Date("2026-12-16T00:00:00.000Z"),
      },
      0,
    );
    expect(archived).toMatchObject({ kind: "topic" });
    expect(archived).not.toHaveProperty("appMain");
    expect(toWebchatSessionResponse({ ...chat, agentName: null }, 0)).toMatchObject({
      kind: "common",
    });
  });

  it("marks an app main chat", () => {
    expect(
      toWebchatSessionResponse(
        {
          ...chat,
          id: appMainChatIdOf("guardian", "notes"),
          agentName: "core:concierge",
          appId: "notes",
        },
        0,
      ),
    ).toMatchObject({ kind: "topic", appMain: true });
  });
});

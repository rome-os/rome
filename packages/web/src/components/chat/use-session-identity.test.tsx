// @rstest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { AgentCatalogGroup, ChatSession } from "@/lib/chat-types";
import { emitSessionsChanged } from "@/lib/session-events";
import { setPresentationMode } from "@/lib/presentation-mode";
import { autoRowModel, useSessionIdentity } from "./use-session-identity";

rs.mock("@/lib/chat-api", () => ({
  getSession: rs.fn(),
  readSession: rs.fn(),
  listChatAgents: rs.fn(),
}));

import { getSession, listChatAgents, readSession } from "@/lib/chat-api";

const session: ChatSession = {
  id: "s1",
  name: "Planning the launch",
  projectName: "default",
  agentName: "replay",
  kind: "common",
  archivedAt: null,
  pinnedAt: null,
  createdAt: "2026-08-11T00:00:00.000Z",
  activityAt: "2026-08-11T00:00:00.000Z",
  lastSeenActivityAt: null,
  unread: false,
  messageCount: 2,
};

const groups: AgentCatalogGroup[] = [
  {
    ownerId: "replay",
    ownerType: "app",
    label: "Replay",
    description: "",
    iconUrl: "/api/apps/replay/icon",
    agents: [{ name: "replay", description: "" }],
  },
];

beforeEach(() => {
  // The same server answers both; only `getSession` shares a pending read.
  rs.mocked(readSession).mockImplementation((id) => getSession(id));
});

afterEach(() => {
  window.localStorage.clear();
  rs.clearAllMocks();
});

describe("useSessionIdentity forkable", () => {
  it.each([
    ["a common chat", {}, true],
    ["a fork chat", { kind: "fork" }, true],
    ["a task chat", { kind: "task" }, false],
    ["a fork of a Concierge chat", { kind: "topic", parentSessionId: "t1" }, false],
  ] as const)("reports whether %s can be forked", async (_label, fields, forkable) => {
    rs.mocked(getSession).mockResolvedValue({ ...session, ...fields });
    rs.mocked(listChatAgents).mockResolvedValue(groups);
    const { result } = renderHook(() => useSessionIdentity("s1"));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.forkable).toBe(forkable);
  });
});

describe("useSessionIdentity kind", () => {
  it.each([
    ["a topic chat", { kind: "topic" }, "topic"],
    ["an archived topic chat", { kind: "topic", archivedAt: "2026-11-01T00:00:00.000Z" }, "topic"],
    // Whatever agent the row names, the kind is the server's.
    ["another owner's main chat", { kind: "main", agentName: "core:concierge" }, "main"],
    ["a task chat", { kind: "task", agentName: "core:concierge" }, "task"],
  ] as const)("reads %s's kind off the session", async (_label, fields, kind) => {
    rs.mocked(getSession).mockResolvedValue({ ...session, ...fields });
    rs.mocked(listChatAgents).mockResolvedValue(groups);
    const { result } = renderHook(() => useSessionIdentity("s1"));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.kind).toBe(kind);
  });
});

describe("useSessionIdentity presentation mode", () => {
  it("masks the pinned-agent mention while presentation mode is on, and restores it when off", async () => {
    rs.mocked(getSession).mockResolvedValue(session);
    rs.mocked(listChatAgents).mockResolvedValue(groups);

    const { result } = renderHook(() => useSessionIdentity("s1"));
    await waitFor(() => expect(result.current.pinnedAgentMention?.appLabel).toBe("Replay"));
    expect(result.current.sessionName).toBe("Planning the launch");

    act(() => setPresentationMode(true));
    // The mask hides the agent identity only — the session name (the natural,
    // auto-generated title) must stay so headers still have a label.
    expect(result.current.pinnedAgentMention).toBeNull();
    expect(result.current.sessionName).toBe("Planning the launch");

    // Purely a rendering mask: toggling off restores the mention without a refetch.
    act(() => setPresentationMode(false));
    expect(result.current.pinnedAgentMention?.appLabel).toBe("Replay");
    expect(rs.mocked(getSession)).toHaveBeenCalledTimes(1);
  });

  it("resolves as masked when presentation mode was already on at mount", async () => {
    setPresentationMode(true);
    rs.mocked(getSession).mockResolvedValue(session);
    rs.mocked(listChatAgents).mockResolvedValue(groups);

    const { result } = renderHook(() => useSessionIdentity("s1"));
    await waitFor(() => expect(result.current.sessionName).toBe("Planning the launch"));
    expect(result.current.pinnedAgentMention).toBeNull();
  });
});

describe("useSessionIdentity model", () => {
  it("shows the actual model rather than the requested selection and refreshes it", async () => {
    rs.mocked(getSession).mockResolvedValue({
      ...session,
      largeModelSelection: "auto",
      model: "gpt-5.5",
    });
    rs.mocked(listChatAgents).mockResolvedValue(groups);
    const { result } = renderHook(() => useSessionIdentity("s1"));
    await waitFor(() => expect(result.current.model).toBe("gpt-5.5"));
    rs.mocked(getSession).mockResolvedValue({ ...session, model: "claude-opus-4-6" });
    act(() => emitSessionsChanged());
    await waitFor(() => expect(result.current.model).toBe("claude-opus-4-6"));
  });

  it("reports the effort the last turn ran with and refreshes it", async () => {
    rs.mocked(getSession).mockResolvedValue({
      ...session,
      model: "gpt-5.5",
      reasoningEffort: "low",
    });
    rs.mocked(listChatAgents).mockResolvedValue(groups);
    const { result, rerender } = renderHook(({ id }) => useSessionIdentity(id), {
      initialProps: { id: "s1" },
    });
    await waitFor(() => expect(result.current.reasoningEffort).toBe("low"));
    rs.mocked(getSession).mockResolvedValue({
      ...session,
      model: "gpt-5.5",
      reasoningEffort: "xhigh",
    });
    act(() => emitSessionsChanged());
    await waitFor(() => expect(result.current.reasoningEffort).toBe("xhigh"));
    rs.mocked(getSession).mockResolvedValue({ ...session, id: "s2" });
    rerender({ id: "s2" });
    await waitFor(() => expect(result.current.reasoningEffort).toBeNull());
  });

  it("clears the model when navigating to a session without a pin", async () => {
    rs.mocked(getSession).mockResolvedValue({ ...session, model: "gpt-5.5" });
    rs.mocked(listChatAgents).mockResolvedValue(groups);
    const { result, rerender } = renderHook(({ id }) => useSessionIdentity(id), {
      initialProps: { id: "s1" },
    });
    await waitFor(() => expect(result.current.model).toBe("gpt-5.5"));
    rs.mocked(getSession).mockResolvedValue({ ...session, id: "s2" });
    rerender({ id: "s2" });
    await waitFor(() => expect(result.current.model).toBeNull());
  });
});

describe("useSessionIdentity's models from several sources", () => {
  const on = (nextModel: string): ChatSession => ({ ...session, nextModel });
  const opened = async () => {
    rs.mocked(getSession).mockResolvedValue(on("opened"));
    rs.mocked(listChatAgents).mockResolvedValue(groups);
    const { result } = renderHook(() => useSessionIdentity("s1"));
    await waitFor(() => expect(result.current.nextModel).toBe("opened"));
    let answer!: (read: ChatSession) => void;
    rs.mocked(readSession).mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    act(() => void result.current.refreshModels());
    return { result, answer };
  };

  it("shows what a refresh reads", async () => {
    const { result, answer } = await opened();
    await act(async () => answer(on("read")));
    expect(result.current.nextModel).toBe("read");
  });

  it("drops a refresh from before a pick or Back to default that answered first", async () => {
    const { result, answer } = await opened();
    act(() => result.current.applySession(on("picked")));
    await act(async () => answer(on("read")));
    expect(result.current.nextModel).toBe("picked");
  });

  it("drops a refresh from before a later read, as after Chat settings saves a model", async () => {
    const { result, answer } = await opened();
    rs.mocked(getSession).mockResolvedValue(on("saved"));
    act(() => emitSessionsChanged());
    await waitFor(() => expect(result.current.nextModel).toBe("saved"));
    await act(async () => answer(on("read")));
    expect(result.current.nextModel).toBe("saved");
  });
});

it("keeps a refresh's models when the chat's first read fails after it", async () => {
  let fail!: (error: Error) => void;
  rs.mocked(getSession).mockReturnValueOnce(
    new Promise((_resolve, reject) => {
      fail = reject;
    }),
  );
  rs.mocked(listChatAgents).mockResolvedValue(groups);
  const { result } = renderHook(() => useSessionIdentity("s1"));
  rs.mocked(readSession).mockResolvedValueOnce({ ...session, nextModel: "claude-sonnet-5-5" });
  await act(async () => result.current.refreshModels());
  await act(async () => fail(new Error("offline")));
  expect(result.current.loading).toBe(false);
  expect(result.current.nextModel).toBe("claude-sonnet-5-5");
});

it("reads the chat anew for each change, not a read an earlier one still waits for", async () => {
  rs.mocked(getSession).mockResolvedValue(session);
  rs.mocked(listChatAgents).mockResolvedValue(groups);
  const { result } = renderHook(() => useSessionIdentity("s1"));
  await waitFor(() => expect(result.current.loading).toBe(false));
  rs.mocked(readSession).mockClear();
  act(() => emitSessionsChanged());
  act(() => emitSessionsChanged());
  expect(readSession).toHaveBeenCalledTimes(2);
});

it("ignores an old session's pending model refresh after navigation", async () => {
  rs.mocked(getSession).mockResolvedValue({ ...session, model: "gpt-5.5" });
  rs.mocked(listChatAgents).mockResolvedValue(groups);
  const { result, rerender } = renderHook(({ id }) => useSessionIdentity(id), {
    initialProps: { id: "s1" },
  });
  await waitFor(() => expect(result.current.model).toBe("gpt-5.5"));
  let finishRefresh!: (session: ChatSession) => void;
  rs.mocked(getSession).mockReturnValueOnce(
    new Promise((resolve) => {
      finishRefresh = resolve;
    }),
  );
  act(() => emitSessionsChanged());
  rs.mocked(getSession).mockResolvedValue({ ...session, id: "s2", model: "claude-opus-4-6" });
  rerender({ id: "s2" });
  await waitFor(() => expect(result.current.model).toBe("claude-opus-4-6"));
  await act(async () => finishRefresh({ ...session, model: "gpt-5.5" }));
  expect(result.current.model).toBe("claude-opus-4-6");
});

describe("the model the selector shows", () => {
  it("is Auto while the chat follows the default, whatever Rome stored", async () => {
    rs.mocked(getSession).mockResolvedValue({
      ...session,
      largeModelSelection: "gpt-6-1-sol",
      followsDefault: true,
      pinnedModel: null,
    });
    rs.mocked(listChatAgents).mockResolvedValue(groups);
    const { result } = renderHook(() => useSessionIdentity("s1"));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.largeModelSelection).toBeNull();
    expect(result.current.pinnedModel).toBeNull();
  });

  it("is the pick while the chat is pinned, and Auto again after Back to default", async () => {
    rs.mocked(getSession).mockResolvedValue({
      ...session,
      largeModelSelection: "claude-haiku",
      followsDefault: false,
      pinnedModel: {
        by: "owner",
        providerId: "anthropic",
        selection: "claude-haiku",
        model: "claude-haiku-5-5",
      },
    });
    rs.mocked(listChatAgents).mockResolvedValue(groups);
    const { result } = renderHook(() => useSessionIdentity("s1"));
    await waitFor(() => expect(result.current.largeModelSelection).toBe("claude-haiku"));
    // Back to default keeps a model Rome chose, at the same strength.
    act(() =>
      result.current.applySession({
        ...session,
        largeModelSelection: "claude-sonnet",
        followsDefault: true,
        pinnedModel: null,
      }),
    );
    expect(result.current.largeModelSelection).toBeNull();
    expect(result.current.pinnedModel).toBeNull();
  });

  it.each([
    // On Auto: its next turn's model.
    [{ followsDefault: true, nextModel: "gpt-6-luna" }, "gpt-6-luna"],
    // On Auto with a model Rome stored: still its next turn's.
    [
      {
        followsDefault: true,
        largeModelSelection: "anthropic/claude-opus-5-6[1m]",
        nextModel: "claude-opus-5-6[1m]",
        autoModel: null,
      },
      "claude-opus-5-6[1m]",
    ],
    // On a model of its own: what Auto would run, not its next turn's.
    [
      {
        followsDefault: false,
        largeModelSelection: "openai/gpt-6-luna",
        nextModel: "gpt-6-luna",
        autoModel: "claude-opus-5-6[1m]",
      },
      "claude-opus-5-6[1m]",
    ],
    // An older server does not say.
    [{ followsDefault: false, largeModelSelection: "openai/gpt-6-luna" }, null],
    // Held on a provider with no model of its own: Auto is checked, and the
    // next turn runs on the held provider, so the row names none.
    [{ followsDefault: false, largeModelSelection: null, nextModel: "gpt-6-luna" }, null],
  ])("names on the Auto row what the chat runs on Auto: %j", (fields, model) => {
    expect(autoRowModel({ ...session, ...fields })).toBe(model);
  });

  it("takes the model the next turn runs from a read and from a pick", async () => {
    rs.mocked(getSession).mockResolvedValue({
      ...session,
      followsDefault: true,
      pinnedModel: null,
      model: "claude-sonnet-5-5",
      nextModel: "claude-sonnet-5-5",
    });
    rs.mocked(listChatAgents).mockResolvedValue(groups);
    const { result } = renderHook(() => useSessionIdentity("s1"));
    await waitFor(() => expect(result.current.nextModel).toBe("claude-sonnet-5-5"));
    act(() =>
      result.current.applySession({
        ...session,
        largeModelSelection: "anthropic/claude-opus-5-5[1m]",
        followsDefault: true,
        pinnedModel: null,
        nextModel: "claude-opus-5-5[1m]",
      }),
    );
    expect(result.current.nextModel).toBe("claude-opus-5-5[1m]");
    // An older server says nothing: the menu falls back to a new chat's model.
    act(() => result.current.applySession({ ...session, followsDefault: true, pinnedModel: null }));
    expect(result.current.nextModel).toBeUndefined();
  });

  it("is what was stored when an older server does not say", async () => {
    rs.mocked(getSession).mockResolvedValue({ ...session, largeModelSelection: "claude-haiku" });
    rs.mocked(listChatAgents).mockResolvedValue(groups);
    const { result } = renderHook(() => useSessionIdentity("s1"));
    await waitFor(() => expect(result.current.largeModelSelection).toBe("claude-haiku"));
  });
});

describe("a write that answers after the guardian moved on", () => {
  it("does not land on the chat open now", async () => {
    rs.mocked(listChatAgents).mockResolvedValue(groups);
    rs.mocked(getSession).mockImplementation(async (id: string) => ({
      ...session,
      id,
      largeModelSelection: null,
      followsDefault: true,
      pinnedModel: null,
    }));
    const { result, rerender } = renderHook(({ id }) => useSessionIdentity(id), {
      initialProps: { id: "a" },
    });
    await waitFor(() => expect(result.current.loading).toBe(false));
    // The callback chat A handed to its model pick.
    const applyFromA = result.current.applySession;
    rerender({ id: "b" });
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() =>
      applyFromA({
        ...session,
        id: "a",
        largeModelSelection: "claude-haiku",
        followsDefault: false,
        pinnedModel: {
          by: "owner",
          providerId: "anthropic",
          selection: "claude-haiku",
          model: null,
        },
      }),
    );
    expect(result.current.largeModelSelection).toBeNull();
    expect(result.current.pinnedModel).toBeNull();
  });
});

import type { ModelLoginKind } from "../../../domain/model-login.js";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import {
  CodexAppServerProvider,
  codexCompactionConfig,
  codexToolOverrides,
  turnToolOverrides,
} from "./app-server-provider.js";
import { testRomeTools, type TestRomeToolsOptions } from "../../../../test/tool-calls.js";
import { NO_ROME_TOOLS, type RomeTools } from "../../../domain/rome-tools.js";
import { subagentToolName } from "../../../domain/subagent.js";
import { CodexAppServerManager } from "./app-server-manager.js";
import { ROME_CREDITS_REQUEST_TOO_LARGE_MESSAGE } from "./rome-credits-error.js";
import type { CodexLoginChoice } from "../../../domain/model-login.js";
import type {
  ModelSession,
  ModelSessionConfig,
  ModelSessionParams,
  ModelSessionEvent,
} from "../../../domain/model-port.js";
import type { AgentEvent } from "../../../../types.js";

// Capture the transport so tests can drive server→client notifications and
// assert the requests the provider issues.
const {
  getCodexCliStatusMock,
  markCodexAuthRevokedMock,
  requestMock,
  notifyMock,
  startMock,
  closeMock,
  logMock,
  captured,
} = rs.hoisted(() => ({
  getCodexCliStatusMock: rs.fn(),
  markCodexAuthRevokedMock: rs.fn(),
  requestMock: rs.fn(),
  notifyMock: rs.fn(),
  startMock: rs.fn(),
  closeMock: rs.fn(),
  logMock: { debug: rs.fn(), info: rs.fn(), warn: rs.fn(), error: rs.fn() },
  captured: {
    onNotification: undefined as undefined | ((m: string, p: unknown) => void),
    onExit: undefined as undefined | ((error: Error) => void),
    onServerRequest: undefined as
      | undefined
      | ((method: string, params: unknown) => Promise<unknown>),
    lastStartedThreadId: undefined as string | undefined,
  },
}));

rs.mock("./cli-auth.js", () => ({
  getCodexCliStatus: getCodexCliStatusMock,
  markCodexAuthRevoked: markCodexAuthRevokedMock,
}));

// Every logger in the module graph shares these no-op spies, so a test can
// assert which level a provider message lands at.
rs.mock("../../../../logger.js", () => ({
  createLogger: () => logMock,
  createAppLogger: () => logMock,
}));

rs.mock("./app-server-client.js", () => ({
  AppServerClient: rs.fn().mockImplementation((opts) => {
    captured.onNotification = (method, params) => {
      if (method === "thread/started") {
        const id = (params as { thread?: { id?: unknown } })?.thread?.id;
        if (typeof id === "string") captured.lastStartedThreadId = id;
      }
      opts.onNotification(method, params);
    };
    captured.onExit = opts.onExit;
    captured.onServerRequest = opts.onServerRequest;
    return {
      start: startMock,
      request: async (method: string, params: unknown) => {
        const result = await requestMock(method, params);
        if (method === "thread/start" && !(result as { thread?: unknown } | undefined)?.thread) {
          return {
            thread: {
              id: captured.lastStartedThreadId ?? "thr-1",
              historyMode: (params as { historyMode?: unknown }).historyMode ?? null,
            },
          };
        }
        if (method === "thread/resume" && !(result as { thread?: unknown } | undefined)?.thread) {
          return {
            thread: { id: (params as { threadId: string }).threadId, historyMode: "paginated" },
          };
        }
        return result;
      },
      notify: notifyMock,
      close: closeMock,
    };
  }),
}));

type ParamOverrides = Partial<Omit<ModelSessionParams, "config" | "tools">> & {
  config?: Partial<ModelSessionConfig>;
  /** What the session's Rome tools are built from. */
  tools?: TestRomeToolsOptions;
};

function buildTools(overrides: TestRomeToolsOptions = {}): RomeTools {
  return testRomeTools({
    ...overrides,
  });
}

function buildParams(overrides: ParamOverrides = {}): ModelSessionParams {
  const { config, tools, ...rest } = overrides;
  return {
    config: { model: "gpt-5.4", systemPrompt: "system", builtinTools: [], ...config },
    tools: buildTools(tools),
    thread: { kind: "new" },
    ...rest,
  };
}

/** A branch that serves no tools, as an isolated fork opens. */
function buildToollessBranchParams(lifetime: "ephemeral" | "kept"): ModelSessionParams {
  return { ...buildBranchParams({ lifetime }), tools: NO_ROME_TOOLS };
}

function buildBranchParams(
  branch: { lifetime?: "ephemeral" | "kept"; checkpointId?: string; modelThreadId?: string } = {},
  overrides: ParamOverrides = {},
): ModelSessionParams {
  return buildParams({
    ...overrides,
    thread: {
      kind: "branch",
      at: {
        provider: "openai",
        modelThreadId: branch.modelThreadId ?? "source-thread",
        checkpointId: branch.checkpointId ?? "source-turn",
      },
      lifetime: branch.lifetime ?? "ephemeral",
    },
  });
}

/** Runs one turn on `source`, so a branch at `"source-turn"` targets its head. */
async function completeSourceTurn(source: ModelSession): Promise<void> {
  const original = requestMock.getMockImplementation();
  requestMock.mockImplementation(async (method: string, ...rest: unknown[]) => {
    if (method !== "turn/start") return await original?.(method, ...rest);
    const n = captured.onNotification!;
    n("turn/started", { threadId: "source-thread", turn: { id: "source-turn" } });
    n("turn/completed", {
      threadId: "source-thread",
      turn: { id: "source-turn", status: "completed" },
    });
    return { turn: { id: "source-turn" } };
  });
  const events = source.events[Symbol.asyncIterator]();
  await source.sendUserInput({ text: "source turn" });
  for (;;) {
    const { value, done } = await events.next();
    if (done || value.type === "result" || value.type === "error") break;
  }
  requestMock.mockImplementation(original!);
  requestMock.mockClear();
}

function usage(
  overrides: Partial<{
    totalTokens: number;
    inputTokens: number;
    cachedInputTokens: number;
    cacheWriteInputTokens: number;
    outputTokens: number;
    reasoningOutputTokens: number;
  }> = {},
  totalOverrides: Partial<{
    totalTokens: number;
    inputTokens: number;
    cachedInputTokens: number;
    cacheWriteInputTokens: number;
    outputTokens: number;
    reasoningOutputTokens: number;
  }> = {},
) {
  const last = {
    totalTokens: 10,
    inputTokens: 6,
    cachedInputTokens: 1,
    cacheWriteInputTokens: 0,
    outputTokens: 4,
    reasoningOutputTokens: 0,
    ...overrides,
  };
  return { total: { ...last, ...totalOverrides }, last, modelContextWindow: null };
}

// Drain session.events until a terminal `result`/`error` arrives.
async function collectUntilTerminal(session: ModelSession): Promise<ModelSessionEvent[]> {
  const out: ModelSessionEvent[] = [];
  for await (const msg of session.events) {
    const stripped = { ...(msg as unknown as Record<string, unknown>) };
    delete stripped.startedAt;
    delete stripped.endedAt;
    out.push(stripped as unknown as ModelSessionEvent);
    if (msg.type === "result" || msg.type === "error") break;
  }
  return out;
}

const ROME_CREDITS: CodexLoginChoice = { kind: "rome_credits", credentialId: "romeinst_test" };

/** A manager on Rome credits. */
function onRomeCredits(): CodexAppServerManager {
  return new CodexAppServerManager({ login: ROME_CREDITS });
}

describe("CodexAppServerProvider", () => {
  it("warms its app-server on construction unless told not to", () => {
    const manager = new CodexAppServerManager();
    const warmup = rs.spyOn(manager, "warmup").mockResolvedValue(undefined);

    new CodexAppServerProvider({ appServerManager: manager, warmup: false });
    expect(warmup).not.toHaveBeenCalled();

    new CodexAppServerProvider({ appServerManager: manager });
    expect(warmup).toHaveBeenCalledTimes(1);
    manager.close();
  });

  it("starts a turn with limited tools untrusted, read-only and offline, and the next full turn as before", async () => {
    let turns = 0;
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") return { thread: { id: "thr-1" } };
      if (method === "turn/start") {
        turns += 1;
        const id = `native-${turns}`;
        captured.onNotification?.("turn/started", { threadId: "thr-1", turn: { id } });
        return { turn: { id } };
      }
      return {};
    });
    let limited = true;
    const session = await new CodexAppServerProvider().openSession({
      ...buildParams(),
      config: { ...buildParams().config, builtinTools: ["Bash", "Read"] },
      builtinGate: { limited: () => limited, refusal: async () => null },
    });
    const turnStarts = () =>
      requestMock.mock.calls.filter(([method]) => method === "turn/start").map(([, p]) => p);
    void session.sendUserInput({ text: "from a community account", inputId: "a" });
    await rs.waitFor(() => expect(turnStarts()).toHaveLength(1));
    expect(turnStarts()[0]).toMatchObject({
      approvalPolicy: "untrusted",
      sandboxPolicy: { type: "readOnly", networkAccess: false },
    });
    captured.onNotification?.("turn/completed", {
      threadId: "thr-1",
      turn: { id: "native-1", status: "completed" },
    });
    await collectUntilTerminal(session);

    limited = false;
    void session.sendUserInput({ text: "from the guardian", inputId: "b" });
    await rs.waitFor(() => expect(turnStarts()).toHaveLength(2));
    expect(turnStarts()[1]).toMatchObject({
      approvalPolicy: "never",
      sandboxPolicy: { type: "dangerFullAccess" },
    });
    captured.onNotification?.("turn/completed", {
      threadId: "thr-1",
      turn: { id: "native-2", status: "completed" },
    });
    await collectUntilTerminal(session);
    await session.close();
  });

  it("names the full policy on a full turn of a session that ran no limited turn", async () => {
    // A session reopened on a thread Codex still holds loaded knows nothing
    // of the limited turn before it, so every turn names its own policy.
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") return { thread: { id: "thr-1" } };
      if (method === "turn/start") {
        captured.onNotification?.("turn/started", { threadId: "thr-1", turn: { id: "native-1" } });
        return { turn: { id: "native-1" } };
      }
      return {};
    });
    const session = await new CodexAppServerProvider().openSession({
      ...buildParams(),
      config: { ...buildParams().config, builtinTools: ["WebSearch"] },
      builtinGate: { limited: () => false, refusal: async () => null },
    });
    const turnStarts = () =>
      requestMock.mock.calls.filter(([method]) => method === "turn/start").map(([, p]) => p);
    void session.sendUserInput({ text: "from the guardian", inputId: "a" });
    await rs.waitFor(() => expect(turnStarts()).toHaveLength(1));
    expect(turnStarts()[0]).toMatchObject({
      approvalPolicy: "never",
      sandboxPolicy: { type: "readOnly" },
    });
    captured.onNotification?.("turn/completed", {
      threadId: "thr-1",
      turn: { id: "native-1", status: "completed" },
    });
    await collectUntilTerminal(session);
    await session.close();
  });

  it("refuses a turn with limited tools beside another MCP server it cannot check", async () => {
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") return { thread: { id: "thr-1" } };
      if (method === "turn/start") return { turn: { id: "native-1" } };
      return {};
    });
    const session = await new CodexAppServerProvider().openSession({
      ...buildParams(),
      config: {
        ...buildParams().config,
        externalMcpServers: { chromium: { command: "chromium-mcp" } } as never,
      },
      builtinGate: { limited: () => true, refusal: async () => null },
    });
    void session.sendUserInput({ text: "from a community account", inputId: "a" });
    const events = await collectUntilTerminal(session);
    expect(events.at(-1)).toMatchObject({ type: "error" });
    expect(requestMock.mock.calls.filter(([method]) => method === "turn/start")).toHaveLength(0);
    await session.close();
  });

  it("steers the owned native turn, correlating consumption separately from RPC acceptance", async () => {
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") return { thread: { id: "thr-1" } };
      if (method === "turn/start") {
        captured.onNotification?.("turn/started", { threadId: "thr-1", turn: { id: "native-a" } });
        return { turn: { id: "native-a" } };
      }
      if (method === "turn/steer") return { turnId: "native-a" };
      return {};
    });
    const session = await new CodexAppServerProvider().openSession(buildParams());
    await session.sendUserInput({ text: "first", inputId: "a" });
    const steering = session.steerUserInput!({ text: "second", inputId: "b" });
    await rs.waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith("turn/start", expect.anything()),
    );
    expect(requestMock).not.toHaveBeenCalledWith("turn/steer", expect.anything());
    captured.onNotification?.("item/completed", {
      threadId: "thr-1",
      turnId: "native-a",
      item: { type: "userMessage", id: "native-input-a", clientId: "a", content: [] },
    });
    expect(await steering).toBe("accepted");
    expect(requestMock).toHaveBeenCalledWith("turn/steer", {
      threadId: "thr-1",
      expectedTurnId: "native-a",
      clientUserMessageId: "b",
      input: [{ type: "text", text: "second", text_elements: [] }],
    });
    expect(requestMock.mock.calls.filter(([method]) => method === "turn/start")).toHaveLength(1);
    expect(requestMock.mock.calls.filter(([method]) => method === "turn/interrupt")).toHaveLength(
      0,
    );
    captured.onNotification?.("item/completed", {
      threadId: "thr-1",
      turnId: "native-a",
      item: { type: "userMessage", id: "native-b", clientId: "b", content: [] },
    });
    captured.onNotification?.("turn/completed", {
      threadId: "thr-1",
      turn: { id: "native-a", status: "completed" },
    });
    const messages = await collectUntilTerminal(session);
    expect(messages.filter((message) => message.type === "input_status")).toEqual([
      { type: "input_status", inputId: "a", state: "consumed" },
      { type: "input_status", inputId: "b", state: "consumed" },
    ]);
    expect(await session.steerUserInput!({ text: "late", inputId: "c" })).toBe("deferred");
    await session.close();
  });

  /** A session whose turn/steer answers with the server's errors `refusals`, in order, then takes it. */
  const steerRefusedBy = async (refusals: string[]) => {
    const answers = [...refusals];
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") return { thread: { id: "thr-1" } };
      if (method === "turn/start") {
        captured.onNotification?.("turn/started", { threadId: "thr-1", turn: { id: "native-a" } });
        return { turn: { id: "native-a" } };
      }
      if (method === "turn/steer") {
        const refusal = answers.shift();
        if (refusal) {
          throw Object.assign(new Error(refusal), { name: "AppServerRpcError", code: -32600 });
        }
        return { turnId: "native-a" };
      }
      return {};
    });
    const session = await new CodexAppServerProvider().openSession(buildParams());
    await session.sendUserInput({ text: "first", inputId: "a" });
    const steering = session.steerUserInput!({ text: "second", inputId: "b" });
    await rs.waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith("turn/start", expect.anything()),
    );
    captured.onNotification?.("item/completed", {
      threadId: "thr-1",
      turnId: "native-a",
      item: { type: "userMessage", id: "native-input-a", clientId: "a", content: [] },
    });
    const outcome = await steering;
    const steers = requestMock.mock.calls.filter(([method]) => method === "turn/steer").length;
    captured.onNotification?.("turn/completed", {
      threadId: "thr-1",
      turn: { id: "native-a", status: "completed" },
    });
    await collectUntilTerminal(session);
    await session.close();
    return { outcome, steers };
  };

  it("asks again when Codex refuses a steer for now, such as during a compaction, and takes it once it can", async () => {
    expect(await steerRefusedBy(["cannot steer a compact turn"])).toEqual({
      outcome: "accepted",
      steers: 2,
    });
  }, 20_000);

  it("lets a steer Codex keeps refusing wait for the next turn, never marking it unknown", async () => {
    expect(
      await steerRefusedBy([
        "cannot steer a review turn",
        "cannot steer a review turn",
        "cannot steer a review turn",
      ]),
    ).toEqual({ outcome: "deferred", steers: 3 });
  }, 20_000);

  it("releases a buffered steer when startup ends without confirming the first input", async () => {
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") return { thread: { id: "thr-1" } };
      if (method === "turn/start") return { turn: { id: "native-a" } };
      return {};
    });
    const session = await new CodexAppServerProvider().openSession(buildParams());
    await session.sendUserInput({ text: "first", inputId: "a" });
    const steering = session.steerUserInput!({ text: "second", inputId: "b" });
    await rs.waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith("turn/start", expect.anything()),
    );
    captured.onNotification?.("turn/completed", {
      threadId: "thr-1",
      turn: { id: "native-a", status: "completed" },
    });
    expect(await steering).toBe("deferred");
    expect(requestMock).not.toHaveBeenCalledWith("turn/steer", expect.anything());
    await collectUntilTerminal(session);
    await session.close();
  });

  afterEach(() => {
    rs.unstubAllEnvs();
  });

  beforeEach(() => {
    rs.stubEnv("PANTHEON_BASE_ORIGIN", "https://cloud.example");
    rs.clearAllMocks();
    getCodexCliStatusMock.mockResolvedValue({ loggedIn: true });
    markCodexAuthRevokedMock.mockResolvedValue(undefined);
    captured.onNotification = undefined;
    captured.onExit = undefined;
    captured.onServerRequest = undefined;
    captured.lastStartedThreadId = undefined;
    // thread/start resolves after emitting thread/started (where the id lands).
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "thr-1" } });
      }
      return {};
    });
  });

  it("exposes the provider-agnostic builtin tool set and openai id", () => {
    const provider = new CodexAppServerProvider();
    expect(provider.id).toBe("openai");
    expect(provider.builtinTools.has("Task")).toBe(true);
  });

  // Every config value that switches off one of Codex's own tools.
  const CODEX_TOOLS_OFF = {
    "features.shell_tool": false,
    "features.unified_exec": false,
    "features.view_image": false,
    "features.multi_agent": false,
    "features.image_generation": false,
    web_search: "disabled",
    "features.apps": false,
  };
  const threadRequest = (method: string) =>
    requestMock.mock.calls.find((call) => call[0] === method)?.[1] as
      | {
          sandbox?: string;
          approvalPolicy?: string;
          baseInstructions?: string;
          config: Record<string, unknown>;
        }
      | undefined;
  const switchedOff = (config: Record<string, unknown>) =>
    Object.fromEntries(
      Object.keys(CODEX_TOOLS_OFF).flatMap((key) => (key in config ? [[key, config[key]]] : [])),
    );

  it.each([
    { label: "none", builtinTools: [], sandbox: "read-only", off: Object.keys(CODEX_TOOLS_OFF) },
    {
      label: "Read, Glob, and Grep",
      builtinTools: ["Read", "Glob", "Grep"],
      sandbox: "danger-full-access",
      off: ["features.multi_agent", "features.image_generation", "web_search", "features.apps"],
    },
    {
      label: "Bash",
      builtinTools: ["Bash"],
      sandbox: "danger-full-access",
      off: [
        "features.view_image",
        "features.multi_agent",
        "features.image_generation",
        "web_search",
        "features.apps",
      ],
    },
    {
      label: "Write and Edit",
      builtinTools: ["Write", "Edit"],
      sandbox: "danger-full-access",
      off: Object.keys(CODEX_TOOLS_OFF),
    },
    {
      label: "ImageGeneration",
      builtinTools: ["ImageGeneration"],
      sandbox: "read-only",
      off: Object.keys(CODEX_TOOLS_OFF).filter((key) => key !== "features.image_generation"),
    },
    {
      label: "every switch",
      builtinTools: ["Read", "Write", "Bash", "WebSearch", "WebFetch", "Task", "ImageGeneration"],
      sandbox: "danger-full-access",
      off: [],
    },
    {
      label: "WebSearch without WebFetch",
      builtinTools: ["Read", "WebSearch"],
      sandbox: "danger-full-access",
      off: ["features.multi_agent", "features.image_generation", "features.apps"],
    },
    {
      label: "WebSearch without ChatGPT's apps",
      builtinTools: ["Read", "Bash", "WebSearch"],
      chatgptApps: false as const,
      sandbox: "danger-full-access",
      off: ["features.multi_agent", "features.image_generation", "features.apps"],
    },
    {
      label: "WebFetch without WebSearch or ChatGPT's apps",
      builtinTools: ["WebFetch"],
      chatgptApps: false as const,
      sandbox: "read-only",
      off: Object.keys(CODEX_TOOLS_OFF),
    },
    {
      label: "a visitor's web tools without ChatGPT's apps",
      builtinTools: ["WebSearch", "WebFetch"],
      chatgptApps: false as const,
      sandbox: "read-only",
      off: Object.keys(CODEX_TOOLS_OFF).filter((key) => key !== "web_search"),
      live: true,
    },
    {
      label: "the Concierge's web tools without ChatGPT's apps",
      builtinTools: ["Read", "Bash", "WebSearch", "WebFetch"],
      chatgptApps: false as const,
      sandbox: "danger-full-access",
      off: ["features.multi_agent", "features.image_generation", "features.apps"],
      live: true,
    },
  ])("limits Codex's own tools to the declared builtins: $label", async ({
    builtinTools,
    chatgptApps,
    sandbox,
    off,
    live,
  }) => {
    await new CodexAppServerProvider().openSession(
      buildParams({ config: { builtinTools, chatgptApps } }),
    );

    const start = threadRequest("thread/start")!;
    expect(start.sandbox).toBe(sandbox);
    expect(start.approvalPolicy).toBe("never");
    const disabled = Object.fromEntries(
      off.map((key) => [key, CODEX_TOOLS_OFF[key as keyof typeof CODEX_TOOLS_OFF]]),
    );
    expect(switchedOff(start.config)).toEqual(
      live ? { ...disabled, web_search: "live" } : disabled,
    );
    expect(start.config).toMatchObject({ "tools.update_plan.enabled": true });
    // Bundled Codex skills are off server-wide; only the image tool brings back imagegen.
    expect(start.config["skills.bundled.enabled"]).toBe(builtinTools.includes("ImageGeneration"));
  });

  it.each([
    ["discord", { "shell_environment_policy.set.ROME_CHANNEL": "discord" }],
    // An undefined value clears the variable Rome inherited. The exclude is
    // the server-wide one, so ROME_CREDITS_TOKEN stays hidden.
    [undefined, { "shell_environment_policy.exclude": ["ROME_CREDITS_TOKEN", "ROME_CHANNEL"] }],
  ])("sets the config env on shell commands, so ROME_CHANNEL %s reaches them", async (channel, expected) => {
    await new CodexAppServerProvider().openSession(
      buildParams({ config: { env: { ROME_CHANNEL: channel } } }),
    );

    const { config } = threadRequest("thread/start")!;
    // Only the dotted key: a nested shell_environment_policy table would
    // replace the server-wide exclude of ROME_CREDITS_TOKEN.
    const policy = Object.entries(config).filter(([key]) => key.startsWith("shell_environment"));
    expect(Object.fromEntries(policy)).toEqual(expected);
  });

  it("names its thread only once a turn started on it, or when it resumes one", async () => {
    const provider = new CodexAppServerProvider();
    const fresh = await provider.openSession(buildParams());
    // Codex keeps no rollout of a thread no turn started on: nothing to resume yet.
    expect(fresh.modelThreadId).toBeUndefined();
    const original = requestMock.getMockImplementation();
    requestMock.mockImplementation(async (method: string, ...rest: unknown[]) => {
      if (method !== "turn/start") return await original?.(method, ...rest);
      captured.onNotification?.("turn/started", { threadId: "thr-1", turn: { id: "turn-1" } });
      captured.onNotification?.("turn/completed", {
        threadId: "thr-1",
        turn: { id: "turn-1", status: "completed" },
      });
      return { turn: { id: "turn-1" } };
    });
    const done = collectUntilTerminal(fresh);
    await fresh.sendUserInput({ text: "hi" });
    await done;
    expect(fresh.modelThreadId).toBe("thr-1");

    const resumed = await provider.openSession(
      buildParams({ thread: { kind: "resume", modelThreadId: "old-thread" } }),
    );
    expect(resumed.modelThreadId).toBe("old-thread");
  });

  it("applies the agent's builtins when it resumes a thread opened with more", async () => {
    await new CodexAppServerProvider().openSession(
      buildParams({
        config: { builtinTools: [] },
        thread: { kind: "resume", modelThreadId: "old-thread" },
      }),
    );

    const resume = threadRequest("thread/resume")!;
    expect(resume).toMatchObject({ threadId: "old-thread", sandbox: "read-only" });
    expect(switchedOff(resume.config)).toEqual(CODEX_TOOLS_OFF);
  });

  it("asks Codex to credit Rome OS in commits and PRs after the system prompt", async () => {
    const provider = new CodexAppServerProvider();
    await provider.openSession(buildParams());

    const instructions = threadRequest("thread/start")?.baseInstructions;
    expect(instructions).toMatch(/^system\n\n<rome_attribution>\n[\s\S]*\n<\/rome_attribution>$/);
    expect(instructions).toContain("Co-Authored-By: Rome OS <noreply@romeos.cc>");
    expect(instructions).toContain("🤖 Generated with [Rome OS](https://github.com/rome-os/rome)");
  });

  it("handshakes once and starts a thread with Rome dynamic tools", async () => {
    const provider = new CodexAppServerProvider();
    await provider.openSession(buildParams());

    expect(startMock).toHaveBeenCalled();
    expect(requestMock).toHaveBeenCalledWith(
      "initialize",
      expect.objectContaining({ capabilities: { experimentalApi: true } }),
    );
    expect(notifyMock).toHaveBeenCalledWith("initialized", expect.any(Object));
    const startCall = requestMock.mock.calls.find((c) => c[0] === "thread/start");
    expect(startCall).toBeTruthy();
    expect(startCall![1]).toMatchObject({
      approvalPolicy: "never",
      baseInstructions: expect.stringMatching(/^system\n\n<rome_attribution>/),
      historyMode: "paginated",
    });
    expect(startCall![1]).not.toHaveProperty("skipGitRepoCheck");
    expect((startCall![1] as { config: Record<string, unknown> }).config).not.toHaveProperty(
      "mcp_servers",
    );
    expect((startCall![1] as { config: Record<string, unknown> }).config).toMatchObject({
      "tools.update_plan.enabled": true,
    });
    expect(startCall![1]).toMatchObject({
      dynamicTools: expect.arrayContaining([
        expect.objectContaining({ name: "list_actions" }),
        expect.objectContaining({ name: "execute_action" }),
      ]),
    });
  });

  it("keeps external MCP servers while omitting every Rome HTTP MCP server", async () => {
    const provider = new CodexAppServerProvider();
    await provider.openSession(
      buildParams({
        config: {
          externalMcpServers: {
            discovered_browser: { command: "browser-mcp", args: ["--stdio"] },
          },
        },
      }),
    );

    const startCall = requestMock.mock.calls.find((call) => call[0] === "thread/start");
    const mcpServers = (
      startCall?.[1] as {
        config: { mcp_servers: Record<string, unknown> };
      }
    ).config.mcp_servers;
    expect(mcpServers).toEqual({
      discovered_browser: { command: "browser-mcp", args: ["--stdio"] },
    });
    expect(Object.keys(mcpServers).some((name) => name.startsWith("rome_"))).toBe(false);
  });

  it("shares one initialized client while routing different thread tool catalogs", async () => {
    const alphaExecute = rs.fn(async () => "alpha result");
    const betaExecute = rs.fn(async () => "beta result");
    requestMock.mockImplementation(async (method: string, requestParams: unknown) => {
      const payload = requestParams as {
        threadId?: string;
        dynamicTools?: Array<{ name: string }>;
      };
      if (method === "thread/start") {
        const names = payload.dynamicTools?.map((tool) => tool.name) ?? [];
        return {
          thread: {
            id: names.includes(subagentToolName("alpha_researcher"))
              ? "thread-alpha"
              : "thread-beta",
          },
        };
      }
      if (method === "turn/start") {
        const isAlpha = payload.threadId === "thread-alpha";
        const turnId = isAlpha ? "turn-alpha" : "turn-beta";
        const subagentName = isAlpha ? "alpha_researcher" : "beta_researcher";
        const callId = isAlpha ? "call-alpha" : "call-beta";
        captured.onNotification?.("turn/started", {
          threadId: payload.threadId,
          turn: { id: turnId },
        });
        await captured.onServerRequest?.("item/tool/call", {
          threadId: payload.threadId,
          turnId,
          callId,
          namespace: null,
          tool: subagentToolName(subagentName),
          arguments: { prompt: subagentName },
        });
        captured.onNotification?.("turn/completed", {
          threadId: payload.threadId,
          turn: { id: turnId, status: "completed" },
        });
      }
      return {};
    });
    const subagent = (name: string) => ({ name, description: name });
    const provider = new CodexAppServerProvider();

    const [alpha, beta] = await Promise.all([
      provider.openSession(
        buildParams({
          config: {
            systemPrompt: "alpha",
          },
          tools: {
            subagents: [subagent("alpha_researcher")],
            executeSubagent: alphaExecute,
          },
        }),
      ),
      provider.openSession(
        buildParams({
          config: {
            systemPrompt: "beta",
          },
          tools: {
            subagents: [subagent("beta_researcher")],
            executeSubagent: betaExecute,
          },
        }),
      ),
    ]);
    const alphaDone = collectUntilTerminal(alpha);
    const betaDone = collectUntilTerminal(beta);
    await Promise.all([
      alpha.sendUserInput({ text: "alpha" }),
      beta.sendUserInput({ text: "beta" }),
    ]);
    await Promise.all([alphaDone, betaDone]);

    expect(startMock).toHaveBeenCalledTimes(1);
    expect(requestMock.mock.calls.filter((call) => call[0] === "initialize")).toHaveLength(1);
    expect(alpha.modelThreadId).toBe("thread-alpha");
    expect(beta.modelThreadId).toBe("thread-beta");
    expect(alphaExecute).toHaveBeenCalledWith(
      "alpha_researcher",
      { prompt: "alpha_researcher" },
      { toolUseId: "call-alpha" },
    );
    expect(betaExecute).toHaveBeenCalledWith(
      "beta_researcher",
      { prompt: "beta_researcher" },
      { toolUseId: "call-beta" },
    );
    expect(alphaExecute).toHaveBeenCalledTimes(1);
    expect(betaExecute).toHaveBeenCalledTimes(1);

    await alpha.close();
    await beta.close();
    expect(closeMock).not.toHaveBeenCalled();
    provider.close();
    expect(closeMock).toHaveBeenCalledTimes(1);
  });

  it("reports a compaction partway through a turn with the context before and after it", async () => {
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") return { thread: { id: "thread-compact" } };
      if (method === "turn/start") {
        const n = captured.onNotification!;
        const at = { threadId: "thread-compact", turnId: "turn-compact" };
        n("turn/started", { threadId: "thread-compact", turn: { id: "turn-compact" } });
        n("thread/tokenUsage/updated", {
          ...at,
          tokenUsage: usage({ inputTokens: 380_000 }, { totalTokens: 1_000 }),
        });
        n("item/started", { item: { type: "contextCompaction", id: "compact-1" }, ...at });
        // Codex's own estimate after compacting repeats the total: no request made it.
        n("thread/tokenUsage/updated", {
          ...at,
          tokenUsage: usage({ inputTokens: 0, totalTokens: 19_968 }, { totalTokens: 1_000 }),
        });
        n("item/completed", { item: { type: "contextCompaction", id: "compact-1" }, ...at });
        n("thread/tokenUsage/updated", {
          ...at,
          tokenUsage: usage({ inputTokens: 42_000 }, { totalTokens: 2_000 }),
        });
        n("turn/completed", {
          threadId: "thread-compact",
          turn: { id: "turn-compact", status: "completed" },
        });
      }
      return {};
    });
    const provider = new CodexAppServerProvider();
    const session = await provider.openSession(buildParams());
    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "go on" });
    const messages = await collected;
    await session.close();

    expect(messages.filter((message) => message.type === "model_context_compacted")).toEqual([
      { type: "model_context_compacted", beforeTokens: 380_000, afterTokens: 42_000 },
    ]);
    expect(messages.at(-1)).toMatchObject({ type: "result" });
  });

  it("reports a compaction no model request followed before the turn's result", async () => {
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") return { thread: { id: "thread-compact" } };
      if (method === "turn/start") {
        const n = captured.onNotification!;
        const at = { threadId: "thread-compact", turnId: "turn-compact" };
        n("turn/started", { threadId: "thread-compact", turn: { id: "turn-compact" } });
        n("thread/tokenUsage/updated", { ...at, tokenUsage: usage({ inputTokens: 380_000 }) });
        n("item/completed", { item: { type: "contextCompaction", id: "compact-1" }, ...at });
        n("turn/completed", {
          threadId: "thread-compact",
          turn: { id: "turn-compact", status: "completed" },
        });
      }
      return {};
    });
    const provider = new CodexAppServerProvider();
    const session = await provider.openSession(buildParams());
    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "go on" });
    const messages = await collected;
    await session.close();

    expect(messages.slice(-2)).toEqual([
      { type: "model_context_compacted", beforeTokens: 380_000 },
      expect.objectContaining({ type: "result" }),
    ]);
  });

  /** A resumed thread whose compaction runs until `end`, or an interrupt, ends it. */
  async function compactingSession() {
    const at = { threadId: "thread-compact", turnId: "turn-compact" };
    const end = (status: string) =>
      captured.onNotification!("turn/completed", {
        threadId: at.threadId,
        turn: { id: at.turnId, status },
      });
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/resume") return { thread: { id: "thread-compact" } };
      if (method === "thread/compact/start") {
        captured.onNotification!("turn/started", {
          threadId: at.threadId,
          turn: { id: at.turnId },
        });
      }
      if (method === "turn/interrupt") end("interrupted");
      return {};
    });
    const session = await new CodexAppServerProvider().openSession(
      buildParams({ thread: { kind: "resume", modelThreadId: "thread-compact" } }),
    );
    const collected = collectUntilTerminal(session);
    await session.compact?.();
    await expect
      .poll(() => requestMock.mock.calls.map(([method]) => method))
      .toContain("thread/compact/start");
    return { at, collected, end, session };
  }

  it("compacts a thread on request, with what the compaction used and no context size", async () => {
    const { at, collected, end, session } = await compactingSession();
    captured.onNotification!("thread/tokenUsage/updated", {
      ...at,
      tokenUsage: usage({ inputTokens: 250_000, outputTokens: 3_000 }),
    });
    captured.onNotification!("item/completed", {
      item: { type: "contextCompaction", id: "compact-1" },
      ...at,
    });
    end("completed");
    const messages = await collected;
    await session.close();

    expect(
      requestMock.mock.calls.find(([method]) => method === "thread/compact/start")?.[1],
    ).toEqual({ threadId: "thread-compact" });
    expect(messages.slice(-2)).toEqual([
      { type: "model_context_compacted", beforeTokens: 250_000 },
      expect.objectContaining({ type: "result" }),
    ]);
    const { accounting } = messages.at(-1) as {
      accounting?: { context?: unknown; usage?: { outputTokens?: number } };
    };
    expect(accounting?.context).toBeUndefined();
    expect(accounting?.usage?.outputTokens).toBe(3_000);
  });

  it("stops a compaction it is told to interrupt", async () => {
    const { collected, session } = await compactingSession();
    await session.interrupt("a turn came");
    const messages = await collected;
    await session.close();

    expect(messages.map((message) => message.type)).toEqual(["model_turn_started", "result"]);
  });

  it.each([
    ["subscription", 60],
    ["api_credential", 30],
    ["rome_credits", 30],
    [undefined, undefined],
  ] as const)("says a prompt cache on login %s lasts %s minutes", async (login, minutes) => {
    requestMock.mockResolvedValue({ thread: { id: "thread-cache" } });
    const session = await new CodexAppServerProvider({ loginKind: () => login }).openSession(
      buildParams(),
    );
    expect(session.promptCacheMinutes).toBe(minutes);
    await session.close();
  });

  it("compacts a thread at the limit Rome sets for its login, and leaves Codex's own when it sets none", async () => {
    const compaction = { subscription: 400_000, apiPriced: 250_000 };
    let loginKind: ModelLoginKind | undefined = "subscription";
    await new CodexAppServerProvider({ compaction, loginKind: () => loginKind }).openSession(
      buildParams(),
    );
    expect(threadRequest("thread/start")!.config).toMatchObject({
      model_auto_compact_token_limit: 400_000,
    });

    // Per-token billing keeps the thread under the long-context rate.
    for (const kind of ["api_credential", "rome_credits"] as const) {
      requestMock.mockClear();
      loginKind = kind;
      await new CodexAppServerProvider({ compaction, loginKind: () => loginKind }).openSession(
        buildParams(),
      );
      expect(threadRequest("thread/start")!.config).toMatchObject({
        model_auto_compact_token_limit: 250_000,
      });
    }

    requestMock.mockClear();
    await new CodexAppServerProvider().openSession(buildParams());
    expect(threadRequest("thread/start")!.config).not.toHaveProperty(
      "model_auto_compact_token_limit",
    );
  });

  it("widens GPT-6.3 Astra's window on a subscription so it compacts at the limit", () => {
    const limits = { subscription: 400_000, apiPriced: 250_000 };
    // 90% of Codex's 272K window would compact Astra at 244.8K.
    expect(codexCompactionConfig("gpt-6.3-astra", "subscription", limits)).toEqual({
      model_auto_compact_token_limit: 400_000,
      model_context_window: 450_000,
    });
    // A login Rome has not read yet may be an API credential, read without a restart.
    expect(codexCompactionConfig("gpt-6.3-astra", undefined, limits)).toEqual({
      model_auto_compact_token_limit: 250_000,
    });
    expect(codexCompactionConfig("gpt-6.3-astra", "api_credential", limits)).toEqual({
      model_auto_compact_token_limit: 250_000,
    });
    // Sol's 500K window already reaches 400K, and Astra's window stops at its maximum.
    expect(codexCompactionConfig("gpt-6.2-sol", "subscription", limits)).toEqual({
      model_auto_compact_token_limit: 400_000,
    });
    expect(
      codexCompactionConfig("gpt-6.3-astra", "subscription", {
        ...limits,
        subscription: 1_000_000,
      }),
    ).toEqual({ model_auto_compact_token_limit: 1_000_000, model_context_window: 872_000 });
  });

  it.each([
    "execute_action",
    undefined,
  ])("omits inline images from an unretained dynamic completion (tool: %s)", async (tool) => {
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") return { thread: { id: "thread" } };
      if (method === "turn/start") {
        const notify = captured.onNotification!;
        const at = { threadId: "thread", turnId: "turn" };
        notify("turn/started", { ...at, turn: { id: "turn" } });
        notify("item/completed", {
          ...at,
          item: {
            id: "call",
            type: "dynamicToolCall",
            ...(tool && { tool }),
            contentItems: [
              { type: "inputText", text: "window" },
              { type: "inputImage", imageUrl: "data:image/png;base64,AA==" },
            ],
          },
        });
        notify("turn/completed", { ...at, turn: { id: "turn", status: "completed" } });
      }
      return {};
    });
    const session = await new CodexAppServerProvider().openSession(buildParams());
    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "continue" });
    const trace = await collected;
    expect(JSON.stringify(trace)).not.toContain("AA==");
    expect(trace).toContainEqual(
      expect.objectContaining({
        type: "tool_result",
        output: [
          { type: "inputText", text: "window" },
          { type: "text", text: "[image omitted]" },
        ],
      }),
    );
    await session.close();
  });

  it("preserves send_message image attachments and external MCP image previews in the trace", async () => {
    const input = {
      action_name: "system:send_message",
      json_args: {
        attachments: [{ type: "image", source: "/workspace/plot.png", caption: "Plot" }],
      },
    };
    const preview = { content: [{ type: "image", mimeType: "image/png", data: "AA==" }] };
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") return { thread: { id: "thread" } };
      if (method === "turn/start") {
        const notify = captured.onNotification!;
        const at = { threadId: "thread", turnId: "turn" };
        notify("turn/started", { ...at, turn: { id: "turn" } });
        notify("item/started", {
          ...at,
          item: { id: "send", type: "dynamicToolCall", tool: "execute_action", arguments: input },
        });
        notify("item/completed", {
          ...at,
          item: {
            id: "preview",
            type: "mcpToolCall",
            server: "gallery",
            tool: "preview",
            result: preview,
          },
        });
        notify("turn/completed", { ...at, turn: { id: "turn", status: "completed" } });
      }
      return {};
    });
    const session = await new CodexAppServerProvider().openSession(buildParams());
    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "continue" });
    const messages = await collected;
    await session.close();
    expect(messages).toContainEqual(
      expect.objectContaining({ type: "tool_use", id: "send", input }),
    );
    expect(messages).toContainEqual(
      expect.objectContaining({ type: "tool_result", toolUseId: "preview", output: preview }),
    );
  });

  it("maps dynamic tool results into app-server responses and Rome tool traces", async () => {
    let dynamicResponse: unknown;
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") return { thread: { id: "thread-ask" } };
      if (method === "turn/start") {
        const n = captured.onNotification!;
        n("turn/started", { threadId: "thread-ask", turn: { id: "turn-ask" } });
        n("item/started", {
          item: {
            type: "dynamicToolCall",
            id: "call-ask",
            tool: "ask_question",
            arguments: {
              questions: [{ id: "city", question: "Which city?", type: "text" }],
            },
          },
          threadId: "thread-ask",
          turnId: "turn-ask",
        });
        dynamicResponse = await captured.onServerRequest?.("item/tool/call", {
          threadId: "thread-ask",
          turnId: "turn-ask",
          callId: "call-ask",
          namespace: null,
          tool: "ask_question",
          arguments: {
            questions: [{ id: "city", question: "Which city?", type: "text" }],
          },
        });
        n("item/completed", {
          item: {
            type: "dynamicToolCall",
            id: "call-ask",
            tool: "ask_question",
            arguments: {},
          },
          threadId: "thread-ask",
          turnId: "turn-ask",
        });
        n("turn/completed", {
          threadId: "thread-ask",
          turn: { id: "turn-ask", status: "completed" },
        });
      }
      return {};
    });
    const provider = new CodexAppServerProvider();
    const session = await provider.openSession(buildParams({ tools: { widgetsShow: true } }));
    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "ask" });
    const messages = await collected;

    expect(dynamicResponse).toMatchObject({ success: true });
    const result = messages.find((message) => message.type === "tool_result") as
      | { output?: { content?: Array<{ text?: string }> } }
      | undefined;
    const payload = JSON.parse(result?.output?.content?.[0]?.text ?? "{}");
    expect(payload).toMatchObject({ pendingInteraction: true });
    await session.close();
  });

  it.each([
    "ephemeral",
    "kept",
  ] as const)("materializes a Rome %s branch and resumes it on the shared app-server", async (lifetime) => {
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "source-thread" } });
      }
      if (method === "thread/fork") {
        // app-server emits this on the source client; it must not replace the
        // source session's model thread identity.
        captured.onNotification?.("thread/started", { thread: { id: "fork-thread" } });
        return { thread: { id: "fork-thread" } };
      }
      return {};
    });

    const provider = new CodexAppServerProvider();
    const source = await provider.openSession(buildParams({ config: { builtinTools: ["Bash"] } }));
    // A turn writes the source's thread, so the source names it.
    await completeSourceTurn(source);
    const forkSession = await provider.openSession(buildToollessBranchParams(lifetime));

    expect(requestMock).toHaveBeenCalledWith(
      "thread/fork",
      expect.objectContaining({
        threadId: "source-thread",
        model: "gpt-5.4",
        cwd: null,
        sandbox: "read-only",
        approvalPolicy: "never",
        baseInstructions: expect.stringContaining("<rome_isolated_fork>"),
        ephemeral: false,
        excludeTurns: true,
      }),
    );
    expect(threadRequest("thread/fork")?.baseInstructions).toMatch(
      /^system\n\n<rome_attribution>[\s\S]*<\/rome_attribution>\n\n<rome_isolated_fork>/,
    );
    const forkCall = requestMock.mock.calls.find((call) => call[0] === "thread/fork");
    expect(forkCall?.[1]).not.toHaveProperty("dynamicTools");
    expect(forkCall?.[1]).not.toHaveProperty("historyMode");
    expect(source.modelThreadId).toBe("source-thread");
    expect(forkSession.modelThreadId).toBe("fork-thread");
    expect(requestMock).toHaveBeenCalledWith(
      "thread/resume",
      expect.objectContaining({ threadId: "fork-thread" }),
    );

    await forkSession.close();
    await source.close();
  });

  it("drops the imagegen skill with the image tool in an isolated fork of an image agent", async () => {
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "source-thread" } });
      }
      if (method === "thread/fork") return { thread: { id: "fork-thread" } };
      return {};
    });
    const provider = new CodexAppServerProvider();
    const source = await provider.openSession(
      buildParams({ config: { builtinTools: ["ImageGeneration"] } }),
    );
    const forkSession = await provider.openSession(buildToollessBranchParams("ephemeral"));

    expect(threadRequest("thread/fork")?.config).toMatchObject({
      "features.image_generation": false,
      "skills.bundled.enabled": false,
    });

    await forkSession.close();
    await source.close();
  });

  it("refuses a tool a resumed thread opened with no tools calls, as a handoff turn does", async () => {
    let dynamicResponse: unknown;
    requestMock.mockImplementation(async (method: string, requestParams: unknown) => {
      if (method === "thread/resume") {
        return { thread: { id: "retired-thread", historyMode: "paginated" } };
      }
      if (method === "turn/start") {
        const payload = requestParams as { threadId: string };
        const n = captured.onNotification!;
        n("turn/started", { threadId: payload.threadId, turn: { id: "handoff-turn" } });
        // The retired thread was opened with the Concierge's tools.
        dynamicResponse = await captured.onServerRequest?.("item/tool/call", {
          threadId: payload.threadId,
          turnId: "handoff-turn",
          callId: "call-say",
          namespace: null,
          tool: "say",
          arguments: { text: "hello guardian" },
        });
        n("item/completed", {
          item: { type: "agentMessage", id: "m1", text: "- Agreed: x", phase: "final_answer" },
          threadId: payload.threadId,
          turnId: "handoff-turn",
          completedAtMs: 0,
        });
        n("turn/completed", {
          threadId: payload.threadId,
          turn: { id: "handoff-turn", status: "completed" },
        });
      }
      return {};
    });

    const provider = new CodexAppServerProvider();
    const session = await provider.openSession({
      ...buildParams(),
      tools: NO_ROME_TOOLS,
      thread: { kind: "resume", modelThreadId: "retired-thread" },
    });
    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "<handoff_request>" });
    const result = (await collected).find((m) => m.type === "result");

    expect(dynamicResponse).toMatchObject({ success: false });
    expect(result).toMatchObject({ content: "- Agreed: x" });
    await session.close();
  });

  it("answers a resumed thread's call by a tool's former name and traces it by its name now", async () => {
    let dynamicResponse: unknown;
    requestMock.mockImplementation(async (method: string, requestParams: unknown) => {
      if (method === "thread/resume") {
        return { thread: { id: "old-thread", historyMode: "paginated" } };
      }
      if (method === "turn/start") {
        const payload = requestParams as { threadId: string };
        const n = captured.onNotification!;
        n("turn/started", { threadId: payload.threadId, turn: { id: "old-turn" } });
        // The thread's catalog is the one it started with, under the old name.
        const item = {
          type: "dynamicToolCall",
          id: "call-old",
          tool: "connect_old",
          arguments: {},
        };
        n("item/started", { item, threadId: payload.threadId, turnId: "old-turn" });
        dynamicResponse = await captured.onServerRequest?.("item/tool/call", {
          threadId: payload.threadId,
          turnId: "old-turn",
          callId: "call-old",
          namespace: null,
          tool: "connect_old",
          arguments: {},
        });
        n("item/completed", { item, threadId: payload.threadId, turnId: "old-turn" });
        n("turn/completed", {
          threadId: payload.threadId,
          turn: { id: "old-turn", status: "completed" },
        });
      }
      return {};
    });
    const handler = rs.fn(async () => ({ content: [{ type: "text" as const, text: "card" }] }));
    const renamed = {
      name: "connect_new",
      formerNames: ["connect_old"],
      description: "Shows a card.",
      inputSchema: { type: "object", properties: {} },
      handler,
    };

    const provider = new CodexAppServerProvider();
    const session = await provider.openSession({
      ...buildParams({ tools: { sessionTools: [renamed] } }),
      thread: { kind: "resume", modelThreadId: "old-thread" },
    });
    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "connect" });
    const messages = await collected;

    expect(dynamicResponse).toMatchObject({ success: true });
    expect(handler).toHaveBeenCalledTimes(1);
    const traced = messages
      .filter((m) => m.type === "tool_use" || m.type === "tool_result")
      .map((m) => (m as { tool?: string }).tool);
    expect(traced).toEqual(["connect_new", "connect_new"]);
    await session.close();
  });

  it("fails closed when an isolated native fork calls a tool inherited from its source", async () => {
    const sourceExecuteSubagent = rs.fn(async () => "source result");
    let dynamicResponse: unknown;
    requestMock.mockImplementation(async (method: string, requestParams: unknown) => {
      if (method === "thread/start") {
        return { thread: { id: "source-thread", historyMode: "paginated" } };
      }
      if (method === "thread/fork") {
        return { thread: { id: "isolated-child", historyMode: "paginated" } };
      }
      if (method === "turn/start") {
        const payload = requestParams as { threadId: string };
        const n = captured.onNotification!;
        n("turn/started", {
          threadId: payload.threadId,
          turn: { id: "isolated-turn" },
        });
        dynamicResponse = await captured.onServerRequest?.("item/tool/call", {
          threadId: payload.threadId,
          turnId: "isolated-turn",
          callId: "call-source-tool",
          namespace: null,
          tool: subagentToolName("source_researcher"),
          arguments: { prompt: "inspect" },
        });
        n("turn/completed", {
          threadId: payload.threadId,
          turn: { id: "isolated-turn", status: "completed" },
        });
      }
      return {};
    });

    const provider = new CodexAppServerProvider();
    const source = await provider.openSession(
      buildParams({
        tools: {
          subagents: [{ name: "source_researcher", description: "Research for the source" }],
          executeSubagent: sourceExecuteSubagent,
        },
      }),
    );
    const forkSession = await provider.openSession(buildToollessBranchParams("ephemeral"));
    const collected = collectUntilTerminal(forkSession);
    await forkSession.sendUserInput({ text: "try the inherited tool" });
    await collected;

    expect(dynamicResponse).toEqual({
      contentItems: [
        {
          type: "inputText",
          text: `Dynamic tool is disabled in this fork: ${subagentToolName("source_researcher")}`,
        },
      ],
      success: false,
    });
    expect(requestMock).toHaveBeenCalledWith(
      "thread/fork",
      expect.objectContaining({
        sandbox: "read-only",
        baseInstructions: expect.stringContaining("Do not invoke any tool"),
      }),
    );
    expect(requestMock).toHaveBeenCalledWith(
      "thread/resume",
      expect.objectContaining({
        threadId: "isolated-child",
        sandbox: "read-only",
        baseInstructions: expect.stringContaining("Do not invoke any tool"),
      }),
    );
    expect(switchedOff(threadRequest("thread/fork")!.config)).toEqual(CODEX_TOOLS_OFF);
    expect(switchedOff(threadRequest("thread/resume")!.config)).toEqual(CODEX_TOOLS_OFF);
    expect(sourceExecuteSubagent).not.toHaveBeenCalled();
    // The isolated fork disables its inherited catalog on purpose, so the
    // mismatch is logged at debug, not as a catalog defect.
    expect(logMock.warn).not.toHaveBeenCalledWith(
      "codex native fork dynamic tool catalogs differ",
      expect.anything(),
    );
    expect(logMock.debug).toHaveBeenCalledWith(
      "codex isolated fork disabled inherited dynamic tools",
      {
        disabledInheritedToolNames: expect.arrayContaining([subagentToolName("source_researcher")]),
      },
    );

    await forkSession.close();
    await source.close();
  });

  it("warns when an exact native fork's dynamic tool catalog differs from its source", async () => {
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        return { thread: { id: "source-thread", historyMode: "paginated" } };
      }
      if (method === "thread/fork") {
        return { thread: { id: "exact-child", historyMode: "paginated" } };
      }
      return {};
    });

    const provider = new CodexAppServerProvider();
    const source = await provider.openSession(
      buildParams({
        tools: {
          subagents: [{ name: "source_researcher", description: "Research for the source" }],
        },
      }),
    );
    // A model change sends the exact fork down the native thread/fork path.
    const forkSession = await provider.openSession(
      buildBranchParams(
        {},
        {
          config: {
            model: "gpt-5.4-mini",
          },
          tools: {
            subagents: [{ name: "fork_reviewer", description: "Review for the fork" }],
          },
        },
      ),
    );

    expect(requestMock).toHaveBeenCalledWith(
      "thread/fork",
      expect.objectContaining({ threadId: "source-thread" }),
    );
    expect(logMock.warn).toHaveBeenCalledWith("codex native fork dynamic tool catalogs differ", {
      isolated: false,
      disabledInheritedToolNames: [subagentToolName("source_researcher")],
      droppedConfiguredToolNames: [subagentToolName("fork_reviewer")],
    });
    expect(logMock.debug).not.toHaveBeenCalledWith(
      "codex isolated fork disabled inherited dynamic tools",
      expect.anything(),
    );

    await forkSession.close();
    await source.close();
  });

  it("materializes an exact fork at the selected historical provider turn", async () => {
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "source-thread" } });
      }
      if (method === "thread/fork") {
        return { thread: { id: "historical-fork-thread" } };
      }
      return {};
    });

    const provider = new CodexAppServerProvider();
    const source = await provider.openSession(buildParams());
    const forkSession = await provider.openSession(
      buildBranchParams(
        { checkpointId: "provider-turn-t2" },
        { config: { builtinTools: ["Bash"] } },
      ),
    );

    expect(requestMock).toHaveBeenCalledWith(
      "thread/fork",
      expect.objectContaining({
        threadId: "source-thread",
        model: "gpt-5.4",
        cwd: null,
        sandbox: "danger-full-access",
        approvalPolicy: "never",
        baseInstructions: expect.stringMatching(/^system\n\n<rome_attribution>/),
        ephemeral: false,
        lastTurnId: "provider-turn-t2",
      }),
    );
    const forkCall = requestMock.mock.calls.find((call) => call[0] === "thread/fork");
    expect(forkCall?.[1]).not.toHaveProperty("dynamicTools");
    expect(forkCall?.[1]).not.toHaveProperty("historyMode");
    expect(requestMock).not.toHaveBeenCalledWith("thread/revert", expect.anything());
    expect(forkSession.modelThreadId).toBe("historical-fork-thread");

    await forkSession.close();
    await source.close();
  });

  it("forks natively at a checkpoint a failed turn has moved past", async () => {
    let turns = 0;
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "source-thread" } });
        return { thread: { id: "source-thread", historyMode: "paginated" } };
      }
      if (method === "turn/start") {
        turns += 1;
        const id = `turn-${turns}`;
        captured.onNotification!("turn/completed", {
          threadId: "source-thread",
          turn:
            turns === 1
              ? { id, status: "completed" }
              : { id, status: "failed", error: { message: "upstream failed" } },
        });
        return { turn: { id } };
      }
      if (method === "thread/fork") return { thread: { id: "fork-thread" } };
      return {};
    });

    const provider = new CodexAppServerProvider();
    const source = await provider.openSession(buildParams());
    for (const text of ["first", "second"]) {
      const collected = collectUntilTerminal(source);
      await source.sendUserInput({ text });
      await collected;
    }
    const forkSession = await provider.openSession(
      buildBranchParams({ lifetime: "ephemeral", checkpointId: "turn-1" }),
    );

    expect(requestMock).toHaveBeenCalledWith(
      "thread/fork",
      expect.objectContaining({ threadId: "source-thread", lastTurnId: "turn-1" }),
    );
    expect(requestMock).not.toHaveBeenCalledWith("thread/revert", expect.anything());

    await forkSession.close();
    await source.close();
  });

  it("never borrows the source thread for a fork that must survive its turn", async () => {
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "source-thread" } });
      }
      if (method === "thread/fork") {
        return { thread: { id: "continuable-fork-thread" } };
      }
      return {};
    });

    const provider = new CodexAppServerProvider();
    const source = await provider.openSession(buildParams());
    // Same model, prompt and cwd, branching at the current head: exactly the
    // shape that borrows today. A "thread" fork has to decline that, because a
    // borrowed turn is reverted out of the source and leaves nothing to
    // resume — and reports the source's own thread id.
    const forkSession = await provider.openSession(buildBranchParams({ lifetime: "kept" }));

    expect(requestMock).toHaveBeenCalledWith(
      "thread/fork",
      expect.objectContaining({ threadId: "source-thread", ephemeral: false }),
    );
    expect(requestMock).not.toHaveBeenCalledWith("thread/revert", expect.anything());
    expect(forkSession.modelThreadId).toBe("continuable-fork-thread");

    await forkSession.close();
    await source.close();
  });

  it("uses a native fork when a resumed source still has legacy history", async () => {
    requestMock.mockImplementation(async (method: string, requestParams: unknown) => {
      if (method === "thread/resume") {
        const threadId = (requestParams as { threadId: string }).threadId;
        return {
          thread: {
            id: threadId,
            historyMode: threadId === "legacy-source" ? "legacy" : "paginated",
          },
        };
      }
      if (method === "thread/fork") {
        return { thread: { id: "legacy-child", historyMode: "paginated" } };
      }
      return {};
    });

    const provider = new CodexAppServerProvider();
    const source = await provider.openSession(
      buildParams({
        thread: { kind: "resume", modelThreadId: "legacy-source" },
      }),
    );
    const forkSession = await provider.openSession(
      buildBranchParams({ lifetime: "ephemeral", modelThreadId: "legacy-source" }),
    );

    expect(requestMock).toHaveBeenCalledWith(
      "thread/fork",
      expect.objectContaining({ threadId: "legacy-source" }),
    );
    expect(requestMock).not.toHaveBeenCalledWith("thread/revert", expect.anything());
    expect(forkSession.modelThreadId).toBe("legacy-child");

    await forkSession.close();
    await source.close();
  });

  it("retries a same-model exact fork revert at its stable turn boundary", async () => {
    let revertAttempts = 0;
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "source-thread" } });
      }
      if (method === "turn/start") {
        const n = captured.onNotification!;
        n("turn/started", { threadId: "source-thread", turn: { id: "hidden-fork-turn" } });
        n("item/completed", {
          item: { type: "agentMessage", id: "m1", text: "fork answer", phase: "final_answer" },
          threadId: "source-thread",
          turnId: "hidden-fork-turn",
          completedAtMs: 0,
        });
        n("thread/tokenUsage/updated", {
          threadId: "source-thread",
          turnId: "hidden-fork-turn",
          tokenUsage: usage({ inputTokens: 100, cachedInputTokens: 90 }),
        });
        n("turn/completed", {
          threadId: "source-thread",
          turn: { id: "hidden-fork-turn", status: "completed" },
        });
      }
      if (method === "thread/revert" && ++revertAttempts === 1) {
        throw new Error("pre-mutation shutdown timeout");
      }
      return {};
    });

    const provider = new CodexAppServerProvider();
    const source = await provider.openSession(buildParams());
    await completeSourceTurn(source);
    const forkSession = await provider.openSession(buildBranchParams({ lifetime: "ephemeral" }));
    const collected = collectUntilTerminal(forkSession);
    await forkSession.sendUserInput({ text: "feedback" });
    const msgs = await collected;

    expect(requestMock).not.toHaveBeenCalledWith("thread/fork", expect.anything());
    expect(requestMock).toHaveBeenCalledWith(
      "turn/start",
      expect.objectContaining({ threadId: "source-thread" }),
    );
    expect(requestMock).toHaveBeenCalledWith("thread/revert", {
      threadId: "source-thread",
      beforeTurnId: "hidden-fork-turn",
    });
    expect(revertAttempts).toBe(2);
    expect(forkSession.modelThreadId).toBe("source-thread");
    expect(source.modelThreadId).toBe("source-thread");
    expect(msgs.find((m) => m.type === "result")).toMatchObject({
      content: "fork answer",
      accounting: { usage: { inputTokens: 10, cacheReadTokens: 90 } },
    });

    await forkSession.close();
    await source.close();
  });

  it("accepts an already-absent exact-fork revert boundary as clean", async () => {
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "source-thread" } });
      }
      if (method === "turn/start") {
        const n = captured.onNotification!;
        n("turn/started", { threadId: "source-thread", turn: { id: "missing-fork-turn" } });
        n("item/completed", {
          item: { type: "agentMessage", id: "m1", text: "fork answer", phase: "final_answer" },
          threadId: "source-thread",
          turnId: "missing-fork-turn",
          completedAtMs: 0,
        });
        n("turn/completed", {
          threadId: "source-thread",
          turn: { id: "missing-fork-turn", status: "completed" },
        });
      }
      if (method === "thread/revert") {
        throw new Error("turn not found: missing-fork-turn");
      }
      return {};
    });

    const provider = new CodexAppServerProvider();
    const source = await provider.openSession(buildParams());
    await completeSourceTurn(source);
    const forkSession = await provider.openSession(buildBranchParams({ lifetime: "ephemeral" }));
    const collected = collectUntilTerminal(forkSession);
    await forkSession.sendUserInput({ text: "feedback" });

    expect((await collected).find((message) => message.type === "result")).toMatchObject({
      content: "fork answer",
    });
    expect(requestMock.mock.calls.filter((call) => call[0] === "thread/revert")).toHaveLength(1);
    const next = await provider.openSession(buildBranchParams());
    await next.close();

    await forkSession.close();
    await source.close();
  });

  it("routes dynamic subagent calls in a borrowed exact fork to the fork executor", async () => {
    const sourceExecuteSubagent = rs.fn(async () => "source result");
    const forkExecuteSubagent = rs.fn(async () => ({
      status: "completed",
      sessionId: "fork-child-session",
      turnId: "fork-child-turn",
      output: "fork result",
    }));
    const subagents = [{ name: "researcher", description: "Research a topic" }];

    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "source-thread" } });
      }
      if (method === "turn/start") {
        const n = captured.onNotification!;
        n("turn/started", { threadId: "source-thread", turn: { id: "fork-turn" } });
        n("item/started", {
          item: {
            type: "dynamicToolCall",
            id: "call-fork-subagent",
            tool: subagentToolName("researcher"),
            arguments: { prompt: "inspect the fork" },
          },
          threadId: "source-thread",
          turnId: "fork-turn",
        });
        await captured.onServerRequest?.("item/tool/call", {
          threadId: "source-thread",
          turnId: "fork-turn",
          callId: "call-fork-subagent",
          namespace: null,
          tool: subagentToolName("researcher"),
          arguments: { prompt: "inspect the fork" },
        });
        n("item/completed", {
          item: {
            type: "dynamicToolCall",
            id: "call-fork-subagent",
            tool: subagentToolName("researcher"),
            arguments: { prompt: "inspect the fork" },
          },
          threadId: "source-thread",
          turnId: "fork-turn",
        });
        n("turn/completed", {
          threadId: "source-thread",
          turn: { id: "fork-turn", status: "completed" },
        });
      }
      return {};
    });

    const provider = new CodexAppServerProvider();
    const source = await provider.openSession(
      buildParams({
        thread: { kind: "new" },
        tools: {
          subagents,
          executeSubagent: sourceExecuteSubagent,
        },
      }),
    );
    await completeSourceTurn(source);
    const forkSession = await provider.openSession(
      buildBranchParams(
        { lifetime: "ephemeral" },
        { tools: { subagents, executeSubagent: forkExecuteSubagent } },
      ),
    );
    const collected = collectUntilTerminal(forkSession);
    await forkSession.sendUserInput({ text: "feedback" });
    await collected;

    expect(forkExecuteSubagent).toHaveBeenCalledWith(
      "researcher",
      { prompt: "inspect the fork" },
      { toolUseId: "call-fork-subagent" },
    );
    expect(sourceExecuteSubagent).not.toHaveBeenCalled();

    await forkSession.close();
    await source.close();
  });

  it("settles an in-flight turn when the app-server exits after acking turn/start", async () => {
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "thr-1" } });
      }
      if (method === "turn/start") {
        // turn/start is acknowledged, then the process dies before
        // turn/completed ever arrives.
        captured.onNotification?.("turn/started", { threadId: "thr-1", turn: { id: "turn-1" } });
        captured.onExit?.(new Error("codex app-server exited (code 1)"));
      }
      return {};
    });

    const provider = new CodexAppServerProvider();
    const session = await provider.openSession(buildParams());
    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "hi" });
    const msgs = await collected;

    expect(msgs.find((m) => m.type === "error")).toMatchObject({
      type: "error",
      error: "Codex stopped before the turn finished: codex app-server exited (code 1)",
    });
    // The settled turn released the coordinator, so shutdown does not hang.
    await session.close();
  });

  it("keeps a model error that arrived before the app-server exited", async () => {
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "thr-1" } });
      }
      if (method === "turn/start") {
        captured.onNotification?.("turn/started", { threadId: "thr-1", turn: { id: "turn-1" } });
        captured.onNotification?.("error", {
          threadId: "thr-1",
          turnId: "turn-1",
          error: { message: "upstream failed" },
          willRetry: false,
        });
        captured.onExit?.(new Error("codex app-server exited (code 1)"));
      }
      return {};
    });

    const provider = new CodexAppServerProvider();
    const session = await provider.openSession(buildParams());
    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "hi" });

    expect((await collected).find((m) => m.type === "error")).toMatchObject({
      error: "upstream failed",
    });
    await session.close();
  });

  it("says Rome is shutting down when the provider closes before turn/start returns", async () => {
    let provider!: CodexAppServerProvider;
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "thr-1" } });
      }
      if (method === "turn/start") {
        provider.close();
        // The real client rejects its pending requests when it closes.
        throw new Error("app-server client closed");
      }
      return {};
    });

    provider = new CodexAppServerProvider();
    const session = await provider.openSession(buildParams());
    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "hi" });

    expect((await collected).find((m) => m.type === "error")).toMatchObject({
      error: "Codex stopped before the turn finished: Rome is shutting down",
    });
    await session.close();
  });

  it("names the login change when Codex restarts before turn/start returns", async () => {
    const appServerManager = new CodexAppServerManager();
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") return { thread: { id: "thr-1" } };
      if (method === "turn/start") {
        appServerManager.useLogin(ROME_CREDITS);
        throw new Error("app-server client closed");
      }
      return {};
    });
    const provider = new CodexAppServerProvider({ appServerManager });
    try {
      const session = await provider.openSession(buildParams());
      const collected = collectUntilTerminal(session);
      await session.sendUserInput({ text: "hi" });

      const error = (await collected).find((m) => m.type === "error");
      expect(error).toMatchObject({
        error: "Codex stopped before the turn finished: the model login changed",
      });
      expect(error).not.toHaveProperty("code");
      await session.close();
    } finally {
      appServerManager.close();
    }
  });

  it("says Rome is shutting down when the provider closes during a turn", async () => {
    let provider!: CodexAppServerProvider;
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "thr-1" } });
      }
      if (method === "turn/start") {
        captured.onNotification?.("turn/started", { threadId: "thr-1", turn: { id: "turn-1" } });
        provider.close();
      }
      return {};
    });

    provider = new CodexAppServerProvider();
    const session = await provider.openSession(buildParams());
    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "hi" });

    expect((await collected).find((m) => m.type === "error")).toMatchObject({
      error: "Codex stopped before the turn finished: Rome is shutting down",
    });
    await session.close();
  });

  it("fails a queued turn instead of starting it after the login changes", async () => {
    const previousOrigin = process.env.PANTHEON_BASE_ORIGIN;
    process.env.PANTHEON_BASE_ORIGIN = "https://rome.example";
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") return { thread: { id: "thread-login" } };
      if (method === "turn/start") {
        captured.onNotification?.("turn/started", {
          threadId: "thread-login",
          turn: { id: "turn-1" },
        });
      }
      return {};
    });
    const appServerManager = new CodexAppServerManager();
    const provider = new CodexAppServerProvider({ appServerManager });
    try {
      const session = await provider.openSession(buildParams());
      const first = collectUntilTerminal(session);
      await session.sendUserInput({ text: "first" });
      await rs.waitFor(() => {
        expect(requestMock.mock.calls.filter((call) => call[0] === "turn/start")).toHaveLength(1);
      });
      // Queued behind the active turn while ChatGPT is still the login.
      await session.sendUserInput({ text: "second" });

      appServerManager.useLogin(ROME_CREDITS);
      expect(await first).toEqual([
        { type: "model_turn_started", modelTurnId: "turn-1" },
        expect.objectContaining({
          type: "error",
          error: "Codex stopped before the turn finished: the model login changed",
        }),
      ]);
      expect(await collectUntilTerminal(session)).toEqual([
        expect.objectContaining({
          type: "error",
          error: "Model login changed while preparing this turn; please retry.",
          code: "transient",
        }),
      ]);
      expect(requestMock.mock.calls.filter((call) => call[0] === "turn/start")).toHaveLength(1);
      await session.close();
    } finally {
      appServerManager.close();
      if (previousOrigin === undefined) delete process.env.PANTHEON_BASE_ORIGIN;
      else process.env.PANTHEON_BASE_ORIGIN = previousOrigin;
    }
  });

  it("carries a chat on to a new thread when Codex cannot resume its Rome credits thread", async () => {
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/resume") {
        // The shape Codex 0.177.4 sends: the reason is only in `data`, not in the message.
        throw Object.assign(
          new Error(
            "This chat uses model provider \u201crome_credits\u201d, which is no longer configured. Restore this provider\u2019s configuration to continue.",
          ),
          {
            name: "AppServerRpcError",
            code: -32600,
            data: { type: "modelProviderNotConfigured", modelProvider: "rome_credits" },
          },
        );
      }
      return {};
    });
    const session = await new CodexAppServerProvider().openSession(
      buildParams({ thread: { kind: "resume", modelThreadId: "credits-thread" } }),
    );
    expect(session.needsNewThread).toBe(true);
    await session.close();
  });

  it("still surfaces a missing provider that the user configured", async () => {
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/resume") {
        throw Object.assign(new Error("This chat uses model provider \u201cmy_proxy\u201d."), {
          name: "AppServerRpcError",
          code: -32600,
          data: { type: "modelProviderNotConfigured", modelProvider: "my_proxy" },
        });
      }
      return {};
    });
    await expect(
      new CodexAppServerProvider().openSession(
        buildParams({ thread: { kind: "resume", modelThreadId: "credits-thread" } }),
      ),
    ).rejects.toThrow("my_proxy");
  });

  it("still surfaces an unrelated resume error", async () => {
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/resume") throw new Error("no rollout found");
      return {};
    });
    await expect(
      new CodexAppServerProvider().openSession(
        buildParams({ thread: { kind: "resume", modelThreadId: "credits-thread" } }),
      ),
    ).rejects.toThrow("no rollout found");
  });

  it("sends no turn on a thread that belongs to another login", async () => {
    requestMock.mockImplementation(async (method: string) =>
      method === "thread/resume"
        ? { thread: { id: "credits-thread" }, modelProvider: "rome_credits" }
        : {},
    );
    const session = await new CodexAppServerProvider().openSession(
      buildParams({ thread: { kind: "resume", modelThreadId: "credits-thread" } }),
    );
    expect(session.needsNewThread).toBe(true);

    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "hi" });
    expect(await collected).toEqual([
      expect.objectContaining({ type: "error", code: "transient" }),
    ]);
    expect(requestMock).not.toHaveBeenCalledWith("turn/start", expect.anything());
    await session.close();
  });

  it("defers a steer sent while a turn the login change stopped is still ending", async () => {
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") return { thread: { id: "thr-1" } };
      if (method === "turn/start") return { turn: { id: "native-a" } };
      return {};
    });
    const appServerManager = new CodexAppServerManager();
    const provider = new CodexAppServerProvider({ appServerManager });
    try {
      const session = await provider.openSession(buildParams());
      const collected = collectUntilTerminal(session);
      await session.sendUserInput({ text: "first" });
      expect(await session.steerUserInput!({ text: "second" })).toBe("accepted");
      requestMock.mockClear();

      appServerManager.useLogin(ROME_CREDITS);
      expect(await session.steerUserInput!({ text: "third" })).toBe("deferred");
      expect(requestMock).not.toHaveBeenCalledWith("turn/steer", expect.anything());
      await collected;
      await session.close();
    } finally {
      appServerManager.close();
    }
  });

  it("rolls a borrowed turn back on its own thread when the login changes under it", async () => {
    const appServerManager = new CodexAppServerManager();
    const provider = new CodexAppServerProvider({ appServerManager });
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        return { thread: { id: "source-thread", historyMode: "paginated" } };
      }
      if (method !== "turn/start") return {};
      // The login changes once Codex has taken the borrowed turn.
      setTimeout(() => appServerManager.useLogin(ROME_CREDITS));
      return { turn: { id: "fork-turn" } };
    });
    try {
      const source = await provider.openSession(buildParams());
      await completeSourceTurn(source);
      const fork = await provider.openSession(buildBranchParams({ lifetime: "ephemeral" }));
      const collected = collectUntilTerminal(fork);
      await fork.sendUserInput({ text: "feedback" });
      expect((await collected).at(-1)).toMatchObject({ type: "error" });
      await fork.close();

      expect(requestMock).toHaveBeenCalledWith("thread/revert", {
        threadId: "source-thread",
        beforeTurnId: "fork-turn",
      });
      // A native child would replay the old login's reasoning on the new one.
      await expect(provider.openSession(buildBranchParams({ lifetime: "kept" }))).rejects.toThrow(
        "Model login changed",
      );
      expect(requestMock).not.toHaveBeenCalledWith("thread/fork", expect.anything());
      await source.close();
      // The subscription the rollback opened goes with the session.
      expect(requestMock).toHaveBeenLastCalledWith("thread/unsubscribe", {
        threadId: "source-thread",
      });
    } finally {
      appServerManager.close();
    }
  });

  it("lazily resumes an idle thread on a new shared process after exit", async () => {
    let turnNumber = 0;
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") return { thread: { id: "thread-restart" } };
      if (method === "turn/start") {
        turnNumber += 1;
        const n = captured.onNotification!;
        const turnId = `turn-${turnNumber}`;
        n("turn/started", { threadId: "thread-restart", turn: { id: turnId } });
        if (turnNumber === 1) {
          captured.onExit?.(new Error("codex app-server exited (code 137)"));
        } else {
          n("item/completed", {
            item: {
              type: "agentMessage",
              id: "message-after-restart",
              text: "recovered",
              phase: "final_answer",
            },
            threadId: "thread-restart",
            turnId,
            completedAtMs: 0,
          });
          n("turn/completed", {
            threadId: "thread-restart",
            turn: { id: turnId, status: "completed" },
          });
        }
      }
      return {};
    });
    const provider = new CodexAppServerProvider();
    const session = await provider.openSession(buildParams());

    const failed = collectUntilTerminal(session);
    await session.sendUserInput({ text: "first" });
    expect(await failed).toEqual([
      { type: "model_turn_started", modelTurnId: "turn-1" },
      expect.objectContaining({
        type: "error",
        error: "Codex stopped before the turn finished: codex app-server exited (code 137)",
      }),
    ]);

    const recovered = collectUntilTerminal(session);
    await session.sendUserInput({ text: "second" });
    expect((await recovered).find((message) => message.type === "result")).toMatchObject({
      content: "recovered",
    });
    expect(startMock).toHaveBeenCalledTimes(2);
    expect(requestMock.mock.calls.filter((call) => call[0] === "initialize")).toHaveLength(2);
    const resumeCall = requestMock.mock.calls.find((call) => call[0] === "thread/resume");
    expect(resumeCall?.[1]).toMatchObject({ threadId: "thread-restart" });
    expect(resumeCall?.[1]).not.toHaveProperty("dynamicTools");
    expect(resumeCall?.[1]).not.toHaveProperty("historyMode");
    await session.close();
  });

  it("unblocks fork and source shutdown when the app-server dies mid exact-fork turn", async () => {
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "source-thread" } });
      }
      if (method === "turn/start") {
        captured.onNotification?.("turn/started", {
          threadId: "source-thread",
          turn: { id: "fork-turn" },
        });
        captured.onExit?.(new Error("codex app-server exited (code 137)"));
      }
      // The real client rejects post-exit requests immediately instead of
      // leaving them pending (see AppServerClient.request).
      if (method === "thread/revert") throw new Error("codex app-server exited (code 137)");
      return {};
    });

    const provider = new CodexAppServerProvider();
    const source = await provider.openSession(buildParams());
    await completeSourceTurn(source);
    const forkSession = await provider.openSession(buildBranchParams({ lifetime: "ephemeral" }));
    const collected = collectUntilTerminal(forkSession);
    await forkSession.sendUserInput({ text: "feedback" });
    const msgs = await collected;

    expect(msgs.find((m) => m.type === "result")).toBeUndefined();
    expect(msgs.find((m) => m.type === "error")).toMatchObject({
      error: expect.stringContaining("exited"),
    });
    // Neither close hangs on the dead turn.
    await forkSession.close();
    await source.close();
  });

  it("poisons the source session when exact-fork revert fails", async () => {
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "source-thread" } });
      }
      if (method === "turn/start") {
        const n = captured.onNotification!;
        n("turn/started", { threadId: "source-thread", turn: { id: "fork-turn" } });
        n("item/completed", {
          item: { type: "agentMessage", id: "m1", text: "fork answer", phase: "final_answer" },
          threadId: "source-thread",
          turnId: "fork-turn",
          completedAtMs: 0,
        });
        n("thread/tokenUsage/updated", {
          threadId: "source-thread",
          turnId: "fork-turn",
          tokenUsage: usage(),
        });
        n("turn/completed", {
          threadId: "source-thread",
          turn: { id: "fork-turn", status: "completed" },
        });
      }
      if (method === "thread/revert") throw new Error("revert rejected");
      return {};
    });

    const provider = new CodexAppServerProvider();
    const source = await provider.openSession(buildParams());
    await completeSourceTurn(source);
    const sourceEvents = source.events[Symbol.asyncIterator]();
    const forkSession = await provider.openSession(buildBranchParams({ lifetime: "ephemeral" }));
    const collected = collectUntilTerminal(forkSession);
    await forkSession.sendUserInput({ text: "feedback" });
    const msgs = await collected;

    // The stable turn-id boundary makes one retry safe: it can never remove an
    // earlier source turn if the first request already applied the revert.
    expect(requestMock.mock.calls.filter((c) => c[0] === "thread/revert")).toHaveLength(2);
    // The fork never observes success while its turn is still in the source,
    // but its error still carries the usage the turn spent.
    expect(msgs.find((m) => m.type === "result")).toBeUndefined();
    expect(msgs.find((m) => m.type === "error")).toMatchObject({
      error: expect.stringContaining("revert failed"),
      accounting: {
        usage: { inputTokens: 5, outputTokens: 4 },
        stop: { reason: "error", raw: "completed" },
      },
    });
    // The source stream carries the contamination error…
    await expect(sourceEvents.next()).resolves.toMatchObject({
      value: { type: "error", error: expect.stringContaining("revert failed") },
    });
    // …and nothing may resume from the contaminated thread.
    await expect(source.sendUserInput({ text: "next real turn" })).rejects.toThrow(/revert failed/);
    await expect(provider.openSession(buildBranchParams())).rejects.toThrow(/revert failed/);
    expect(requestMock.mock.calls.filter((c) => c[0] === "turn/start")).toHaveLength(1);

    await forkSession.close();
    await source.close();
  });

  it("serializes a native thread/fork behind an in-flight borrowed exact-fork turn", async () => {
    // Deliver turn/completed manually so the borrowed turn stays mid-flight
    // while a native fork tries to snapshot the source thread. Snapshotting
    // then would copy the not-yet-reverted borrowed turn into the child.
    let finishBorrowedTurn!: () => void;
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "source-thread" } });
      }
      if (method === "turn/start") {
        const n = captured.onNotification!;
        n("turn/started", { threadId: "source-thread", turn: { id: "borrowed-turn" } });
        finishBorrowedTurn = () =>
          n("turn/completed", {
            threadId: "source-thread",
            turn: { id: "borrowed-turn", status: "completed" },
          });
      }
      if (method === "thread/fork") {
        captured.onNotification?.("thread/started", { thread: { id: "fork-thread" } });
        return { thread: { id: "fork-thread" } };
      }
      return {};
    });

    const provider = new CodexAppServerProvider();
    const source = await provider.openSession(buildParams());
    await completeSourceTurn(source);
    const exactSession = await provider.openSession(buildBranchParams({ lifetime: "ephemeral" }));
    const exactCollected = collectUntilTerminal(exactSession);
    await exactSession.sendUserInput({ text: "feedback" });
    await rs.waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith("turn/start", expect.anything()),
    );
    expect(
      await source.steerUserInput!({ text: "not for the fork", inputId: "source-input" }),
    ).toBe("deferred");
    await source.interrupt("source-only");
    expect(requestMock).not.toHaveBeenCalledWith("turn/steer", expect.anything());
    expect(requestMock).not.toHaveBeenCalledWith("turn/interrupt", expect.anything());

    // A model-changing fork (e.g. a recap turn on a smaller tier) arrives
    // while the borrowed turn holds the thread.
    const nativeOpen = provider.openSession(
      buildBranchParams({}, { config: { model: "gpt-5.4-mini" } }),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(requestMock).not.toHaveBeenCalledWith("thread/fork", expect.anything());

    finishBorrowedTurn();
    const nativeSession = await nativeOpen;
    await exactCollected;

    // The snapshot only ran after the borrowed turn was reverted.
    const methods = requestMock.mock.calls.map((c) => c[0]);
    expect(methods.indexOf("thread/revert")).toBeGreaterThanOrEqual(0);
    expect(methods.indexOf("thread/fork")).toBeGreaterThan(methods.indexOf("thread/revert"));

    await nativeSession.close();
    await exactSession.close();
    await source.close();
  });

  it("refuses a native fork snapshot opened after a failed exact-fork revert", async () => {
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "source-thread" } });
      }
      if (method === "turn/start") {
        const n = captured.onNotification!;
        n("turn/started", { threadId: "source-thread", turn: { id: "fork-turn" } });
        n("turn/completed", {
          threadId: "source-thread",
          turn: { id: "fork-turn", status: "completed" },
        });
      }
      if (method === "thread/revert") throw new Error("revert rejected");
      return {};
    });

    const provider = new CodexAppServerProvider();
    const source = await provider.openSession(buildParams());
    await completeSourceTurn(source);
    const exactSession = await provider.openSession(buildBranchParams({ lifetime: "ephemeral" }));
    const collected = collectUntilTerminal(exactSession);
    await exactSession.sendUserInput({ text: "feedback" });
    // The source is still clean here, so the branch passes the first check…
    const nativeOpen = provider.openSession(
      buildBranchParams({}, { config: { model: "gpt-5.4-mini" } }),
    );
    await collected;

    // …but it checks again inside the lane: the borrowed turn is now a
    // permanent part of the source history, so no child may snapshot it.
    await expect(nativeOpen).rejects.toThrow(/revert failed/);
    expect(requestMock).not.toHaveBeenCalledWith("thread/fork", expect.anything());

    await exactSession.close();
    await source.close();
  });

  it("leaves login gating to ModelResolver instead of probing again on open", async () => {
    const provider = new CodexAppServerProvider();

    // ModelResolver has already selected this provider from AIToolState. A
    // second CLI status probe here would race that snapshot and duplicate the
    // expensive/error-prone provider checks on every session open.
    getCodexCliStatusMock.mockResolvedValueOnce({ loggedIn: false });
    await expect(provider.openSession(buildParams())).resolves.toBeDefined();
    expect(getCodexCliStatusMock).not.toHaveBeenCalled();
  });

  it("uses dynamic tools so subagents receive the exact provider callId before execution", async () => {
    const executeSubagent = rs.fn(async () => ({
      status: "completed",
      sessionId: "child-1",
      turnId: "child-turn-1",
      output: "done",
    }));
    let dynamicResponse: unknown;
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "thr-1" } });
      }
      if (method === "turn/start") {
        captured.onNotification?.("turn/started", {
          threadId: "thr-1",
          turn: { id: "provider-turn-1" },
        });
        dynamicResponse = await captured.onServerRequest?.("item/tool/call", {
          threadId: "thr-1",
          turnId: "provider-turn-1",
          callId: "call-subagent-1",
          namespace: null,
          tool: subagentToolName("researcher"),
          arguments: { prompt: "inspect" },
        });
        captured.onNotification?.("turn/completed", {
          threadId: "thr-1",
          turn: { id: "provider-turn-1", status: "completed" },
        });
      }
      return {};
    });
    const provider = new CodexAppServerProvider();
    const session = await provider.openSession(
      buildParams({
        tools: {
          subagents: [{ name: "researcher", description: "Research a topic" }],
          executeSubagent,
        },
      }),
    );

    const startCall = requestMock.mock.calls.find((call) => call[0] === "thread/start");
    expect(startCall?.[1]).toMatchObject({
      dynamicTools: expect.arrayContaining([
        expect.objectContaining({ name: subagentToolName("researcher") }),
      ]),
    });
    expect((startCall?.[1] as { config: Record<string, unknown> }).config).not.toHaveProperty(
      "mcp_servers",
    );

    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "inspect" });
    await collected;

    expect(dynamicResponse).toMatchObject({ success: true });
    expect(executeSubagent).toHaveBeenCalledWith(
      "researcher",
      { prompt: "inspect" },
      { toolUseId: "call-subagent-1" },
    );

    await session.close();
  });

  it("keeps a send_message_to_user_async message as commentary, not the answer", async () => {
    const provider = new CodexAppServerProvider();

    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "thr-1" } });
      }
      if (method === "turn/start") {
        const n = captured.onNotification!;
        n("turn/started", { threadId: "thr-1", turn: { id: "turn-1" } });
        n("item/completed", {
          item: {
            type: "agentMessage",
            id: "call-async",
            text: "Found the cause; fixing it now.",
            phase: "final_answer",
            delivery: "async",
          },
          threadId: "thr-1",
          turnId: "turn-1",
          completedAtMs: 0,
        });
        n("turn/completed", { threadId: "thr-1", turn: { id: "turn-1", status: "completed" } });
      }
      return {};
    });

    const session = await provider.openSession(buildParams());
    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "fix it" });
    const msgs = await collected;

    expect(msgs.filter((m) => m.type === "text")).toEqual([
      {
        type: "text",
        content: "Found the cause; fixing it now.",
        turnPhase: "commentary",
        blockId: "call-async",
      },
    ]);
    expect(msgs.find((m) => m.type === "result")).toMatchObject({ type: "result", content: "" });
    await session.close();
  });

  it("maps agentMessage phase → turnPhase and emits the final answer as the result", async () => {
    const provider = new CodexAppServerProvider();

    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "thr-1" } });
      }
      if (method === "turn/start") {
        const n = captured.onNotification!;
        n("turn/started", { threadId: "thr-1", turn: { id: "turn-1" } });
        n("item/completed", {
          item: {
            type: "agentMessage",
            id: "m1",
            text: "Let me check the weather.",
            phase: "commentary",
          },
          threadId: "thr-1",
          turnId: "turn-1",
          completedAtMs: 0,
        });
        n("item/completed", {
          item: { type: "agentMessage", id: "m2", text: "It's sunny.", phase: "final_answer" },
          threadId: "thr-1",
          turnId: "turn-1",
          completedAtMs: 0,
        });
        n("thread/tokenUsage/updated", {
          threadId: "thr-1",
          turnId: "turn-1",
          tokenUsage: usage(),
        });
        n("turn/completed", { threadId: "thr-1", turn: { id: "turn-1", status: "completed" } });
      }
      return {};
    });

    const session = await provider.openSession(buildParams());
    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "weather?", reasoningEffort: "xhigh" });
    const msgs = await collected;

    expect(msgs.filter((m) => m.type === "text")).toEqual([
      {
        type: "text",
        content: "Let me check the weather.",
        turnPhase: "commentary",
        blockId: "m1",
      },
      { type: "text", content: "It's sunny.", turnPhase: "final", blockId: "m2" },
    ]);
    const result = msgs.find((m) => m.type === "result");
    expect(result).toMatchObject({ type: "result", content: "It's sunny." });
    expect(msgs.filter((m) => m.type === "model_turn_started")).toEqual([
      { type: "model_turn_started", modelTurnId: "turn-1" },
    ]);
    expect(result).toMatchObject({
      reasoningEffort: "xhigh",
      position: { provider: "openai", modelThreadId: "thr-1", checkpointId: "turn-1" },
      accounting: {
        usage: {
          inputTokens: 5,
          outputTokens: 4,
          cacheReadTokens: 1,
          cacheWriteTokens: 0,
        },
        rawUsage: {
          input_tokens: 6,
          uncached_input_tokens: 5,
          output_tokens: 4,
          cached_tokens: 1,
          cache_write_tokens: 0,
          reasoning_tokens: 0,
        },
        stop: { reason: "completed", raw: "completed" },
        stopReason: "end_turn",
      },
    });

    expect(requestMock).toHaveBeenCalledWith(
      "turn/start",
      expect.objectContaining({ threadId: "thr-1", effort: "xhigh" }),
    );
    // Each turn names the session's model: a resumed thread keeps its own otherwise.
    const [, started] = requestMock.mock.calls.find(([method]) => method === "turn/start") ?? [];
    expect((started as { model?: string } | undefined)?.model).toEqual(expect.any(String));
    await session.close();
  });

  it("reports a codex-initiated interrupt as an interrupted stop on the result", async () => {
    const provider = new CodexAppServerProvider();
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "thr-1" } });
      }
      if (method === "turn/start") {
        const n = captured.onNotification!;
        n("turn/started", { threadId: "thr-1", turn: { id: "turn-1" } });
        n("item/completed", {
          item: { type: "agentMessage", id: "m1", text: "partial", phase: "final_answer" },
          threadId: "thr-1",
          turnId: "turn-1",
          completedAtMs: 0,
        });
        // Codex ends the turn itself; Rome never calls interrupt().
        n("turn/completed", { threadId: "thr-1", turn: { id: "turn-1", status: "interrupted" } });
      }
      return {};
    });

    const session = await provider.openSession(buildParams());
    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "go" });
    const result = (await collected).find((m) => m.type === "result");

    expect(requestMock).not.toHaveBeenCalledWith("turn/interrupt", expect.anything());
    expect(result).toMatchObject({
      type: "result",
      accounting: { stop: { reason: "interrupted", raw: "interrupted" }, stopReason: "end_turn" },
    });
    // A turn cut short has no checkpoint to offer.
    expect(result).not.toHaveProperty("position.checkpointId");
    await session.close();
  });

  it("streams reasoning, answer text, and command output with the item ids as block ids", async () => {
    const provider = new CodexAppServerProvider();
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "thr-1" } });
      }
      if (method === "turn/start") {
        const n = captured.onNotification!;
        const at = { threadId: "thr-1", turnId: "turn-1" };
        n("turn/started", { threadId: "thr-1", turn: { id: "turn-1" } });
        n("item/reasoning/summaryTextDelta", {
          ...at,
          itemId: "rs_1",
          delta: "Plan",
          summaryIndex: 0,
        });
        n("item/reasoning/summaryTextDelta", {
          ...at,
          itemId: "rs_1",
          delta: " it.",
          summaryIndex: 0,
        });
        n("item/reasoning/summaryTextDelta", {
          ...at,
          itemId: "rs_1",
          delta: "Run.",
          summaryIndex: 1,
        });
        // A delta for another turn is not this turn's.
        n("item/reasoning/summaryTextDelta", {
          threadId: "thr-1",
          turnId: "turn-0",
          itemId: "rs_0",
          delta: "stale",
          summaryIndex: 0,
        });
        n("item/completed", {
          ...at,
          item: { type: "reasoning", id: "rs_1", summary: ["Plan it.", "Run."], content: [] },
          completedAtMs: 0,
        });
        const command = { type: "commandExecution", id: "cmd_1", command: "seq 1 2", cwd: "/w" };
        n("item/started", { ...at, item: { ...command, status: "inProgress" }, startedAtMs: 0 });
        n("item/commandExecution/outputDelta", { ...at, itemId: "cmd_1", delta: "1\n" });
        n("item/commandExecution/outputDelta", { ...at, itemId: "cmd_1", delta: "2\n" });
        n("item/completed", {
          ...at,
          item: { ...command, status: "completed", exitCode: 0, aggregatedOutput: "1\n2\n" },
          completedAtMs: 0,
        });
        n("item/agentMessage/delta", { ...at, itemId: "msg_1", delta: "Done" });
        n("item/completed", {
          ...at,
          item: { type: "agentMessage", id: "msg_1", text: "Done", phase: "final_answer" },
          completedAtMs: 0,
        });
        n("turn/completed", { threadId: "thr-1", turn: { id: "turn-1", status: "completed" } });
      }
      return {};
    });

    const session = await provider.openSession(buildParams());
    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "go" });
    const msgs = await collected;

    expect(
      msgs
        .filter((m) =>
          ["thinking_delta", "thinking", "tool_output_delta", "text_delta", "text"].includes(
            m.type,
          ),
        )
        .map((m) => {
          const { startedAt: _s, endedAt: _e, ...rest } = m as Record<string, unknown>;
          return rest;
        }),
    ).toEqual([
      { type: "thinking_delta", blockId: "rs_1", content: "Plan" },
      { type: "thinking_delta", blockId: "rs_1", content: " it." },
      // A new summary part starts on its own line, as in the completed block.
      { type: "thinking_delta", blockId: "rs_1", content: "\nRun." },
      { type: "thinking", content: "Plan it.\nRun.", blockId: "rs_1" },
      { type: "tool_output_delta", toolUseId: "cmd_1", content: "1\n" },
      { type: "tool_output_delta", toolUseId: "cmd_1", content: "2\n" },
      { type: "text_delta", content: "Done", blockId: "msg_1" },
      { type: "text", content: "Done", turnPhase: "final", blockId: "msg_1" },
    ]);
    // The command's tool_use and tool_result keep the ids the output deltas use.
    expect(msgs.find((m) => m.type === "tool_use")).toMatchObject({ id: "cmd_1", tool: "Bash" });
    expect(msgs.find((m) => m.type === "tool_result")).toMatchObject({ toolUseId: "cmd_1" });
    await session.close();
  });

  it("passes outputSchema on turn/start and publishes one parsed structured terminal", async () => {
    const provider = new CodexAppServerProvider();
    const schema = {
      type: "object",
      properties: { value: { type: "integer" } },
      required: ["value"],
      additionalProperties: false,
    };
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "thr-structured" } });
      }
      if (method === "turn/start") {
        const n = captured.onNotification!;
        n("turn/started", {
          threadId: "thr-structured",
          turn: { id: "turn-structured" },
        });
        n("item/agentMessage/delta", {
          threadId: "thr-structured",
          turnId: "turn-structured",
          itemId: "m1",
          delta: '{"value":',
        });
        n("item/completed", {
          item: {
            type: "agentMessage",
            id: "m1",
            text: '{"value":7}',
            phase: "final_answer",
          },
          threadId: "thr-structured",
          turnId: "turn-structured",
          completedAtMs: 0,
        });
        n("turn/completed", {
          threadId: "thr-structured",
          turn: { id: "turn-structured", status: "completed" },
        });
      }
      return {};
    });

    const session = await provider.openSession(buildParams({ config: { outputSchema: schema } }));
    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "return seven" });
    const messages = await collected;

    expect(requestMock).toHaveBeenCalledWith(
      "turn/start",
      expect.objectContaining({ threadId: "thr-structured", outputSchema: schema }),
    );
    expect(
      messages.some((message) => message.type === "text" || message.type === "text_delta"),
    ).toBe(false);
    expect(messages.at(-1)).toMatchObject({
      type: "result",
      content: '{"value":7}',
      structuredOutput: { value: 7 },
    });
    await session.close();
  });

  it("fails a structured turn when app-server completes with non-JSON final text", async () => {
    const provider = new CodexAppServerProvider();
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "thr-invalid-json" } });
      }
      if (method === "turn/start") {
        const n = captured.onNotification!;
        n("turn/started", {
          threadId: "thr-invalid-json",
          turn: { id: "turn-invalid-json" },
        });
        n("item/completed", {
          item: { type: "agentMessage", id: "m1", text: "not json", phase: "final_answer" },
          threadId: "thr-invalid-json",
          turnId: "turn-invalid-json",
          completedAtMs: 0,
        });
        n("turn/completed", {
          threadId: "thr-invalid-json",
          turn: { id: "turn-invalid-json", status: "completed" },
        });
      }
      return {};
    });
    const session = await provider.openSession(
      buildParams({
        config: {
          outputSchema: {
            type: "object",
            properties: { value: { type: "integer" } },
            required: ["value"],
            additionalProperties: false,
          },
        },
      }),
    );
    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "return seven" });
    expect(await collected).toContainEqual(
      expect.objectContaining({
        type: "error",
        error: expect.stringContaining("invalid structured output"),
      }),
    );
    await session.close();
  });

  it("rejects parsed structured output that does not match outputSchema", async () => {
    const provider = new CodexAppServerProvider();
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "thr-invalid-value" } });
      }
      if (method === "turn/start") {
        const n = captured.onNotification!;
        n("turn/started", {
          threadId: "thr-invalid-value",
          turn: { id: "turn-invalid-value" },
        });
        n("item/completed", {
          item: {
            type: "agentMessage",
            id: "m1",
            text: '{"value":"seven"}',
            phase: "final_answer",
          },
          threadId: "thr-invalid-value",
          turnId: "turn-invalid-value",
          completedAtMs: 0,
        });
        n("turn/completed", {
          threadId: "thr-invalid-value",
          turn: { id: "turn-invalid-value", status: "completed" },
        });
      }
      return {};
    });
    const session = await provider.openSession(
      buildParams({
        config: {
          outputSchema: {
            type: "object",
            properties: { value: { type: "integer" } },
            required: ["value"],
            additionalProperties: false,
          },
        },
      }),
    );
    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "return seven" });

    expect(await collected).toContainEqual(
      expect.objectContaining({
        type: "error",
        error: expect.stringContaining("failed validation"),
      }),
    );
    await session.close();
  });

  it("fails a structured turn when app-server reports interruption", async () => {
    const provider = new CodexAppServerProvider();
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "thr-interrupted" } });
      }
      if (method === "turn/start") {
        const n = captured.onNotification!;
        n("turn/started", {
          threadId: "thr-interrupted",
          turn: { id: "turn-interrupted" },
        });
        n("thread/tokenUsage/updated", {
          threadId: "thr-interrupted",
          turnId: "turn-interrupted",
          tokenUsage: usage(),
        });
        n("turn/completed", {
          threadId: "thr-interrupted",
          turn: { id: "turn-interrupted", status: "interrupted" },
        });
      }
      return {};
    });
    const session = await provider.openSession(
      buildParams({
        config: {
          outputSchema: {
            type: "object",
            properties: { value: { type: "integer" } },
            required: ["value"],
            additionalProperties: false,
          },
        },
      }),
    );
    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "return seven" });

    // The error keeps the turn's usage under an `error` stop. An
    // `interrupted` stop would report this failure as an interrupted turn.
    expect(await collected).toContainEqual(
      expect.objectContaining({
        type: "error",
        error: expect.stringContaining("status interrupted"),
        accounting: expect.objectContaining({
          usage: expect.objectContaining({ inputTokens: 5, outputTokens: 4 }),
          stop: { reason: "error", raw: "interrupted" },
        }),
      }),
    );
    await session.close();
  });

  it("aggregates every model request in a turn without double-counting prior turns", async () => {
    const provider = new CodexAppServerProvider();
    let turnNumber = 0;

    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "thr-1" } });
      }
      if (method === "turn/start") {
        turnNumber += 1;
        const turnId = `turn-${turnNumber}`;
        const n = captured.onNotification!;
        n("turn/started", { threadId: "thr-1", turn: { id: turnId } });

        if (turnNumber === 1) {
          n("thread/tokenUsage/updated", {
            threadId: "thr-1",
            turnId,
            tokenUsage: usage({
              totalTokens: 110,
              inputTokens: 100,
              cachedInputTokens: 90,
              cacheWriteInputTokens: 5,
              outputTokens: 10,
            }),
          });
        } else {
          // Rate-limit and compaction events can repeat the current usage
          // snapshot without completing another model request. This is the
          // unchanged snapshot from turn 1 and must not be counted again.
          n("thread/tokenUsage/updated", {
            threadId: "thr-1",
            turnId,
            tokenUsage: usage({
              totalTokens: 110,
              inputTokens: 100,
              cachedInputTokens: 90,
              cacheWriteInputTokens: 5,
              outputTokens: 10,
            }),
          });
          // `total` is cumulative for the whole Codex thread, while `last` is
          // only the latest API request. Two updates make this Rome turn's
          // delta 400k input / 340k cache-read / 20k cache-write / 2k output
          // tokens. Each request is below the long-context pricing threshold
          // even though their aggregate is above it.
          const firstRequestUsage = usage(
            {
              totalTokens: 201_000,
              inputTokens: 200_000,
              cachedInputTokens: 170_000,
              cacheWriteInputTokens: 10_000,
              outputTokens: 1_000,
            },
            {
              totalTokens: 201_110,
              inputTokens: 200_100,
              cachedInputTokens: 170_090,
              cacheWriteInputTokens: 10_005,
              outputTokens: 1_010,
            },
          );
          n("thread/tokenUsage/updated", {
            threadId: "thr-1",
            turnId,
            tokenUsage: firstRequestUsage,
          });
          // A delayed turn-1 notification must not roll back the dedupe
          // baseline; otherwise this repeated turn-2 snapshot is counted as a
          // third request.
          n("thread/tokenUsage/updated", {
            threadId: "thr-1",
            turnId: "turn-1",
            tokenUsage: usage({
              totalTokens: 110,
              inputTokens: 100,
              cachedInputTokens: 90,
              cacheWriteInputTokens: 5,
              outputTokens: 10,
            }),
          });
          n("thread/tokenUsage/updated", {
            threadId: "thr-1",
            turnId,
            tokenUsage: firstRequestUsage,
          });
          n("thread/tokenUsage/updated", {
            threadId: "thr-1",
            turnId,
            tokenUsage: usage(
              {
                totalTokens: 201_000,
                inputTokens: 200_000,
                cachedInputTokens: 170_000,
                cacheWriteInputTokens: 10_000,
                outputTokens: 1_000,
              },
              {
                totalTokens: 402_110,
                inputTokens: 400_100,
                cachedInputTokens: 340_090,
                cacheWriteInputTokens: 20_005,
                outputTokens: 2_010,
              },
            ),
          });
        }

        n("item/completed", {
          item: {
            type: "agentMessage",
            id: `m-${turnNumber}`,
            text: `answer ${turnNumber}`,
            phase: "final_answer",
          },
          threadId: "thr-1",
          turnId,
          completedAtMs: 0,
        });
        n("turn/completed", {
          threadId: "thr-1",
          turn: { id: turnId, status: "completed" },
        });
      }
      return {};
    });

    const session = await provider.openSession(buildParams({ config: { model: "gpt-5.6-sol" } }));

    const firstCollected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "first" });
    const firstResult = (await firstCollected).find((m) => m.type === "result");
    expect(firstResult).toMatchObject({
      accounting: {
        usage: {
          inputTokens: 5,
          cacheReadTokens: 90,
          cacheWriteTokens: 5,
          outputTokens: 10,
        },
        numTurns: 1,
      },
    });

    const secondCollected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "second" });
    const secondResult = (await secondCollected).find((m) => m.type === "result");
    expect(secondResult).toMatchObject({
      accounting: {
        usage: {
          inputTokens: 40_000,
          cacheReadTokens: 340_000,
          cacheWriteTokens: 20_000,
          outputTokens: 2_000,
        },
        // Two model requests; the repeated snapshots are none.
        numTurns: 2,
      },
    });
    expect(
      (secondResult as { accounting?: { costUsd?: number } })?.accounting?.costUsd,
    ).toBeCloseTo(0.555);

    await session.close();
  });

  it("reports the context window as the turn's last model request filled it", async () => {
    const provider = new CodexAppServerProvider();

    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "thr-1" } });
      }
      if (method === "turn/start") {
        const n = captured.onNotification!;
        n("turn/started", { threadId: "thr-1", turn: { id: "turn-1" } });
        // Two requests: the turn's usage is their sum, its context the last one.
        n("thread/tokenUsage/updated", {
          threadId: "thr-1",
          turnId: "turn-1",
          tokenUsage: { ...usage({ inputTokens: 60_000 }), modelContextWindow: 258_000 },
        });
        n("thread/tokenUsage/updated", {
          threadId: "thr-1",
          turnId: "turn-1",
          tokenUsage: {
            ...usage({ inputTokens: 62_000 }, { inputTokens: 122_000, totalTokens: 20 }),
            modelContextWindow: 258_000,
          },
        });
        n("item/completed", {
          item: { type: "agentMessage", id: "m1", text: "done", phase: "final_answer" },
          threadId: "thr-1",
          turnId: "turn-1",
          completedAtMs: 0,
        });
        n("turn/completed", { threadId: "thr-1", turn: { id: "turn-1", status: "completed" } });
      }
      return {};
    });

    const session = await provider.openSession(buildParams());
    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "hi" });
    const result = (await collected).find((m) => m.type === "result") as
      | { accounting?: { context?: unknown; usage?: { inputTokens: number } } }
      | undefined;
    expect(result?.accounting?.context).toEqual({
      usedTokens: 62_000,
      windowTokens: 258_000,
      remainingTokens: 196_000,
    });
    await session.close();
  });

  it("ignores delayed token usage updates from a previous turn", async () => {
    const provider = new CodexAppServerProvider();

    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "thr-1" } });
      }
      if (method === "turn/start") {
        const n = captured.onNotification!;
        n("turn/started", { threadId: "thr-1", turn: { id: "turn-2" } });
        n("thread/tokenUsage/updated", {
          threadId: "thr-1",
          turnId: "turn-1",
          tokenUsage: usage({ totalTokens: 999, inputTokens: 999, outputTokens: 999 }),
        });
        n("item/completed", {
          item: { type: "agentMessage", id: "m1", text: "current answer", phase: "final_answer" },
          threadId: "thr-1",
          turnId: "turn-2",
          completedAtMs: 0,
        });
        n("turn/completed", { threadId: "thr-1", turn: { id: "turn-2", status: "completed" } });
      }
      return {};
    });

    const session = await provider.openSession(buildParams());
    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "hi" });
    const msgs = await collected;

    const result = msgs.find((m) => m.type === "result") as
      | { accounting?: { rawUsage?: unknown; usage?: unknown } }
      | undefined;
    expect(result?.accounting?.rawUsage).toBeUndefined();
    expect(result?.accounting?.usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
    await session.close();
  });

  it("unwraps mcpToolCall result so suspensions/cards survive, and skips non-tool items", async () => {
    const provider = new CodexAppServerProvider();
    const mcpResult = {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            pendingInteraction: true,
            appId: "core",
            render: { kind: "inline", componentId: "question-card", builtin: true },
          }),
        },
      ],
    };
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "thr-1" } });
      }
      if (method === "turn/start") {
        const n = captured.onNotification!;
        n("turn/started", { threadId: "thr-1", turn: { id: "turn-1" } });
        // The user-message echo must NOT become a tool.
        n("item/completed", {
          item: { type: "userMessage", id: "u1", content: [] },
          threadId: "thr-1",
          turnId: "turn-1",
          completedAtMs: 0,
        });
        n("item/started", {
          item: {
            type: "mcpToolCall",
            id: "call_1",
            server: "rome_ask_user",
            tool: "ask_question",
            arguments: { questions: [] },
            result: null,
          },
          threadId: "thr-1",
          turnId: "turn-1",
          startedAtMs: 0,
        });
        n("item/completed", {
          item: {
            type: "mcpToolCall",
            id: "call_1",
            server: "rome_ask_user",
            tool: "ask_question",
            arguments: { questions: [] },
            result: mcpResult,
          },
          threadId: "thr-1",
          turnId: "turn-1",
          completedAtMs: 0,
        });
        n("item/completed", {
          item: { type: "agentMessage", id: "m1", text: "asked.", phase: "final_answer" },
          threadId: "thr-1",
          turnId: "turn-1",
          completedAtMs: 0,
        });
        n("turn/completed", { threadId: "thr-1", turn: { id: "turn-1", status: "completed" } });
      }
      return {};
    });

    const session = await provider.openSession(buildParams());
    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "ask me something" });
    const msgs = await collected;

    // userMessage echo is not emitted as a tool.
    expect(msgs.some((m) => m.type === "tool_use" && m.tool === "userMessage")).toBe(false);
    // The tool_use surfaces the real args (not the wrapper item).
    const use = msgs.find((m) => m.type === "tool_use");
    expect(use).toMatchObject({ tool: "ask_question", input: { questions: [] } });
    // The tool_result output is the unwrapped MCP result, so the webchat drain
    // loop can read pendingInteraction off it.
    const result = msgs.find((m) => m.type === "tool_result");
    expect(result).toMatchObject({ tool: "ask_question", output: mcpResult, isError: false });
    await session.close();
  });

  it("marks a command that exited non-zero as a failed tool result", async () => {
    const provider = new CodexAppServerProvider();
    const commandItem = (id: string, exitCode: number | null, status: string) => ({
      type: "commandExecution",
      id,
      command: "/bin/sh -lc 'pnpm app:install'",
      cwd: "/workspace",
      status,
      commandActions: [],
      aggregatedOutput: exitCode === 0 ? "ok" : "boom",
      exitCode,
    });
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "thr-1" } });
      }
      if (method === "turn/start") {
        const n = captured.onNotification!;
        n("turn/started", { threadId: "thr-1", turn: { id: "turn-1" } });
        for (const [id, exitCode, status] of [
          ["cmd_ok", 0, "completed"],
          ["cmd_fail", 3, "failed"],
        ] as const) {
          n("item/started", {
            item: commandItem(id, null, "inProgress"),
            threadId: "thr-1",
            turnId: "turn-1",
            startedAtMs: 0,
          });
          n("item/completed", {
            item: commandItem(id, exitCode, status),
            threadId: "thr-1",
            turnId: "turn-1",
            completedAtMs: 0,
          });
        }
        n("turn/completed", { threadId: "thr-1", turn: { id: "turn-1", status: "completed" } });
      }
      return {};
    });

    const session = await provider.openSession(buildParams());
    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "install" });
    const results = (await collected).filter((m) => m.type === "tool_result");

    expect(results).toMatchObject([
      { toolUseId: "cmd_ok", tool: "Bash", isError: false },
      { toolUseId: "cmd_fail", tool: "Bash", isError: true },
    ]);
    await session.close();
  });

  it("normalizes turn plan snapshots and ignores wrong-turn or malformed updates", async () => {
    const provider = new CodexAppServerProvider();
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "thr-1" } });
      }
      if (method === "turn/start") {
        const n = captured.onNotification!;
        n("turn/started", { threadId: "thr-1", turn: { id: "turn-1" } });
        n("turn/plan/updated", {
          threadId: "thr-1",
          turnId: "turn-1",
          explanation: null,
          plan: [
            { step: "Inspect provider events", status: "completed" },
            { step: "Render the panel", status: "inProgress" },
            { step: "Verify reload", status: "pending" },
          ],
        });
        n("turn/plan/updated", {
          threadId: "thr-1",
          turnId: "turn-old",
          explanation: "wrong turn",
          plan: [{ step: "Must not appear", status: "pending" }],
        });
        n("turn/plan/updated", {
          threadId: "thr-1",
          turnId: "turn-1",
          explanation: "malformed",
          plan: [{ step: "Bad status", status: "mystery" }],
        });
        // Experimental Plan Mode prose is not the structured work Plan.
        n("item/plan/delta", { threadId: "thr-1", turnId: "turn-1", delta: "prose" });
        n("turn/plan/updated", {
          threadId: "thr-1",
          turnId: "turn-1",
          explanation: "  Ready to verify  ",
          plan: [
            { step: "Inspect provider events", status: "completed" },
            { step: "Render the panel", status: "completed" },
            { step: "Verify reload", status: "inProgress" },
          ],
        });
        n("turn/completed", {
          threadId: "thr-1",
          turn: { id: "turn-1", status: "completed" },
        });
      }
      return {};
    });

    const session = await provider.openSession(buildParams());
    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "implement the feature" });
    const plans = (await collected).filter((message) => message.type === "plan_update");

    expect(plans).toEqual([
      {
        type: "plan_update",
        plan: {
          steps: [
            { text: "Inspect provider events", status: "completed" },
            { text: "Render the panel", status: "in_progress" },
            { text: "Verify reload", status: "pending" },
          ],
        },
      },
      {
        type: "plan_update",
        plan: {
          explanation: "Ready to verify",
          steps: [
            { text: "Inspect provider events", status: "completed" },
            { text: "Render the panel", status: "completed" },
            { text: "Verify reload", status: "in_progress" },
          ],
        },
      },
    ]);
    await session.close();
  });

  it("emits an ImageGeneration tool pair (with inline image data) before the result", async () => {
    const provider = new CodexAppServerProvider();
    // Canonical 1x1 PNG; arrives inline on the imageGeneration item's `result`.
    const pngDataUrl =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "thr-1" } });
      }
      if (method === "turn/start") {
        const n = captured.onNotification!;
        n("turn/started", { threadId: "thr-1", turn: { id: "turn-1" } });
        n("item/completed", {
          item: {
            type: "imageGeneration",
            id: "img-1",
            status: "completed",
            revisedPrompt: "a red square",
            result: pngDataUrl,
          },
          threadId: "thr-1",
          turnId: "turn-1",
          completedAtMs: 0,
        });
        n("item/completed", {
          item: {
            type: "agentMessage",
            id: "m1",
            text: "here's your image",
            phase: "final_answer",
          },
          threadId: "thr-1",
          turnId: "turn-1",
          completedAtMs: 0,
        });
        n("turn/completed", { threadId: "thr-1", turn: { id: "turn-1", status: "completed" } });
      }
      return {};
    });

    const session = await provider.openSession(buildParams());
    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "draw a red square" });
    const msgs = await collected;

    const use = msgs.find((m) => m.type === "tool_use" && m.tool === "ImageGeneration");
    expect(use).toBeTruthy();
    const result = msgs.find((m) => m.type === "tool_result" && m.tool === "ImageGeneration") as
      | { output?: Record<string, unknown> }
      | undefined;
    expect(result?.output).toMatchObject({ type: "image", mimeType: "image/png" });
    expect(typeof result?.output?.data).toBe("string");
    // The image trace lands before the turn-closing result (the agent session
    // closes the turn sink on the first terminal block).
    const imageIx = msgs.findIndex((m) => m.type === "tool_result" && m.tool === "ImageGeneration");
    const terminalIx = msgs.findIndex((m) => m.type === "result");
    expect(imageIx).toBeGreaterThanOrEqual(0);
    expect(terminalIx).toBeGreaterThan(imageIx);
    expect(msgs[terminalIx]).toMatchObject({ content: "here's your image" });
    await session.close();
  });

  it("leaves turnPhase unset when phase is null (legacy model)", async () => {
    const provider = new CodexAppServerProvider();
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "thr-1" } });
      }
      if (method === "turn/start") {
        const n = captured.onNotification!;
        n("turn/started", { threadId: "thr-1", turn: { id: "turn-1" } });
        n("item/completed", {
          item: { type: "agentMessage", id: "m1", text: "plain answer", phase: null },
          threadId: "thr-1",
          turnId: "turn-1",
          completedAtMs: 0,
        });
        n("turn/completed", { threadId: "thr-1", turn: { id: "turn-1", status: "completed" } });
      }
      return {};
    });

    const session = await provider.openSession(buildParams());
    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "hi" });
    const msgs = await collected;

    const text = msgs.find((m) => m.type === "text");
    expect(text).toEqual({ type: "text", content: "plain answer", blockId: "m1" });
    expect(msgs.find((m) => m.type === "result")).toMatchObject({ content: "plain answer" });
    await session.close();
  });

  it("tags a usage-limit turn failure with code:usage_limit (structured codexErrorInfo)", async () => {
    const refusedTurn = rs.fn();
    const provider = new CodexAppServerProvider({ account: { refusedTurn } });
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "thr-1" } });
      }
      if (method === "turn/start") {
        const n = captured.onNotification!;
        n("turn/started", { threadId: "thr-1", turn: { id: "turn-1" } });
        // `turn.error` is a structured TurnError object (camelCase), not a string.
        n("turn/completed", {
          threadId: "thr-1",
          turn: {
            id: "turn-1",
            status: "failed",
            error: {
              message: "You've hit your usage limit. Try again in 3 hours.",
              codexErrorInfo: "usageLimitExceeded",
            },
          },
        });
      }
      return {};
    });

    const session = await provider.openSession(buildParams());
    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "hi" });
    const msgs = await collected;

    expect(msgs.find((m) => m.type === "error")).toMatchObject({
      type: "error",
      error: "You've hit your usage limit. Try again in 3 hours.",
      code: "usage_limit",
    });
    expect(refusedTurn).toHaveBeenCalledWith({ kind: "usage" });
    await session.close();
  });

  it.each([
    ["Rome credits", true],
    ["a ChatGPT login", false],
  ])("on %s, a request too large to send retires the thread: %s", async (_login, onCredits) => {
    const provider = new CodexAppServerProvider(
      onCredits ? { appServerManager: onRomeCredits() } : {},
    );
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "thr-1" } });
      }
      if (method === "turn/start") {
        const n = captured.onNotification!;
        n("turn/started", { threadId: "thr-1", turn: { id: "turn-1" } });
        n("turn/completed", {
          threadId: "thr-1",
          turn: {
            id: "turn-1",
            status: "failed",
            error: {
              message:
                "unexpected status 413 Payload Too Large: The request exceeds the gateway limit., url: http://127.0.0.1:4141/_internal/rome-credits/v1/responses",
            },
          },
        });
      }
      return {};
    });

    const session = await provider.openSession(buildParams());
    expect(session.needsNewThread).toBe(false);
    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "hi" });
    const error = (await collected).find((m) => m.type === "error");

    if (onCredits) {
      expect(error).toMatchObject({
        type: "error",
        error: ROME_CREDITS_REQUEST_TOO_LARGE_MESSAGE,
        code: "invalid_request",
        httpStatus: 413,
      });
    } else {
      expect(error).toMatchObject({ type: "error", error: expect.stringContaining("413") });
    }
    expect(session.needsNewThread).toBe(onCredits);
    await session.close();

    // The idle sweep closed the session. Reopening the chat's thread still retires it.
    requestMock.mockImplementation(async (method: string) =>
      method === "thread/resume"
        ? { thread: { id: "thr-1" }, ...(onCredits ? { modelProvider: "rome_credits" } : {}) }
        : {},
    );
    const reopened = await provider.openSession(
      buildParams({ thread: { kind: "resume", modelThreadId: "thr-1" } }),
    );
    expect(reopened.needsNewThread).toBe(onCredits);
    await reopened.close();
  });

  it("keeps the source thread when only a borrowed fork's turn was too large", async () => {
    const provider = new CodexAppServerProvider({ appServerManager: onRomeCredits() });
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        return { thread: { id: "source-thread", historyMode: "paginated" } };
      }
      if (method === "turn/start") {
        const n = captured.onNotification!;
        n("turn/started", { threadId: "source-thread", turn: { id: "fork-turn" } });
        n("turn/completed", {
          threadId: "source-thread",
          turn: {
            id: "fork-turn",
            status: "failed",
            error: {
              message:
                "unexpected status 413 Payload Too Large: The request exceeds the gateway limit., url: http://127.0.0.1:4141/_internal/rome-credits/v1/responses",
            },
          },
        });
        return { turn: { id: "fork-turn" } };
      }
      return {};
    });
    const source = await provider.openSession(buildParams());
    await completeSourceTurn(source);
    const fork = await provider.openSession(buildBranchParams({ lifetime: "ephemeral" }));
    const collected = collectUntilTerminal(fork);
    await fork.sendUserInput({ text: "feedback" });
    expect((await collected).at(-1)).toMatchObject({ type: "error", httpStatus: 413 });
    await fork.close();

    expect(requestMock).toHaveBeenCalledWith("thread/revert", {
      threadId: "source-thread",
      beforeTurnId: "fork-turn",
    });
    expect(source.needsNewThread).toBe(false);
    await source.close();
  });

  it("re-reads the served models before exposing a Rome credits model refusal", async () => {
    let refreshed = false;
    const provider = new CodexAppServerProvider({
      appServerManager: onRomeCredits(),
      account: {
        refusedTurn: () => {},
        refusedModel: async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          refreshed = true;
        },
      },
    });
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "thr-1" } });
      }
      if (method === "turn/start") {
        const n = captured.onNotification!;
        n("turn/started", { threadId: "thr-1", turn: { id: "turn-1" } });
        n("turn/completed", {
          threadId: "thr-1",
          turn: {
            id: "turn-1",
            status: "failed",
            error: {
              message:
                "unexpected status 403 Forbidden: This model is not available from Rome credits.",
            },
          },
        });
      }
      return {};
    });

    const session = await provider.openSession(buildParams());
    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "hi" });
    const error = (await collected).find((m) => m.type === "error");

    // The terminal waited for the re-read, so a retry sees the new list.
    expect(refreshed).toBe(true);
    expect(error).toMatchObject({
      type: "error",
      code: "model_unavailable",
      httpStatus: 403,
      provider: "openai",
      reason: "model_access_denied",
    });
    await session.close();
  });

  it("classifies OpenAI's refusal of a model the ChatGPT login cannot call", async () => {
    const provider = new CodexAppServerProvider();
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "thr-1" } });
      }
      if (method === "turn/start") {
        const n = captured.onNotification!;
        n("turn/started", { threadId: "thr-1", turn: { id: "turn-1" } });
        n("turn/completed", {
          threadId: "thr-1",
          turn: {
            id: "turn-1",
            status: "failed",
            error: {
              message:
                "The 'gpt-6-luna' model is not supported when using Codex with a ChatGPT account.",
              codexErrorInfo: "badRequest",
            },
          },
        });
      }
      return {};
    });

    const session = await provider.openSession(buildParams());
    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "hi" });
    const error = (await collected).find((m) => m.type === "error");

    expect(error).toMatchObject({
      type: "error",
      error: "The 'gpt-6-luna' model is not supported when using Codex with a ChatGPT account.",
      code: "model_unavailable",
      provider: "openai",
      reason: "model_access_denied",
    });
    await session.close();
  });

  it("reports a failed turn's Codex turn id and reads login kind when asked", async () => {
    let loginKind: ModelLoginKind = "api_credential";
    const provider = new CodexAppServerProvider({ loginKind: () => loginKind });
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "thr-1" } });
      }
      if (method === "turn/start") {
        captured.onNotification!("turn/completed", {
          threadId: "thr-1",
          turn: { id: "turn-1", status: "failed", error: { message: "upstream failed" } },
        });
        return { turn: { id: "turn-1" } };
      }
      return {};
    });

    const session = await provider.openSession(buildParams());
    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "hi" });

    // A failed turn is no resume checkpoint, but it still reached the provider.
    const events = await collected;
    expect(events).toContainEqual({ type: "model_turn_started", modelTurnId: "turn-1" });
    const terminal = events.at(-1);
    expect(terminal).toMatchObject({ type: "error" });
    expect(terminal).not.toHaveProperty("position");
    expect(session.loginKind).toBe("api_credential");
    loginKind = "rome_credits";
    expect(session.loginKind).toBe("rome_credits");
    await session.close();
  });

  it("keeps a failed turn's usage on its error, and prices no failure that used none", async () => {
    const provider = new CodexAppServerProvider();
    let turnNumber = 0;
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "thr-1" } });
      }
      if (method === "turn/start") {
        turnNumber += 1;
        const turnId = `turn-${turnNumber}`;
        const n = captured.onNotification!;
        n("turn/started", { threadId: "thr-1", turn: { id: turnId } });
        if (turnNumber === 1) {
          n("thread/tokenUsage/updated", { threadId: "thr-1", turnId, tokenUsage: usage() });
        }
        n("turn/completed", {
          threadId: "thr-1",
          turn: { id: turnId, status: "failed", error: { message: "upstream failed" } },
        });
      }
      return {};
    });

    const session = await provider.openSession(buildParams({ config: { model: "gpt-5.6-sol" } }));
    let collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "first" });
    const first = (await collected).find((m) => m.type === "error");
    expect(first).toMatchObject({
      type: "error",
      error: "upstream failed",
      accounting: {
        usage: { inputTokens: 5, outputTokens: 4, cacheReadTokens: 1, cacheWriteTokens: 0 },
        stop: { reason: "error", raw: "failed" },
        stopReason: "error",
      },
    });
    expect((first as { accounting?: { costUsd?: number } }).accounting?.costUsd).toBeGreaterThan(0);

    collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "second" });
    const second = (await collected).find((m) => m.type === "error");
    expect(second).toMatchObject({ type: "error", error: "upstream failed" });
    expect(second).not.toHaveProperty("accounting");
    await session.close();
  });

  it("tags revoked Codex credentials before the terminal", async () => {
    let markerPersisted = false;
    let authStateMarked = false;
    markCodexAuthRevokedMock.mockImplementationOnce(async () => {
      markerPersisted = true;
    });
    const provider = new CodexAppServerProvider({
      account: {
        refusedTurn: () => {
          expect(markerPersisted).toBe(true);
          authStateMarked = true;
        },
      },
    });
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "thr-1" } });
      }
      if (method === "turn/start") {
        const n = captured.onNotification!;
        n("turn/started", { threadId: "thr-1", turn: { id: "turn-1" } });
        n("turn/completed", {
          threadId: "thr-1",
          turn: {
            id: "turn-1",
            status: "failed",
            error: {
              message:
                "Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.",
            },
          },
        });
      }
      return {};
    });

    const session = await provider.openSession(buildParams());
    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "hi" });
    const msgs = await collected;

    expect(markCodexAuthRevokedMock).toHaveBeenCalledTimes(1);
    expect(authStateMarked).toBe(true);
    expect(msgs.find((m) => m.type === "error")).toMatchObject({
      type: "error",
      error:
        "Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.",
      code: "auth_revoked",
    });
    await session.close();
  });

  it("finishes marking revoked credentials before reporting them after turn/start fails", async () => {
    let authStateMarked = false;
    markCodexAuthRevokedMock.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const provider = new CodexAppServerProvider({
      account: {
        refusedTurn: () => {
          authStateMarked = true;
        },
      },
    });
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "thr-1" } });
      }
      if (method === "turn/start") {
        captured.onNotification?.("error", {
          threadId: "thr-1",
          error: {
            message:
              "Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.",
          },
          willRetry: false,
        });
        throw new Error("codex app-server exited (code 1)");
      }
      return {};
    });

    const session = await provider.openSession(buildParams());
    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "hi" });
    const error = (await collected).find((m) => m.type === "error");

    expect(authStateMarked).toBe(true);
    expect(error).toMatchObject({ code: "auth_revoked" });
    await session.close();
  });

  describe("workspace routing rejection of the ChatGPT login", () => {
    const WORKSPACE_401 = "workspace routing discovery unauthorized (401)";

    async function runFailedTurn(provider: CodexAppServerProvider) {
      requestMock.mockImplementation(async (method: string) => {
        if (method === "thread/start") {
          captured.onNotification?.("thread/started", { thread: { id: "thr-1" } });
        }
        if (method === "turn/start") {
          const n = captured.onNotification!;
          n("turn/started", { threadId: "thr-1", turn: { id: "turn-1" } });
          n("turn/completed", {
            threadId: "thr-1",
            turn: { id: "turn-1", status: "failed", error: { message: WORKSPACE_401 } },
          });
        }
        return {};
      });
      const session = await provider.openSession(buildParams());
      const collected = collectUntilTerminal(session);
      await session.sendUserInput({ text: "hi" });
      const error = (await collected).find((m) => m.type === "error");
      await session.close();
      return error;
    }

    it("flags the login for re-login on the guardian's own login", async () => {
      const refusedTurn = rs.fn();
      const error = await runFailedTurn(new CodexAppServerProvider({ account: { refusedTurn } }));

      expect(error).toMatchObject({ type: "error", error: WORKSPACE_401, code: "auth_revoked" });
      expect(markCodexAuthRevokedMock).toHaveBeenCalledTimes(1);
      expect(refusedTurn).toHaveBeenCalledWith({ kind: "credential" });
    });

    it("leaves the login alone on Rome credits", async () => {
      const refusedTurn = rs.fn();
      const error = await runFailedTurn(
        new CodexAppServerProvider({ account: { refusedTurn }, appServerManager: onRomeCredits() }),
      );

      expect(error).toMatchObject({ type: "error", error: WORKSPACE_401 });
      expect(error).not.toMatchObject({ code: "auth_revoked" });
      expect(markCodexAuthRevokedMock).not.toHaveBeenCalled();
      expect(refusedTurn).not.toHaveBeenCalled();
    });
  });

  it("tags a server-side turn failure as transient rather than usage_limit", async () => {
    const provider = new CodexAppServerProvider();
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "thr-1" } });
      }
      if (method === "turn/start") {
        const n = captured.onNotification!;
        n("turn/started", { threadId: "thr-1", turn: { id: "turn-1" } });
        n("turn/completed", {
          threadId: "thr-1",
          turn: {
            id: "turn-1",
            status: "failed",
            error: { message: "stream disconnected", codexErrorInfo: "internalServerError" },
          },
        });
      }
      return {};
    });

    const session = await provider.openSession(buildParams());
    const collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "hi" });
    const msgs = await collected;

    const err = msgs.find((m) => m.type === "error");
    expect(err).toMatchObject({ type: "error", error: "stream disconnected", code: "transient" });
    await session.close();
  });

  it("carries the HTTP status and context-window code from codexErrorInfo", async () => {
    const provider = new CodexAppServerProvider();
    let turnNumber = 0;
    requestMock.mockImplementation(async (method: string) => {
      if (method === "thread/start") {
        captured.onNotification?.("thread/started", { thread: { id: "thr-1" } });
      }
      if (method === "turn/start") {
        turnNumber += 1;
        const turnId = `turn-${turnNumber}`;
        const n = captured.onNotification!;
        n("turn/started", { threadId: "thr-1", turn: { id: turnId } });
        n("turn/completed", {
          threadId: "thr-1",
          turn: {
            id: turnId,
            status: "failed",
            error:
              turnNumber === 1
                ? {
                    message: "connection failed",
                    codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } },
                  }
                : { message: "context full", codexErrorInfo: "contextWindowExceeded" },
          },
        });
      }
      return {};
    });

    const session = await provider.openSession(buildParams());
    let collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "first" });
    expect((await collected).find((m) => m.type === "error")).toMatchObject({
      type: "error",
      code: "transient",
      httpStatus: 503,
    });

    collected = collectUntilTerminal(session);
    await session.sendUserInput({ text: "second" });
    const second = (await collected).find((m) => m.type === "error");
    expect(second).toMatchObject({ type: "error", code: "context_window_exceeded" });
    expect(second).not.toHaveProperty("httpStatus");
    await session.close();
  });
});

describe("Codex's image reader", () => {
  it("is off for a session that may run a turn with limited tools", () => {
    expect(codexToolOverrides(["Read", "Bash"], false, false).config).toMatchObject({
      "features.view_image": false,
    });
    expect(codexToolOverrides(["Read", "Bash"]).config).not.toHaveProperty("features.view_image");
  });
});

describe("turnToolOverrides", () => {
  it("runs a turn with limited tools untrusted in a read-only sandbox with no network", () => {
    expect(turnToolOverrides(true, ["Bash", "Read"])).toEqual({
      approvalPolicy: "untrusted",
      sandboxPolicy: { type: "readOnly", networkAccess: false },
    });
  });

  it("names the thread's own policy on a full turn", () => {
    expect(turnToolOverrides(false, ["Bash"])).toEqual({
      approvalPolicy: "never",
      sandboxPolicy: { type: "dangerFullAccess" },
    });
    expect(turnToolOverrides(false, ["WebSearch"])).toEqual({
      approvalPolicy: "never",
      sandboxPolicy: { type: "readOnly" },
    });
  });
});

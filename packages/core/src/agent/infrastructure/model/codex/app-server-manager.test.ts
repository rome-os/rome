import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import type { CodexLoginChoice } from "../../../domain/model-login.js";
import { setInstanceTokenInMemory } from "../../../../instance/instance-identity.js";
import { ROME_CREDITS_PROXY_SECRET } from "./rome-credits-proxy.js";
import type { AppServerClientOptions } from "./app-server-client.js";
import { SharedCodexAccountService } from "./account-service.js";
import {
  CodexAppServerManager,
  LoginChangedError,
  type CodexAppServerConnection,
  type CodexThreadBinding,
} from "./app-server-manager.js";
import { Method, ServerRequestMethod, type ThreadStartParams } from "./app-server-protocol.js";

interface FakeRequest {
  method: string;
  params: unknown;
}

class FakeConnection implements CodexAppServerConnection {
  readonly requests: FakeRequest[] = [];
  readonly notifications: FakeRequest[] = [];
  private readonly deferredResponses = new Map<
    string,
    { promise: Promise<unknown>; resolve: (value: unknown) => void }
  >();
  started = 0;
  closed = 0;

  constructor(
    readonly options: AppServerClientOptions,
    private readonly nextThreadId: () => string,
  ) {}

  start(): void {
    this.started += 1;
  }

  defer(method: string): (value: unknown) => void {
    let resolve!: (value: unknown) => void;
    const promise = new Promise<unknown>((resolvePromise) => {
      resolve = resolvePromise;
    });
    this.deferredResponses.set(method, { promise, resolve });
    return (value) => {
      this.deferredResponses.delete(method);
      resolve(value);
    };
  }

  async request(method: string, params?: unknown): Promise<unknown> {
    this.requests.push({ method, params });
    const deferred = this.deferredResponses.get(method);
    if (deferred) return await deferred.promise;
    if (method === "thread/start") {
      return {
        thread: {
          id: this.nextThreadId(),
          historyMode: (params as ThreadStartParams).historyMode ?? "legacy",
        },
      };
    }
    if (method === "thread/resume") {
      return {
        thread: { id: (params as { threadId: string }).threadId, historyMode: "paginated" },
        modelProvider: this.options.configArgs?.includes('model_provider="rome_credits"')
          ? "rome_credits"
          : "openai",
      };
    }
    if (method === "thread/unsubscribe") return { status: "unsubscribed" };
    if (method === "account/login/start") {
      return {
        loginId: "device-credits",
        userCode: "ABCD-EFGH",
        verificationUrl: "https://auth.openai.com/codex/device",
      };
    }
    return {};
  }

  notify(method: string, params?: unknown): void {
    this.notifications.push({ method, params });
  }

  close(): void {
    this.closed += 1;
  }
}

function config(toolName: string): ThreadStartParams {
  return {
    model: "gpt-5.4-mini",
    cwd: "/workspace",
    historyMode: "paginated",
    dynamicTools: [
      {
        type: "function",
        name: toolName,
        description: toolName,
        inputSchema: { type: "object" },
      },
    ],
  };
}

function binding(label: string): CodexThreadBinding & {
  notifications: Array<{ method: string; params: unknown }>;
  exits: Error[];
} {
  const notifications: Array<{ method: string; params: unknown }> = [];
  const exits: Error[] = [];
  return {
    notifications,
    exits,
    onNotification(method, params) {
      notifications.push({ method, params });
    },
    async onDynamicToolCall(call) {
      return {
        contentItems: [{ type: "inputText", text: `${label}:${call.tool}` }],
        success: true,
      };
    },
    onExit(error) {
      exits.push(error);
    },
  };
}

describe("CodexAppServerManager", () => {
  it.each([
    "http://127.0.0.1:9222",
    "http://chrome:9333",
    undefined,
  ])("keeps browser transport out of the shared agent environment (%s)", async (endpoint) => {
    rs.stubEnv("OPENCLI_CDP_ENDPOINT", endpoint as string);
    rs.stubEnv("ROME_TEST_UNLISTED_ENV", "not-for-child-processes");
    const clients: FakeConnection[] = [];
    const manager = new CodexAppServerManager({
      createClient: (options) => {
        const client = new FakeConnection(options, () => "thread-env");
        clients.push(client);
        return client;
      },
    });

    try {
      await manager.warmup();

      expect(clients).toHaveLength(1);
      const env = clients[0].options.env;
      expect(env).not.toHaveProperty("OPENCLI_CDP_ENDPOINT");
      expect(env).not.toHaveProperty("ROME_TEST_UNLISTED_ENV");
    } finally {
      manager.close();
      rs.unstubAllEnvs();
    }
  });

  it("initializes once and isolates concurrent thread notifications and dynamic calls", async () => {
    const clients: FakeConnection[] = [];
    let threadSequence = 0;
    const manager = new CodexAppServerManager({
      createClient: (options) => {
        const client = new FakeConnection(options, () => `thread-${++threadSequence}`);
        clients.push(client);
        return client;
      },
    });
    const alpha = binding("alpha");
    const beta = binding("beta");

    const [openedA, openedB] = await Promise.all([
      manager.openThread(config("rome_alpha"), alpha),
      manager.openThread(config("rome_beta"), beta),
      manager.warmup(),
    ]).then(([a, b]) => [a, b]);
    const threadA = openedA.threadId;
    const threadB = openedB.threadId;

    expect(clients).toHaveLength(1);
    expect(clients[0].started).toBe(1);
    expect(clients[0].requests.filter((request) => request.method === "initialize")).toHaveLength(
      1,
    );
    expect(threadA).not.toBe(threadB);
    expect(openedA.historyMode).toBe("paginated");
    expect(openedB.historyMode).toBe("paginated");

    clients[0].options.onNotification("item/agentMessage/delta", {
      threadId: threadA,
      turnId: "turn-a",
      delta: "A",
    });
    clients[0].options.onNotification("item/agentMessage/delta", {
      threadId: threadB,
      turnId: "turn-b",
      delta: "B",
    });
    expect(alpha.notifications).toHaveLength(1);
    expect(beta.notifications).toHaveLength(1);
    expect(alpha.notifications[0].params).toMatchObject({ threadId: threadA, delta: "A" });
    expect(beta.notifications[0].params).toMatchObject({ threadId: threadB, delta: "B" });

    const [alphaResult, betaResult] = await Promise.all([
      clients[0].options.onServerRequest("item/tool/call", {
        threadId: threadA,
        turnId: "turn-a",
        callId: "call-a",
        namespace: null,
        tool: "rome_alpha",
        arguments: {},
      }),
      clients[0].options.onServerRequest("item/tool/call", {
        threadId: threadB,
        turnId: "turn-b",
        callId: "call-b",
        namespace: null,
        tool: "rome_beta",
        arguments: {},
      }),
    ]);
    expect(alphaResult).toMatchObject({
      success: true,
      contentItems: [{ text: "alpha:rome_alpha" }],
    });
    expect(betaResult).toMatchObject({
      success: true,
      contentItems: [{ text: "beta:rome_beta" }],
    });

    await manager.unsubscribe(threadA);
    await expect(
      manager.requestForThread(threadB, "turn/start", { threadId: threadB }),
    ).resolves.toEqual({});
    expect(
      clients[0].requests.find(
        (request) =>
          request.method === "thread/unsubscribe" &&
          (request.params as { threadId: string }).threadId === threadA,
      ),
    ).toBeTruthy();
    manager.close();
  });

  it("shares the connection for global requests and routes notifications without a threadId", async () => {
    const clients: FakeConnection[] = [];
    const manager = new CodexAppServerManager({
      createClient: (options) => {
        const client = new FakeConnection(options, () => "thread-1");
        clients.push(client);
        return client;
      },
    });
    const loginCompleted = rs.fn();
    const unsubscribe = manager.onNotification("account/login/completed", loginCompleted);

    await Promise.all([
      manager.warmup(),
      manager.request("account/read", { refreshToken: true }),
      manager.request("account/rateLimits/read"),
    ]);

    expect(clients).toHaveLength(1);
    expect(clients[0].requests.map((request) => request.method)).toEqual([
      "initialize",
      "account/read",
      "account/rateLimits/read",
    ]);

    clients[0].options.onNotification("account/login/completed", {
      loginId: "login-1",
      success: true,
      error: null,
    });
    expect(loginCompleted).toHaveBeenCalledWith({
      loginId: "login-1",
      success: true,
      error: null,
    });

    unsubscribe();
    clients[0].options.onNotification("account/login/completed", {
      loginId: "login-2",
      success: true,
      error: null,
    });
    expect(loginCompleted).toHaveBeenCalledTimes(1);
    manager.close();
  });

  it("fails bindings on exit and lazily resumes them on a new connection", async () => {
    const clients: FakeConnection[] = [];
    let threadSequence = 0;
    const manager = new CodexAppServerManager({
      createClient: (options) => {
        const client = new FakeConnection(options, () => `thread-${++threadSequence}`);
        clients.push(client);
        return client;
      },
    });
    const callbacks = binding("source");
    const globalExit = rs.fn();
    manager.onExit(globalExit);
    const opened = await manager.openThread(config("rome_source"), callbacks);
    const threadId = opened.threadId;

    clients[0].options.onExit?.(new Error("codex app-server exited (signal SIGKILL)"));
    expect(callbacks.exits).toEqual([
      expect.objectContaining({ message: "codex app-server exited (signal SIGKILL)" }),
    ]);
    expect(globalExit).toHaveBeenCalledWith(
      expect.objectContaining({ message: "codex app-server exited (signal SIGKILL)" }),
    );

    await manager.prepareTurn(opened);
    await manager.requestForThread(threadId, "turn/start", { threadId, input: [] });
    expect(clients).toHaveLength(2);
    expect(clients[1].requests.map((request) => request.method)).toEqual([
      "initialize",
      "thread/resume",
      "turn/start",
    ]);
    expect(clients[1].requests[1].params).toMatchObject({ threadId, excludeTurns: true });
    expect(clients[1].requests[1].params).not.toHaveProperty("dynamicTools");
    expect(clients[1].requests[1].params).not.toHaveProperty("historyMode");
    manager.close();
  });

  it("tells bound threads that Rome is shutting down when it closes", async () => {
    const manager = new CodexAppServerManager({
      createClient: (options) => new FakeConnection(options, () => "thread-1"),
    });
    const callbacks = binding("source");
    await manager.openThread(config("rome_source"), callbacks);

    manager.close();

    expect(callbacks.exits).toEqual([
      expect.objectContaining({ message: "Rome is shutting down" }),
    ]);
  });

  it("fails closed for a dynamic call whose thread is not bound", async () => {
    let client: FakeConnection | undefined;
    const manager = new CodexAppServerManager({
      createClient: (options) => {
        client = new FakeConnection(options, () => "thread-1");
        return client;
      },
    });
    await manager.warmup();
    const result = await client!.options.onServerRequest("item/tool/call", {
      threadId: "unknown",
      turnId: "turn-1",
      callId: "call-1",
      namespace: null,
      tool: "missing",
      arguments: {},
    });
    expect(result).toMatchObject({ success: false });
    manager.close();
  });
});

describe("CodexAppServerManager Rome credits wiring", () => {
  const ROME_CREDITS: CodexLoginChoice = { kind: "rome_credits", credentialId: "romeinst_123" };
  beforeEach(() => {
    rs.stubEnv("PANTHEON_BASE_ORIGIN", "https://cloud.example");
  });
  afterEach(() => {
    rs.unstubAllEnvs();
  });
  const LOGIN_RESTART = "the model login changed";
  const capture = () => {
    const clients: FakeConnection[] = [];
    const manager = new CodexAppServerManager({
      createClient: (options) => {
        const client = new FakeConnection(options, () => "thread-credits");
        clients.push(client);
        return client;
      },
    });
    return { clients, manager };
  };

  it("gives the app-server the proxy secret and credits provider, and no Rome Cloud credential", async () => {
    rs.stubEnv("PANTHEON_BASE_ORIGIN", "https://cloud.example");
    setInstanceTokenInMemory("romeinst_wiring_test");
    const { clients, manager } = capture();
    try {
      await manager.warmup();
      const env = clients[0].options.env;
      expect(env.ROME_CREDITS_TOKEN).toBe(ROME_CREDITS_PROXY_SECRET);
      expect(Object.values(env)).not.toContain("romeinst_wiring_test");
      const args = clients[0].options.configArgs ?? [];
      expect(
        args.some((arg) =>
          arg.includes('base_url="http://127.0.0.1:4141/_internal/rome-credits/v1"'),
        ),
      ).toBe(true);
      expect(args.join(" ")).not.toContain("romeinst_wiring_test");
      expect(args.join(" ")).not.toContain("cloud.example");
    } finally {
      manager.close();
      setInstanceTokenInMemory(null);
      rs.unstubAllEnvs();
    }
  });

  it("does not route buffered callbacks after replacing the login", async () => {
    const { clients, manager } = capture();
    const callbacks = binding("credits");
    const dynamicToolCall = rs.fn(callbacks.onDynamicToolCall);
    callbacks.onDynamicToolCall = dynamicToolCall;
    try {
      const { threadId } = await manager.openThread(config("rome_credits"), callbacks);

      manager.useLogin(ROME_CREDITS);
      const result = await clients[0].options.onServerRequest(ServerRequestMethod.dynamicToolCall, {
        threadId,
        turnId: "turn-credits",
        callId: "call-credits",
        namespace: null,
        tool: "rome_credits",
        arguments: {},
      });
      clients[0].options.onNotification("item/agentMessage/delta", {
        threadId,
        turnId: "turn-credits",
        delta: "late",
      });

      expect(result).toEqual({});
      expect(dynamicToolCall).not.toHaveBeenCalled();
      expect(callbacks.notifications).toEqual([]);
    } finally {
      manager.close();
    }
  });

  it("does not publish a client invalidated by successive login changes during initialize", async () => {
    const clients: FakeConnection[] = [];
    let resolveInitialize!: (value: unknown) => void;
    const manager = new CodexAppServerManager({
      createClient: (options) => {
        const client = new FakeConnection(options, () => "thread-credits");
        if (clients.length === 0) resolveInitialize = client.defer(Method.initialize);
        clients.push(client);
        return client;
      },
    });
    try {
      const initializing = manager.warmup();
      resolveInitialize({});
      manager.useLogin(ROME_CREDITS);
      manager.useLogin({ kind: "subscription" });

      await expect(initializing).rejects.toThrow(
        "codex app-server was replaced during initialization",
      );
      await manager.warmup();

      expect(clients).toHaveLength(2);
      expect(clients[0].closed).toBeGreaterThan(0);
    } finally {
      manager.close();
    }
  });

  it("treats a login change like an exit and lazily resumes idle threads", async () => {
    rs.stubEnv("PANTHEON_BASE_ORIGIN", "https://cloud.example");
    const { clients, manager } = capture();
    const callbacks = binding("credits");
    const exited = rs.fn();
    manager.onExit(exited);
    try {
      const handle = await manager.openThread(config("rome_credits"), callbacks);

      await manager.prepareTurn(handle, "subscription");
      const staleId = handle.threadId;
      manager.useLogin(ROME_CREDITS);
      await expect(
        manager.requestForThread(staleId, Method.turnStart, { threadId: staleId }),
      ).rejects.toBeInstanceOf(LoginChangedError);

      expect(clients).toHaveLength(1);
      expect(clients[0].closed).toBe(1);
      expect(callbacks.exits).toEqual([expect.objectContaining({ message: LOGIN_RESTART })]);
      expect(exited).toHaveBeenCalledWith(expect.objectContaining({ message: LOGIN_RESTART }));

      await manager.prepareTurn(handle);
      const { threadId } = handle;
      await manager.requestForThread(threadId, Method.turnStart, { threadId });

      expect(clients).toHaveLength(2);
      expect(clients[1].options.configArgs).toContain('model_provider="rome_credits"');
      expect(clients[1].requests.map((request) => request.method)).toEqual([
        "initialize",
        "thread/resume",
        "turn/start",
      ]);
    } finally {
      manager.close();
      rs.unstubAllEnvs();
    }
  });

  it.each([
    "openai",
    "rome_credits",
    undefined,
  ])("checks the billing provider on a cold fork (%s)", async (modelProvider) => {
    const { clients, manager } = capture();
    try {
      await manager.warmup();
      const request = rs
        .spyOn(clients[0], "request")
        .mockResolvedValueOnce({ thread: { id: "old" }, modelProvider: "rome_credits" })
        .mockResolvedValueOnce({ thread: { id: "new", historyMode: "paginated" }, modelProvider });
      const opening = manager.openThread(config("chat"), binding("chat"), "old");
      if (modelProvider === "openai") {
        await expect(opening).resolves.toEqual({ threadId: "new", historyMode: "paginated" });
        expect(request).toHaveBeenLastCalledWith(Method.threadUnsubscribe, { threadId: "old" });
      } else {
        await expect(opening).rejects.toThrow(/provider|current login/);
      }
    } finally {
      manager.close();
    }
  });

  it("rolls a borrowed turn back on the original thread before switching", async () => {
    const { clients, manager } = capture();
    try {
      const handle = await manager.openThread(config("chat"), binding("chat"));
      const { threadId } = handle;
      manager.useLogin(ROME_CREDITS);
      await manager.warmup();
      const original = { thread: { id: threadId }, modelProvider: "openai" };
      const request = rs.spyOn(clients[1], "request").mockResolvedValueOnce(original);
      const params = { threadId, beforeTurnId: "borrowed" };
      await manager.requestForThread(threadId, Method.threadRevert, params);
      expect(request).toHaveBeenNthCalledWith(2, Method.threadRevert, params);
      request
        .mockResolvedValueOnce(original)
        .mockResolvedValueOnce({ thread: { id: "copy" }, modelProvider: "rome_credits" });
      await manager.prepareTurn(handle);
      expect(handle.threadId).toBe("copy");
    } finally {
      manager.close();
    }
  });

  it("resumes a thread with the compaction its new login takes", async () => {
    const { clients, manager } = capture();
    let settings: Record<string, unknown> = {
      model_auto_compact_token_limit: 400_000,
      model_context_window: 450_000,
    };
    try {
      const handle = await manager.openThread(
        { ...config("compaction"), config: { model_reasoning_summary: "detailed", ...settings } },
        binding("compaction"),
        undefined,
        () => settings,
      );

      settings = { model_auto_compact_token_limit: 250_000 };
      manager.useLogin(ROME_CREDITS);
      await manager.prepareTurn(handle);
      const { threadId } = handle;
      await manager.requestForThread(threadId, Method.turnStart, { threadId });

      const resume = clients[1].requests.find((r) => r.method === "thread/resume");
      expect((resume?.params as { config?: Record<string, unknown> }).config).toEqual({
        model_reasoning_summary: "detailed",
        model_auto_compact_token_limit: 250_000,
      });
    } finally {
      manager.close();
    }
  });

  it("cancels an active sign-in when a login change replaces Codex", async () => {
    const { manager } = capture();
    const accountService = new SharedCodexAccountService(manager);
    try {
      await accountService.startDeviceAuthorization();

      manager.useLogin(ROME_CREDITS);

      expect(accountService.authorizationState()).toMatchObject({
        running: false,
        lastError: `Codex sign-in stopped: ${LOGIN_RESTART}`,
      });
    } finally {
      accountService.close();
      manager.close();
    }
  });

  it("does not restore a sign-in whose start response raced with a login change", async () => {
    const { clients, manager } = capture();
    const accountService = new SharedCodexAccountService(manager);
    try {
      await manager.warmup();
      const resolveLoginStart = clients[0].defer(Method.accountLoginStart);
      const starting = accountService.startDeviceAuthorization();
      await rs.waitFor(() => {
        expect(
          clients[0].requests.some((request) => request.method === Method.accountLoginStart),
        ).toBe(true);
      });

      resolveLoginStart({
        loginId: "device-credits",
        userCode: "ABCD-EFGH",
        verificationUrl: "https://auth.openai.com/codex/device",
      });
      manager.useLogin(ROME_CREDITS);

      await expect(starting).rejects.toThrow("Codex login was canceled");
      expect(accountService.authorizationState()).toMatchObject({
        running: false,
        lastError: `Codex sign-in stopped: ${LOGIN_RESTART}`,
      });
    } finally {
      accountService.close();
      manager.close();
    }
  });
});

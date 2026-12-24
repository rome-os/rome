import { createLogger } from "../../../../logger.js";
import { getRomeCloudOrigin } from "../../../../instance/rome-cloud-origin.js";
import { CODEX_ENV_ALLOWLIST } from "./common.js";
import { ROME_CREDITS_PROXY_SECRET } from "./rome-credits-proxy.js";
import {
  codexAppServerConfigArgs,
  ROME_CREDITS_MODEL_PROVIDER_ID,
  ROME_CREDITS_TOKEN_ENV,
} from "./rome-credits-provider.js";
import {
  sameCodexLogin,
  type CodexLogin,
  type CodexLoginChoice,
} from "../../../domain/model-login.js";
import { AppServerClient, type AppServerClientOptions } from "./app-server-client.js";
import {
  Method,
  ServerRequestMethod,
  toThreadConfigurationOverrides,
  type DynamicToolCallParams,
  type DynamicToolCallResponse,
  type ThreadForkParams,
  type ThreadHistoryMode,
  type ThreadResumeParams,
  type ThreadStartParams,
} from "./app-server-protocol.js";

/** A queued turn whose login changed between send and dispatch. */
export class LoginChangedError extends Error {
  constructor() {
    super("Model login changed while preparing this turn; please retry.");
    this.name = "LoginChangedError";
  }
}

const log = createLogger("codex-app-server-manager");

export interface CodexThreadBinding {
  onNotification(method: string, params: unknown): void;
  onDynamicToolCall(call: DynamicToolCallParams): Promise<DynamicToolCallResponse>;
  onExit(error: Error): void;
  /** The thread moved to a copy with another id, on the login now in effect. */
  onThreadReplaced?(threadId: string): void;
}

export type CodexAppServerNotificationListener = (params: unknown) => void;
export type CodexAppServerExitListener = (error: Error) => void;

interface StoredThreadBinding {
  callbacks: CodexThreadBinding;
  config: ThreadStartParams;
  /** The thread settings that depend on the login, read again on each resume. */
  loginSettings?: () => Record<string, unknown>;
  handle: CodexThreadHandle;
  generation: number;
  resumePromise: Promise<void> | null;
}

interface Connection {
  client: CodexAppServerConnection;
  generation: number;
  loginKind: CodexLoginChoice["kind"];
  invalidate(): void;
}

export interface CodexAppServerConnection {
  start(): void;
  request(method: string, params?: unknown): Promise<unknown>;
  notify(method: string, params?: unknown): void;
  close(): void;
}

/** Mutable: a resume can migrate the persisted history mode, or move the thread to a copy. */
export interface CodexThreadHandle {
  threadId: string;
  historyMode: ThreadHistoryMode | null;
}

export interface CodexAppServerManagerOptions {
  cwd?: string;
  /** Fixed child env. Defaults to the allowlist plus the key for core's credits proxy. */
  env?: Record<string, string>;
  /** Additional fixed root `-c` overrides, applied before Rome's provider configuration. */
  configArgs?: readonly string[];
  /** The login Codex starts on. Defaults to the guardian's own. */
  login?: CodexLoginChoice;
  createClient?: (options: AppServerClientOptions) => CodexAppServerConnection;
}

function defaultCodexEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of CODEX_ENV_ALLOWLIST) {
    const value = process.env[key];
    if (typeof value === "string") env[key] = value;
  }
  env[ROME_CREDITS_TOKEN_ENV] = ROME_CREDITS_PROXY_SECRET;
  return env;
}

function threadFromResponse(result: unknown, method: string): CodexThreadHandle {
  const thread = (result as { thread?: { id?: unknown; historyMode?: unknown } } | undefined)
    ?.thread;
  const threadId = thread?.id;
  if (typeof threadId !== "string" || !threadId) {
    throw new Error(`codex ${method} did not return a thread id`);
  }
  const historyMode =
    thread?.historyMode === "legacy" || thread?.historyMode === "paginated"
      ? thread.historyMode
      : null;
  return { threadId, historyMode };
}

function threadIdFromParams(params: unknown): string | null {
  const threadId = (params as { threadId?: unknown } | undefined)?.threadId;
  return typeof threadId === "string" && threadId ? threadId : null;
}

/** The thread settings that depend on the login: each resume drops them and sets what `loginSettings` answers now. */
export const CODEX_LOGIN_SETTING_KEYS = [
  "model_auto_compact_token_limit",
  "model_context_window",
] as const;

/** `config` with its login-dependent settings replaced by `settings`. */
function withLoginSettings(
  config: ThreadStartParams,
  settings: Record<string, unknown>,
): ThreadStartParams {
  const kept = Object.fromEntries(
    Object.entries(config.config ?? {}).filter(
      ([key]) => !(CODEX_LOGIN_SETTING_KEYS as readonly string[]).includes(key),
    ),
  );
  return { ...config, config: { ...kept, ...settings } };
}

function buildThreadResumeParams(threadId: string, config: ThreadStartParams): ThreadResumeParams {
  return {
    threadId,
    ...toThreadConfigurationOverrides(config),
    excludeTurns: true,
  };
}

/**
 * Whether a thread that runs on `provider` runs on `loginKind`. Codex resumes
 * a thread on the provider it ran on, and refuses to change it on resume.
 * Rome credits are one provider, and every other is the guardian's own.
 */
function runsOnLogin(loginKind: CodexLoginChoice["kind"], provider: unknown): boolean {
  // An app-server that does not name the provider leaves it as it was.
  if (typeof provider !== "string") return true;
  return (provider === ROME_CREDITS_MODEL_PROVIDER_ID) === (loginKind === "rome_credits");
}

export class CodexAppServerManager {
  private readonly cwd: string;
  private readonly env: Record<string, string> | undefined;
  private readonly configArgs: readonly string[] | undefined;
  private readonly createClient: (options: AppServerClientOptions) => CodexAppServerConnection;
  private readonly bindings = new Map<string, StoredThreadBinding>();
  /** The thread a moved thread's old id now names, for requests that still carry it. */
  private readonly movedThreads = new Map<string, string>();
  private readonly notificationListeners = new Map<
    string,
    Set<CodexAppServerNotificationListener>
  >();
  private readonly exitListeners = new Set<CodexAppServerExitListener>();
  private connection: Connection | null = null;
  private connectionPromise: Promise<Connection> | null = null;
  private startingConnection: Connection | null = null;
  private currentLogin: CodexLoginChoice;
  // A→B→A restores the login, so this distinguishes the first, closed
  // client from a current one while it is still initializing.
  private connectionEpoch = 0;
  private nextGeneration = 1;
  private closed = false;

  constructor(options: CodexAppServerManagerOptions = {}) {
    this.cwd = options.cwd ?? process.cwd();
    this.env = options.env;
    this.configArgs = options.configArgs;
    this.currentLogin = options.login ?? { kind: "subscription" };
    this.createClient =
      options.createClient ?? ((clientOptions) => new AppServerClient(clientOptions));
  }

  async warmup(): Promise<void> {
    await this.ensureConnection();
  }

  /** The login Codex turns run on. */
  login(): CodexLoginChoice {
    return this.currentLogin;
  }

  /**
   * Replace Codex immediately with a process on `login`, when it is another
   * login. This deliberately has the same effect as an app-server exit: active
   * turns fail, while idle threads lazily resume on their next request.
   */
  useLogin(login: CodexLoginChoice): void {
    if (this.closed) throw new Error("codex app-server manager is closed");
    if (login.kind === "rome_credits" && !getRomeCloudOrigin()) {
      throw new Error("Rome credits cannot be the login without Rome Cloud");
    }
    if (sameCodexLogin(this.currentLogin, login)) return;
    this.currentLogin = login;
    this.restart();
  }

  private restart(): void {
    this.connectionEpoch += 1;

    const connection = this.connection;
    const startingConnection = this.startingConnection;
    connection?.invalidate();
    startingConnection?.invalidate();
    this.connection = null;
    // Do not make a later request join an initialization that has the old
    // process default. Closing that client rejects its own in-flight callers.
    this.connectionPromise = null;
    const error = new Error("the model login changed");
    this.failCurrentGeneration(connection?.generation, error);
    connection?.client.close();
    if (!connection && startingConnection) startingConnection.client.close();
  }

  /** Issue a process-global app-server request on the shared connection. */
  async request<T>(method: string, params?: unknown): Promise<T> {
    const connection = await this.ensureConnection();
    return (await connection.client.request(method, params)) as T;
  }

  /**
   * Subscribe to a process-global notification such as
   * `account/login/completed`. These notifications do not carry a threadId,
   * so they cannot use the thread binding router below.
   */
  onNotification(method: string, listener: CodexAppServerNotificationListener): () => void {
    let listeners = this.notificationListeners.get(method);
    if (!listeners) {
      listeners = new Set();
      this.notificationListeners.set(method, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.notificationListeners.delete(method);
    };
  }

  /** Subscribe to an exit or deliberate replacement of the shared connection. */
  onExit(listener: CodexAppServerExitListener): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  /**
   * `loginSettings` answers the thread settings that depend on the login,
   * such as where it compacts. A resume after a restart, which a login change
   * makes, sends what it answers then.
   */
  async openThread(
    config: ThreadStartParams,
    callbacks: CodexThreadBinding,
    resumeThreadId?: string,
    loginSettings?: () => Record<string, unknown>,
  ): Promise<CodexThreadHandle> {
    if (this.closed) throw new Error("codex app-server manager is closed");
    const connection = await this.ensureConnection();
    const method = resumeThreadId ? Method.threadResume : Method.threadStart;
    const startedAt = Date.now();
    const handle = resumeThreadId
      ? await this.resumeOnLogin(connection, resumeThreadId, config)
      : threadFromResponse(await connection.client.request(method, config), method);
    const threadId = handle.threadId;
    if (this.bindings.has(threadId)) {
      throw new Error(`codex thread is already bound: ${threadId}`);
    }
    this.bindings.set(threadId, {
      callbacks,
      config,
      ...(loginSettings ? { loginSettings } : {}),
      handle,
      generation: connection.generation,
      resumePromise: null,
    });
    log.info("codex thread opened on shared app-server", {
      method,
      threadId,
      generation: connection.generation,
      durationMs: Date.now() - startedAt,
    });
    return handle;
  }

  /**
   * `expectedLogin` refuses the request when the process that would serve it
   * runs on another kind of login, so a queued turn cannot start on a process
   * that replaced the one its caller resolved against.
   */
  async requestForThread<T>(
    threadId: string,
    method: string,
    params: unknown,
    options: { expectedLogin?: CodexLoginChoice["kind"] } = {},
  ): Promise<T> {
    const connection = await this.ensureThreadSubscribed(threadId);
    if (options.expectedLogin !== undefined && connection.loginKind !== options.expectedLogin) {
      throw new LoginChangedError();
    }
    // A request built before its thread moved names the old thread.
    const current = this.currentThreadId(threadId);
    const sent =
      current !== threadId && threadIdFromParams(params) === threadId
        ? { ...(params as object), threadId: current }
        : params;
    return (await connection.client.request(method, sent)) as T;
  }

  async unsubscribe(requestedThreadId: string): Promise<void> {
    const threadId = this.currentThreadId(requestedThreadId);
    for (const [moved, current] of this.movedThreads) {
      if (current === threadId) this.movedThreads.delete(moved);
    }
    const binding = this.bindings.get(threadId);
    if (!binding) return;
    try {
      const connection = this.connection;
      if (connection && binding.generation === connection.generation) {
        await connection.client.request(Method.threadUnsubscribe, { threadId });
      }
    } catch (err) {
      log.warn("codex thread unsubscribe failed", {
        threadId,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.bindings.delete(threadId);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const error = new Error("Rome is shutting down");
    for (const binding of this.bindings.values()) {
      try {
        binding.callbacks.onExit(error);
      } catch (err) {
        log.warn("codex thread exit handler failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    this.bindings.clear();
    this.movedThreads.clear();
    this.notificationListeners.clear();
    this.exitListeners.clear();
    this.startingConnection?.invalidate();
    this.startingConnection?.client.close();
    this.startingConnection = null;
    this.connection?.invalidate();
    this.connection?.client.close();
    this.connection = null;
    this.connectionPromise = null;
  }

  private async ensureThreadSubscribed(requestedThreadId: string): Promise<Connection> {
    const binding = this.bindings.get(this.currentThreadId(requestedThreadId));
    if (!binding) throw new Error(`Unknown codex thread binding: ${requestedThreadId}`);
    const connection = await this.ensureConnection();
    if (binding.generation === connection.generation) return connection;
    if (!binding.resumePromise) {
      binding.resumePromise = (async () => {
        const startedAt = Date.now();
        const threadId = binding.handle.threadId;
        if (binding.loginSettings) {
          binding.config = withLoginSettings(binding.config, binding.loginSettings());
        }
        const resumed = await this.resumeOnLogin(connection, threadId, binding.config);
        if (resumed.threadId !== threadId) {
          this.bindings.delete(threadId);
          this.bindings.set(resumed.threadId, binding);
          this.movedThreads.set(threadId, resumed.threadId);
          binding.handle.threadId = resumed.threadId;
          binding.callbacks.onThreadReplaced?.(resumed.threadId);
        }
        binding.handle.historyMode = resumed.historyMode;
        binding.generation = connection.generation;
        log.info("codex thread resumed after shared app-server restart", {
          threadId: resumed.threadId,
          generation: connection.generation,
          durationMs: Date.now() - startedAt,
        });
      })().finally(() => {
        binding.resumePromise = null;
      });
    }
    await binding.resumePromise;
    return connection;
  }

  private currentThreadId(threadId: string): string {
    return this.movedThreads.get(threadId) ?? threadId;
  }

  /**
   * Resume `threadId` on `connection`'s login. A thread that ran on the other
   * login cannot move there in place, so Rome continues it on a copy with its
   * whole history, and the copy's handle comes back
   * (docs/domains/agents.md#model-provider-login).
   */
  private async resumeOnLogin(
    connection: Connection,
    threadId: string,
    config: ThreadStartParams,
  ): Promise<CodexThreadHandle> {
    const result = await connection.client.request(
      Method.threadResume,
      buildThreadResumeParams(threadId, config),
    );
    const resumed = threadFromResponse(result, Method.threadResume);
    if (resumed.threadId !== threadId) {
      throw new Error(
        `codex thread/resume returned unexpected thread id ${resumed.threadId} (wanted ${threadId})`,
      );
    }
    const provider = (result as { modelProvider?: unknown }).modelProvider;
    if (runsOnLogin(connection.loginKind, provider)) return resumed;

    const forkParams: ThreadForkParams = {
      threadId,
      ...toThreadConfigurationOverrides(config),
      // Unset, the copy takes the process default, the guardian's own login.
      ...(connection.loginKind === "rome_credits"
        ? { modelProvider: ROME_CREDITS_MODEL_PROVIDER_ID }
        : {}),
      ephemeral: false,
      excludeTurns: true,
    };
    const forkResult = await connection.client.request(Method.threadFork, forkParams);
    const moved = threadFromResponse(forkResult, Method.threadFork);
    const movedProvider = (forkResult as { modelProvider?: unknown }).modelProvider;
    if (!runsOnLogin(connection.loginKind, movedProvider)) {
      throw new Error(
        `codex thread/fork kept thread ${threadId} on model provider ${String(movedProvider)}`,
      );
    }
    try {
      await connection.client.request(Method.threadUnsubscribe, { threadId });
    } catch (err) {
      log.warn("codex unsubscribe of a moved thread failed", {
        threadId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    log.info("codex thread moved to the login in effect", {
      from: threadId,
      to: moved.threadId,
      fromProvider: provider,
      toProvider: movedProvider,
      loginKind: connection.loginKind,
    });
    return moved;
  }

  private async ensureConnection(): Promise<Connection> {
    if (this.closed) throw new Error("codex app-server manager is closed");
    if (this.connection) return this.connection;
    if (this.connectionPromise) return await this.connectionPromise;

    const generation = this.nextGeneration++;
    const connectionEpoch = this.connectionEpoch;
    let connectionPromise!: Promise<Connection>;
    connectionPromise = this.createConnection(
      generation,
      this.currentLogin.kind,
      connectionEpoch,
    ).finally(() => {
      if (this.connectionPromise !== connectionPromise) return;
      this.connectionPromise = null;
    });
    this.connectionPromise = connectionPromise;
    return await this.connectionPromise;
  }

  private async createConnection(
    generation: number,
    loginKind: CodexLoginChoice["kind"],
    connectionEpoch: number,
  ): Promise<Connection> {
    const startedAt = Date.now();
    let exited = false;
    let invalidated = false;
    let client!: CodexAppServerConnection;
    client = this.createClient({
      cwd: this.cwd,
      env: this.env ?? defaultCodexEnvironment(),
      configArgs: [
        ...(this.configArgs ?? []),
        ...codexAppServerConfigArgs(
          getRomeCloudOrigin(),
          loginKind === "rome_credits" ? ROME_CREDITS_MODEL_PROVIDER_ID : null,
        ),
      ],
      onNotification: (method, params) => {
        // close() can leave stdout callbacks buffered; do not route them after replacement.
        if (!invalidated) this.routeNotification(method, params);
      },
      onServerRequest: async (method, params) => {
        if (invalidated) return {};
        return await this.routeServerRequest(method, params);
      },
      onExit: (error) => {
        exited = true;
        invalidated = true;
        this.handleExit(client, generation, error);
      },
    });
    const connection = {
      client,
      generation,
      loginKind,
      invalidate: () => {
        invalidated = true;
      },
    };
    this.startingConnection = connection;
    client.start();
    try {
      await client.request(Method.initialize, {
        clientInfo: { name: "rome", title: "Rome", version: "0" },
        capabilities: { experimentalApi: true },
      });
      client.notify(Method.initialized, {});
      if (exited) throw new Error("codex app-server exited during initialization");
      if (this.closed) throw new Error("codex app-server manager closed during initialization");
      if (connectionEpoch !== this.connectionEpoch) {
        throw new Error("codex app-server was replaced during initialization");
      }
      this.connection = connection;
      log.info("codex shared app-server initialized", {
        generation,
        durationMs: Date.now() - startedAt,
      });
      return connection;
    } catch (err) {
      connection.invalidate();
      client.close();
      throw err;
    } finally {
      if (this.startingConnection === connection) this.startingConnection = null;
    }
  }

  private routeNotification(method: string, params: unknown): void {
    for (const listener of this.notificationListeners.get(method) ?? []) {
      try {
        listener(params);
      } catch (err) {
        log.warn("codex global notification handler failed", {
          method,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const threadId = threadIdFromParams(params);
    if (!threadId) return;
    const binding = this.bindings.get(threadId);
    if (!binding) {
      log.debug("ignoring notification for unknown codex thread", { method, threadId });
      return;
    }
    binding.callbacks.onNotification(method, params);
  }

  private async routeServerRequest(method: string, params: unknown): Promise<unknown> {
    if (
      method === ServerRequestMethod.commandApproval ||
      method === ServerRequestMethod.fileChangeApproval
    ) {
      return { decision: "decline" };
    }
    // More permissions for a command: none is granted.
    if (method === ServerRequestMethod.permissionsApproval) return { permissions: {} };
    if (method === ServerRequestMethod.requestUserInput) return { answers: [] };
    if (method !== ServerRequestMethod.dynamicToolCall) return {};

    const call = params as DynamicToolCallParams;
    const threadId = threadIdFromParams(call);
    const binding = threadId ? this.bindings.get(threadId) : undefined;
    if (!threadId || !binding) {
      return {
        contentItems: [{ type: "inputText", text: "Dynamic tool call for unknown thread" }],
        success: false,
      } satisfies DynamicToolCallResponse;
    }
    return await binding.callbacks.onDynamicToolCall(call);
  }

  private handleExit(client: CodexAppServerConnection, generation: number, error: Error): void {
    if (this.closed || this.connection?.client !== client) return;
    this.connection.invalidate();
    this.connection = null;
    this.failCurrentGeneration(generation, error);
  }

  private failCurrentGeneration(generation: number | undefined, error: Error): void {
    for (const listener of this.exitListeners) {
      try {
        listener(error);
      } catch (err) {
        log.warn("codex global exit handler failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    for (const binding of this.bindings.values()) {
      if (generation !== undefined && binding.generation !== generation) continue;
      binding.generation = 0;
      try {
        binding.callbacks.onExit(error);
      } catch (err) {
        log.warn("codex thread exit handler failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
}

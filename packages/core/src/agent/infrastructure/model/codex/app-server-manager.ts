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
  type ThreadHistoryMode,
  type ThreadResumeParams,
  type ThreadStartParams,
} from "./app-server-protocol.js";

/**
 * Whether Codex refused a resume because the thread's provider is Rome credits and it is no longer
 * configured. Codex names the reason only in the JSON-RPC error `data`, not in its message.
 */
function isRomeCreditsProviderMissing(err: unknown): boolean {
  const data = (err as { data?: { type?: unknown; modelProvider?: unknown } } | null)?.data;
  return (
    data?.type === "modelProviderNotConfigured" &&
    data.modelProvider === ROME_CREDITS_MODEL_PROVIDER_ID
  );
}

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

/** Mutable because a cold resume can migrate the persisted history mode. */
export interface CodexThreadHandle {
  threadId: string;
  historyMode: ThreadHistoryMode | null;
  /** The login every turn of the thread is billed to. Codex never changes it. */
  loginKind: CodexLoginChoice["kind"];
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

function threadFromResponse(result: unknown, method: string): Omit<CodexThreadHandle, "loginKind"> {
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

/**
 * The login a resumed thread is billed to. Any provider but Rome credits is the
 * guardian's own login, such as one from their config.toml.
 */
function loginOfResumed(result: unknown): CodexLoginChoice["kind"] {
  const provider = (result as { modelProvider?: unknown } | undefined)?.modelProvider;
  return provider === ROME_CREDITS_MODEL_PROVIDER_ID ? "rome_credits" : "subscription";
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

export class CodexAppServerManager {
  private readonly cwd: string;
  private readonly env: Record<string, string> | undefined;
  private readonly configArgs: readonly string[] | undefined;
  private readonly createClient: (options: AppServerClientOptions) => CodexAppServerConnection;
  private readonly bindings = new Map<string, StoredThreadBinding>();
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
    let method = resumeThreadId ? Method.threadResume : Method.threadStart;
    const startedAt = Date.now();
    let result: unknown;
    let resumedLogin: CodexLoginChoice["kind"] | undefined;
    try {
      result = await connection.client.request(
        method,
        resumeThreadId ? buildThreadResumeParams(resumeThreadId, config) : config,
      );
      if (resumeThreadId) resumedLogin = loginOfResumed(result);
    } catch (err) {
      // Codex cannot resume a thread whose provider is no longer defined. Only
      // Rome credits is defined by Rome, so the thread was billed to them. The
      // handle tells the caller to carry the chat over, and the thread opened
      // here is the empty one that carry-over replaces.
      if (
        !resumeThreadId ||
        connection.loginKind === "rome_credits" ||
        !isRomeCreditsProviderMissing(err)
      ) {
        throw err;
      }
      method = Method.threadStart;
      result = await connection.client.request(method, config);
      resumedLogin = "rome_credits";
    }
    const handle: CodexThreadHandle = {
      ...threadFromResponse(result, method),
      loginKind: resumedLogin ?? connection.loginKind,
    };
    const threadId = handle.threadId;
    if (resumeThreadId && method === Method.threadResume && threadId !== resumeThreadId) {
      throw new Error(
        `codex thread/resume returned unexpected thread id ${threadId} (wanted ${resumeThreadId})`,
      );
    }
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
   * `expectedLogin` refuses the request when the thread, or the process that
   * would serve it, is on another kind of login, so no turn is billed to a
   * login other than the one its caller resolved against.
   */
  async requestForThread<T>(
    threadId: string,
    method: string,
    params: unknown,
    options: { expectedLogin?: CodexLoginChoice["kind"] } = {},
  ): Promise<T> {
    const { expectedLogin } = options;
    const threadLogin = this.bindings.get(threadId)?.handle.loginKind;
    if (expectedLogin && threadLogin && threadLogin !== expectedLogin) {
      throw new LoginChangedError();
    }
    const connection = await this.ensureThreadSubscribed(threadId);
    if (expectedLogin && connection.loginKind !== expectedLogin) throw new LoginChangedError();
    return (await connection.client.request(method, params)) as T;
  }

  async unsubscribe(threadId: string): Promise<void> {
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

  private async ensureThreadSubscribed(threadId: string): Promise<Connection> {
    const binding = this.bindings.get(threadId);
    if (!binding) throw new Error(`Unknown codex thread binding: ${threadId}`);
    const connection = await this.ensureConnection();
    if (binding.generation === connection.generation) return connection;
    if (!binding.resumePromise) {
      binding.resumePromise = (async () => {
        const startedAt = Date.now();
        if (binding.loginSettings) {
          binding.config = withLoginSettings(binding.config, binding.loginSettings());
        }
        const result = await connection.client.request(
          Method.threadResume,
          buildThreadResumeParams(threadId, binding.config),
        );
        const resumed = threadFromResponse(result, Method.threadResume);
        const resumedThreadId = resumed.threadId;
        if (resumedThreadId !== threadId) {
          throw new Error(
            `codex thread/resume returned unexpected thread id ${resumedThreadId} (wanted ${threadId})`,
          );
        }
        binding.handle.historyMode = resumed.historyMode;
        binding.generation = connection.generation;
        log.info("codex thread resumed after shared app-server restart", {
          threadId,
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

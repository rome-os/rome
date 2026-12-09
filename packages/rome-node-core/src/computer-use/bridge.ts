import { addAbortListener } from "node:events";
import type { Socket } from "node:net";
import { encodeFrame, FrameDecoder } from "./frames.js";
import { type LaunchOptions, launchHelper, MIN_AGENT_BUILD } from "./launch.js";
import {
  type ActParams,
  type Observation,
  ComputerUseError,
  type JsonObject,
  type HelperAccess,
  makeRequest,
  type Method,
  parseResponse,
  type RequestParams,
  type Results,
  type ScreenshotDescriptor,
} from "./protocol.js";

const MAX_UNANSWERED_REQUESTS = 256;
const HELPER_REPLY_GRACE_MS = 2_000;
const WINDOW_RUN_RESERVE_MS = 3_000;
const MAX_WINDOW_BUDGET_MS = 60_000;
const RETIRING_RETRY_MS = 250;

export interface RequestOptions {
  timeoutMs?: number;
  /** Reports the caller's deadline while the request still waits for its reply or disconnect. */
  onTimeout?: (error: ComputerUseError) => void;
  signal?: AbortSignal;
  budgetMs?: number;
}

type ObserveOptions = RequestOptions & Observation;

type ObserveResult = Omit<Results["observe"], "screenshot"> & {
  screenshot?: ScreenshotDescriptor & { png: Buffer };
};

interface BridgeOptions extends LaunchOptions {
  handshakeTimeoutMs?: number;
  includeAccess?: boolean;
  requestTimeoutMs?: number;
  locale?: string;
}

interface Reply<M extends Method> {
  result: Results[M];
  binary: Buffer;
}

interface PendingRequest {
  receiveMetadata(message: JsonObject): (binary: Buffer) => void;
  fail?: (reason: ComputerUseError) => void;
}

function validTimeout(value: number): boolean {
  return Number.isInteger(value) && value > 0 && value <= 0x7fffffff;
}

function connectionError(cause: unknown): ComputerUseError {
  return cause instanceof ComputerUseError
    ? cause
    : new ComputerUseError("connection_closed", { cause });
}

function closesConnection(error: ComputerUseError): boolean {
  return (
    error.code === "invalid_frame" ||
    error.code === "frame_limit" ||
    error.code === "connection_closed" ||
    error.code === "authentication_failed"
  );
}

export class ComputerUseBridge {
  #instanceId = "";
  #initialAccess?: HelperAccess;
  #helperPid = 0;
  #build?: number;
  #failure?: ComputerUseError;
  #lastId = 0n;
  #requests = new Map<string, PendingRequest>();
  #listeners = new Set<(error: ComputerUseError) => void>();

  private constructor(
    private readonly socket: Socket,
    private readonly timeoutMs: number,
  ) {
    const decoder = new FrameDecoder((message) => this.#receiveMetadata(message));
    const onData = (chunk: Buffer) => {
      try {
        decoder.push(chunk);
      } catch (cause) {
        this.#disconnect(connectionError(cause));
      }
    };
    socket.on("data", onData);
    socket.on("error", (cause) => this.#disconnect(connectionError(cause)));
    socket.once("end", () => {
      try {
        decoder.finish();
      } catch (cause) {
        // A helper that exits partway through a reply ends the connection. A complete
        // malformed frame still fails in `data` as a protocol error.
        this.#disconnect(new ComputerUseError("connection_closed", { cause }));
      }
      this.close();
    });
    socket.once("close", () => {
      socket.off("data", onData);
      this.close();
    });
  }

  /**
   * Joins this Mac user's one helper, starting it when none runs. A helper older than the staged
   * copy refuses new hosts and exits once no window stays bound, so the join retries until the
   * staged build answers or startup runs out.
   */
  static async launch(options: BridgeOptions): Promise<ComputerUseBridge> {
    const requestTimeout = options.requestTimeoutMs ?? 10_000;
    const handshakeTimeout = options.handshakeTimeoutMs ?? 4_000;
    const startupTimeout = options.startupTimeoutMs ?? 10_000;
    if (
      !validTimeout(requestTimeout) ||
      !validTimeout(handshakeTimeout) ||
      !validTimeout(startupTimeout)
    ) {
      throw new ComputerUseError("invalid_request");
    }
    const deadline = performance.now() + startupTimeout;
    let retry: ComputerUseError | undefined;
    for (;;) {
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) throw retry ?? new ComputerUseError("startup_timeout");
      try {
        return await ComputerUseBridge.#join(options, {
          requestTimeout,
          handshakeTimeout,
          deadline,
          kickstart: retry?.code === "connection_closed",
        });
      } catch (cause) {
        if (
          !(cause instanceof ComputerUseError) ||
          (cause.code !== "helper_outdated" && cause.code !== "connection_closed")
        )
          throw cause;
        retry = cause;
        if (performance.now() + RETIRING_RETRY_MS >= deadline) throw cause;
        await new Promise((resolve) => setTimeout(resolve, RETIRING_RETRY_MS));
        if (options.signal?.aborted) throw new ComputerUseError("request_aborted");
      }
    }
  }

  static async #join(
    options: BridgeOptions,
    timeouts: {
      requestTimeout: number;
      handshakeTimeout: number;
      deadline: number;
      kickstart: boolean;
    },
  ): Promise<ComputerUseBridge> {
    const { socket, build } = await launchHelper(
      {
        ...options,
        startupTimeoutMs: Math.max(1, Math.ceil(timeouts.deadline - performance.now())),
      },
      timeouts.kickstart,
    );
    const bridge = new ComputerUseBridge(socket, timeouts.requestTimeout);
    const abort =
      options.signal &&
      addAbortListener(options.signal, () => {
        bridge.#disconnect(new ComputerUseError("request_aborted"));
      });
    try {
      if (options.signal?.aborted) throw new ComputerUseError("request_aborted");
      const { result } = await bridge.#request(
        "hello",
        {
          locale: options.locale,
          includeAccess: options.includeAccess,
          promptCode: true,
          sessionApi: 5,
          ...(build !== undefined && { build }),
        },
        {
          timeoutMs: Math.max(
            1,
            Math.min(timeouts.handshakeTimeout, Math.ceil(timeouts.deadline - performance.now())),
          ),
        },
      );
      if (result.sessionApi !== 5 || (result.build ?? 0) < MIN_AGENT_BUILD)
        throw new ComputerUseError("unsupported_version");
      bridge.#initialAccess = result.access;
      if (options.includeAccess && !bridge.#initialAccess)
        throw new ComputerUseError("method_unavailable");
      if (bridge.#failure) throw bridge.#failure;
      bridge.#instanceId = result.instance;
      bridge.#helperPid = result.helperPid;
      bridge.#build = result.build;
      return bridge;
    } catch (cause) {
      bridge.#disconnect(connectionError(cause));
      throw cause;
    } finally {
      abort?.[Symbol.dispose]();
    }
  }

  get initialAccess(): HelperAccess | undefined {
    return this.#initialAccess;
  }

  get instanceId(): string {
    return this.#instanceId;
  }

  get helperPid(): number {
    return this.#helperPid;
  }

  /** The running helper's build, which can be newer than this host's staged copy. */
  get build(): number | undefined {
    return this.#build;
  }

  get closed(): boolean {
    return this.#failure !== undefined;
  }

  async accessStatus(
    afterRevision?: number,
    options?: RequestOptions,
  ): Promise<Results["access_status"]> {
    const { result } = await this.#request(
      "access_status",
      afterRevision === undefined ? undefined : { afterRevision },
      options,
    );
    return result;
  }

  async openPermissionGuide(): Promise<Results["open_permission_guide"]> {
    const { result } = await this.#request("open_permission_guide", undefined);
    return result;
  }

  async windows(application?: string, options?: RequestOptions): Promise<Results["windows"]> {
    const { result } = await this.#request(
      "windows",
      application === undefined ? undefined : { application },
      options,
    );
    return result;
  }

  async bind(window: number, options?: RequestOptions): Promise<Results["bind"]> {
    const { result } = await this.#request("bind", { window }, options, (bound) => {
      if (bound.window.window !== window) throw new ComputerUseError("invalid_frame");
    });
    return result;
  }

  async unbind(binding: string, options?: RequestOptions): Promise<Results["unbind"]> {
    const { result } = await this.#request("unbind", { binding }, options, (released) => {
      if (released.binding !== binding) throw new ComputerUseError("invalid_frame");
    });
    return result;
  }

  async observe(binding: string, options?: ObserveOptions): Promise<ObserveResult> {
    const { element, screenshot } = options ?? {};
    const { result, binary } = await this.#request(
      "observe",
      { binding, element, screenshot },
      options,
      (observed) => {
        if (
          observed.binding !== binding ||
          (element !== undefined && !observed.tree.startsWith(`${element} `)) ||
          Boolean(observed.screenshot) !== (screenshot === true)
        ) {
          throw new ComputerUseError("invalid_frame");
        }
      },
    );
    const { screenshot: descriptor, ...observation } = result;
    return descriptor
      ? { ...observation, screenshot: { ...descriptor, png: binary } }
      : observation;
  }

  async act(
    params: ActParams,
    options?: RequestOptions,
  ): Promise<
    Omit<Results["act"], "screenshot"> & { screenshot?: ScreenshotDescriptor & { png: Buffer } }
  > {
    const { result, binary } = await this.#request("act", params, options, (acted) => {
      const observe = params.observe;
      if (
        acted.binding !== params.binding ||
        acted.completedSteps !== params.steps.length ||
        Boolean(acted.tree) !== Boolean(observe) ||
        Boolean(acted.screenshot) !==
          (typeof observe === "object" && observe.screenshot === true) ||
        (typeof observe === "object" &&
          observe.element !== undefined &&
          !acted.tree?.startsWith(`${observe.element} `))
      ) {
        throw new ComputerUseError("invalid_frame");
      }
    });
    const { screenshot, ...action } = result;
    return screenshot ? { ...action, screenshot: { ...screenshot, png: binary } } : action;
  }

  close(): void {
    this.#disconnect(new ComputerUseError("connection_closed"));
  }

  onDisconnect(listener: (error: ComputerUseError) => void): () => void {
    if (this.#failure) listener(this.#failure);
    else this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #disconnect(error: ComputerUseError): void {
    if (this.#failure) return;
    this.#failure = error;
    this.socket.destroy();
    for (const request of this.#requests.values()) request.fail?.(error);
    this.#requests.clear();
    const listeners = [...this.#listeners];
    this.#listeners.clear();
    for (const listener of listeners) listener(error);
  }

  #receiveMetadata(message: JsonObject): (binary: Buffer) => void {
    if (this.#failure) throw this.#failure;
    if (message.id === null) {
      const error = parseResponse(message);
      if (!error.ok) throw new ComputerUseError(error.error.code);
    }
    const pending = typeof message.id === "string" ? this.#requests.get(message.id) : undefined;
    if (!pending) throw new ComputerUseError("invalid_frame");
    return pending.receiveMetadata(message);
  }

  async #request<M extends Method>(
    method: M,
    params: RequestParams[M],
    options?: RequestOptions,
    validate?: (result: Results[M]) => void,
  ): Promise<Reply<M>> {
    if (this.#failure) throw this.#failure;
    const { signal, timeoutMs = this.timeoutMs } = options ?? {};
    if (signal?.aborted) throw new ComputerUseError("request_aborted");
    if (!validTimeout(timeoutMs)) throw new ComputerUseError("invalid_request");
    if (this.#requests.size >= MAX_UNANSWERED_REQUESTS) {
      const error = new ComputerUseError("connection_closed", {
        cause: new ComputerUseError("request_timeout"),
      });
      this.#disconnect(error);
      throw error;
    }

    const id = String(++this.#lastId);
    const request = makeRequest(id, method, params);
    const queued = ["windows", "bind", "unbind", "observe", "act"].includes(method);
    const windowBudgetMs = Math.min(timeoutMs, MAX_WINDOW_BUDGET_MS);
    const frame = encodeFrame({
      ...request,
      ...(queued && {
        queueWaitMs:
          method === "act" ? windowBudgetMs : Math.max(1, windowBudgetMs - WINDOW_RUN_RESERVE_MS),
        budgetMs:
          method === "act"
            ? Math.min(windowBudgetMs, options?.budgetMs ?? Math.max(1, timeoutMs - 500))
            : windowBudgetMs,
      }),
      ...(method === "act" && { includeOccluder: true }),
    });
    const unanswered = (error: ComputerUseError) =>
      method === "act" ? new ComputerUseError("action_outcome_unknown", { cause: error }) : error;
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      let hardDeadline: NodeJS.Timeout | undefined;
      let started = false;
      const pending: PendingRequest & { finish?: (reply: Reply<M> | ComputerUseError) => void } = {
        receiveMetadata: (message) => {
          if (message.event === "started") {
            if (!queued || started || message.v !== 1 || Object.keys(message).length !== 3)
              throw new ComputerUseError("invalid_frame");
            return () => {
              started = true;
            };
          }
          const response = parseResponse(message, method);
          if (response.ok) {
            validate?.(response.result);
            return (binary) => {
              this.#requests.delete(id);
              pending.finish?.({ result: response.result, binary });
            };
          }
          const error = new ComputerUseError(response.error.code, {
            occluder: response.error.occluder,
            completedSteps: response.error.completedSteps,
          });
          if (closesConnection(error)) throw error;
          return () => {
            this.#requests.delete(id);
            pending.finish?.(error);
          };
        },
        fail: (error) => pending.finish?.(unanswered(error)),
      };

      const abort =
        signal &&
        addAbortListener(signal, () => pending.fail?.(new ComputerUseError("request_aborted")));
      pending.finish = (reply) => {
        clearTimeout(timer);
        clearTimeout(hardDeadline);
        abort?.[Symbol.dispose]();
        pending.finish = undefined;
        pending.fail = undefined;
        if (reply instanceof ComputerUseError) reject(reply);
        else resolve(reply);
      };

      timer = setTimeout(() => {
        const error = new ComputerUseError("request_timeout");
        if (options?.onTimeout) options.onTimeout(unanswered(error));
        else if (!queued || started) pending.finish?.(unanswered(error));
      }, timeoutMs);
      // The helper times its queue from receipt. Allow its queue_timeout to reach this socket.
      if (queued || options?.onTimeout) {
        hardDeadline = setTimeout(
          () => this.#disconnect(new ComputerUseError("request_timeout")),
          Math.min(timeoutMs + HELPER_REPLY_GRACE_MS, 0x7fffffff),
        );
      }
      this.#requests.set(id, pending);
      try {
        this.socket.write(frame);
      } catch (cause) {
        this.#disconnect(connectionError(cause));
      }
    });
  }
}

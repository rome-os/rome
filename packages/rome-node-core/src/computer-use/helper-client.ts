import { execFile } from "node:child_process";
import { addAbortListener, once } from "node:events";
import { lstatSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { COMPUTER_USE_PROTOCOL, type LeaseEndReason } from "./contract.js";
import { encodeFrame, FrameDecoder } from "./frames.js";
import { HELPER_LABEL, HELPER_REQUIREMENT, helperSocketPath } from "./paths.js";
import {
  type Caller,
  ComputerUseError,
  type JsonObject,
  makeRequest,
  type Method,
  parseMessage,
  type RequestParams,
  type Results,
  type ScreenshotDescriptor,
} from "./protocol.js";

const run = promisify(execFile);
const MAX_UNANSWERED_REQUESTS = 256;
const REQUEST_TIMEOUT_MS = 10_000;
/** `hello` and turning Allow any caller on can wait for the person at Touch ID or the password. */
const AUTHENTICATION_TIMEOUT_MS = 180_000;

export interface RequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ConnectOptions {
  caller: Caller;
  locale?: string;
  socketPath?: string;
  signal?: AbortSignal;
  requestTimeoutMs?: number;
  /** Checks that the program at the other end of the socket is the signed helper. */
  verifyPeer?: (signal: AbortSignal) => Promise<void>;
  /**
   * Keeps the connection when the helper does not admit it, for the calls it still takes from
   * such a caller: asking for Allow any caller, and turning it or the switch off.
   */
  allowUnadmitted?: boolean;
  /**
   * False opens a connection that never raises the Allow any caller question, for passive reads
   * such as `state` and the stop-mark watch. An unadmitted caller is then refused at once.
   */
  ask?: boolean;
}

export type ObserveResult = Omit<Results["observe"], "screenshot"> & {
  screenshot?: ScreenshotDescriptor & { png: Buffer };
};

interface Pending {
  method: Method;
  receive(message: JsonObject): (binary: Buffer) => void;
  fail(error: ComputerUseError): void;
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
    error.code === "upgrade_required" ||
    error.code === "connection_closed"
  );
}

/**
 * Refuses a socket another user could have put there: its folder must be this user's and closed to
 * others, and the socket must be this user's too.
 */
export function checkSocket(path: string): void {
  const uid = process.getuid?.();
  const folder = lstatSync(dirname(path), { throwIfNoEntry: false });
  if (!folder) throw new ComputerUseError("helper_unavailable");
  const socket = lstatSync(path, { throwIfNoEntry: false });
  if (!socket) throw new ComputerUseError("helper_unavailable");
  if (
    !folder.isDirectory() ||
    folder.uid !== uid ||
    (folder.mode & 0o777) !== 0o700 ||
    !socket.isSocket() ||
    socket.uid !== uid ||
    (socket.mode & 0o077) !== 0
  )
    throw new ComputerUseError("unsafe_socket");
}

/**
 * Checks the helper launchd runs for this user against the helper's designated requirement, with
 * its generation. Node cannot read the peer of a Unix socket, so this checks launchd's process for
 * the agent, which is the only program meant to serve the socket.
 */
export async function verifySignedHelper(signal: AbortSignal): Promise<void> {
  try {
    const { stdout } = await run(
      "/bin/launchctl",
      ["print", `gui/${process.getuid!()}/${HELPER_LABEL}`],
      { signal, encoding: "utf8" },
    );
    const pid = /^\s*pid = (\d+)$/m.exec(stdout)?.[1];
    if (!pid) throw new Error("The helper is not running");
    await run("/usr/bin/codesign", ["--verify", `-R=${HELPER_REQUIREMENT}`, pid], { signal });
  } catch (cause) {
    if (signal.aborted) throw new ComputerUseError("request_timeout", { cause });
    throw new ComputerUseError("invalid_helper_bundle", { cause });
  }
}

/** One connection to the helper of this Mac user, after `hello` admitted it. */
export class HelperConnection {
  #via?: Results["hello"]["via"];
  #stopMark = "";
  #failure?: ComputerUseError;
  #lastId = 0n;
  #requests = new Map<string, Pending>();
  #closeListeners = new Set<(error: ComputerUseError) => void>();
  #markListeners = new Set<(mark: string) => void>();
  #leaseListeners = new Set<(chat: string, reason: LeaseEndReason) => void>();

  private constructor(
    private readonly socket: Socket,
    private readonly timeoutMs: number,
  ) {
    const decoder = new FrameDecoder((message) => this.#receive(message));
    socket.on("data", (chunk: Buffer) => {
      try {
        decoder.push(chunk);
      } catch (cause) {
        this.#disconnect(connectionError(cause));
      }
    });
    socket.on("error", (cause) => this.#disconnect(connectionError(cause)));
    socket.once("close", () => this.close());
  }

  static async open(options: ConnectOptions): Promise<HelperConnection> {
    const timeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
    if (!validTimeout(timeoutMs)) throw new ComputerUseError("invalid_request");
    const path = options.socketPath ?? helperSocketPath();
    const signal = AbortSignal.any([
      ...(options.signal ? [options.signal] : []),
      AbortSignal.timeout(AUTHENTICATION_TIMEOUT_MS),
    ]);
    checkSocket(path);
    const socket = createConnection(path);
    try {
      await once(socket, "connect", { signal });
    } catch (cause) {
      socket.destroy();
      if (options.signal?.aborted) throw new ComputerUseError("request_aborted", { cause });
      throw new ComputerUseError("helper_unavailable", { cause });
    }
    const connection = new HelperConnection(socket, timeoutMs);
    try {
      await (options.verifyPeer ?? verifySignedHelper)(signal);
      const hello = connection.#request(
        "hello",
        {
          protocol: COMPUTER_USE_PROTOCOL,
          caller: options.caller,
          ...(options.locale && { locale: options.locale }),
          ...(options.ask === false && { ask: false as const }),
        },
        { timeoutMs: AUTHENTICATION_TIMEOUT_MS, signal },
      );
      const admitted = await hello.catch((error) => {
        if (
          options.allowUnadmitted &&
          error instanceof ComputerUseError &&
          error.code === "not_admitted"
        )
          return undefined;
        throw error;
      });
      if (!admitted) return connection;
      const { result } = admitted;
      if (result.protocol !== COMPUTER_USE_PROTOCOL)
        throw new ComputerUseError("upgrade_required", {
          details: { update: result.protocol < COMPUTER_USE_PROTOCOL ? "helper" : "caller" },
        });
      connection.#via = result.via;
      connection.#stopMark ||= result.stopMark;
      return connection;
    } catch (cause) {
      connection.#disconnect(connectionError(cause));
      throw cause;
    }
  }

  get stopMark(): string {
    return this.#stopMark;
  }

  /** How the helper admitted this connection, or undefined when it did not. */
  get admittedVia(): Results["hello"]["via"] | undefined {
    return this.#via;
  }

  get closed(): boolean {
    return this.#failure !== undefined;
  }

  onClose(listener: (error: ComputerUseError) => void): () => void {
    if (this.#failure) listener(this.#failure);
    else this.#closeListeners.add(listener);
    return () => this.#closeListeners.delete(listener);
  }

  /** Hears each new stop mark the helper sends. */
  onStopMark(listener: (mark: string) => void): () => void {
    this.#markListeners.add(listener);
    return () => this.#markListeners.delete(listener);
  }

  onLeaseEnded(listener: (chat: string, reason: LeaseEndReason) => void): () => void {
    this.#leaseListeners.add(listener);
    return () => this.#leaseListeners.delete(listener);
  }

  async call<M extends Exclude<Method, "hello" | "observe">>(
    method: M,
    params: RequestParams[M],
    options?: RequestOptions,
  ): Promise<Results[M]> {
    const timeoutMs =
      method === "allow_any_caller" && (params as RequestParams["allow_any_caller"]).on
        ? AUTHENTICATION_TIMEOUT_MS
        : undefined;
    return (await this.#request(method, params, { timeoutMs, ...options })).result;
  }

  async observe(
    params: RequestParams["observe"],
    options?: RequestOptions,
  ): Promise<ObserveResult> {
    const { result, binary } = await this.#request("observe", params, options);
    if (
      result.binding !== params.binding ||
      (params.element !== undefined && result.tree.ref !== params.element) ||
      Boolean(result.screenshot) !== (params.screenshot === true)
    ) {
      this.#disconnect(new ComputerUseError("invalid_frame"));
      throw new ComputerUseError("invalid_frame");
    }
    const { screenshot, ...observation } = result;
    return screenshot
      ? { ...observation, screenshot: { ...screenshot, png: binary } }
      : observation;
  }

  close(): void {
    this.#disconnect(new ComputerUseError("connection_closed"));
  }

  #disconnect(error: ComputerUseError): void {
    if (this.#failure) return;
    this.#failure = error;
    this.socket.destroy();
    for (const request of this.#requests.values()) request.fail(error);
    this.#requests.clear();
    const listeners = [...this.#closeListeners];
    this.#closeListeners.clear();
    this.#markListeners.clear();
    this.#leaseListeners.clear();
    for (const listener of listeners) listener(error);
  }

  #receive(message: JsonObject): (binary: Buffer) => void {
    if (this.#failure) throw this.#failure;
    const pending = typeof message.id === "string" ? this.#requests.get(message.id) : undefined;
    if (pending) return pending.receive(message);
    const parsed = parseMessage(message);
    if (parsed.kind === "event") {
      const { event } = parsed;
      return () => {
        if (event.event === "stop_mark") {
          if (event.mark === this.#stopMark) return;
          this.#stopMark = event.mark;
          for (const listener of this.#markListeners) listener(event.mark);
        } else for (const listener of this.#leaseListeners) listener(event.chat, event.reason);
      };
    }
    // A failure with no request to answer, such as an unreadable frame, ends the connection.
    throw parsed.kind === "failure" ? parsed.error : new ComputerUseError("invalid_frame");
  }

  #request<M extends Method>(
    method: M,
    params: RequestParams[M],
    options: RequestOptions = {},
  ): Promise<{ result: Results[M]; binary: Buffer }> {
    if (this.#failure) return Promise.reject(this.#failure);
    const { signal, timeoutMs = this.timeoutMs } = options;
    if (signal?.aborted) return Promise.reject(new ComputerUseError("request_aborted"));
    if (!validTimeout(timeoutMs)) return Promise.reject(new ComputerUseError("invalid_request"));
    if (this.#requests.size >= MAX_UNANSWERED_REQUESTS) {
      const error = new ComputerUseError("connection_closed", {
        cause: new ComputerUseError("request_timeout"),
      });
      this.#disconnect(error);
      return Promise.reject(error);
    }
    const id = String(++this.#lastId);
    let frame: Buffer;
    try {
      const request = makeRequest(id, method, params);
      frame = encodeFrame(method === "act" ? { ...request, includeOccluder: true } : request);
    } catch (error) {
      return Promise.reject(error);
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (outcome: { result: Results[M]; binary: Buffer } | ComputerUseError) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        abort?.[Symbol.dispose]();
        if (outcome instanceof ComputerUseError) reject(outcome);
        else resolve(outcome);
      };
      const pending: Pending = {
        method,
        receive: (message) => {
          const parsed = parseMessage(message, method);
          if (parsed.kind === "event") throw new ComputerUseError("invalid_frame");
          if (parsed.kind === "failure") {
            if (closesConnection(parsed.error)) {
              finish(parsed.error);
              throw parsed.error;
            }
            return () => {
              this.#requests.delete(id);
              finish(parsed.error);
            };
          }
          const result = parsed.result as Results[M];
          return (binary) => {
            this.#requests.delete(id);
            finish({ result, binary });
          };
        },
        // An act whose connection dropped may or may not have reached the app.
        fail: (error) =>
          finish(
            method === "act"
              ? new ComputerUseError("action_outcome_unknown", { cause: error })
              : error,
          ),
      };
      // A timed-out id still owns its reply until the helper answers it.
      const timer = setTimeout(
        () => pending.fail(new ComputerUseError("request_timeout")),
        timeoutMs,
      );
      const abort =
        signal && addAbortListener(signal, () => finish(new ComputerUseError("request_aborted")));
      this.#requests.set(id, pending);
      try {
        this.socket.write(frame);
      } catch (cause) {
        this.#disconnect(connectionError(cause));
      }
    });
  }
}

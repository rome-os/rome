// Rome Node as the devices module uses it: each request once, its outcome typed.
// Each use opens a client of its own and closes it, so none outlives its use or
// stays tied to a Rome Node that was since restarted with another version.
// Closing it never stops Rome Node or cancels what a device runs.

import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CallerConfigurationError,
  createNodeClient,
  DaemonVersionError,
  DeviceActionError,
  type DevicesStatus,
  nodeConfigFromEnvironment,
} from "@rome-os/node-core/client";
import type { ComputerBytes } from "@rome-os/node-core";
import { Clock, Data, Effect } from "effect";
import type { DeviceCall, ToolResult } from "./devices.js";
import { fileBlock, inNewFolder, nameOf, sendable } from "./files.js";
import {
  failureOf,
  NoAnswerError,
  NotRunError,
  notRun,
  resultOf,
  SERVICE,
  unavailable,
} from "./outcomes.js";

type Client = ReturnType<typeof createNodeClient>;

/** A device as Rome Cloud's list has it. */
export interface ListedDevice {
  readonly id: string;
  readonly name: string;
  readonly platform?: string;
  /** When its sign-in last reached Rome Cloud, in milliseconds. */
  readonly lastUsedAt?: number;
}

/** Rome Cloud's list could not be read. */
export class NotListed extends Data.TaggedError("NotListed")<{ cause?: unknown }> {}

/** A check of who is online, no older than this, is not made again. */
const FRESH_MS = 10_000;
/** How long to wait for a newer check. Rome Node gives a device three seconds to
 *  answer, and this waits longer, so that one that hangs hides no other. */
const CHECK_WAIT = "4 seconds";
/** An older check says nothing about now. */
const TOO_OLD_MS = 60_000;

/** How long a device has to say what it lets Rome do. Rome Node may have to
 *  connect first. */
const INFO_WAIT = "15 seconds";

const silent = (name: string) => unavailable(`${name} did not say what it lets Rome do.`);

const checkedAgo = (status: DevicesStatus) =>
  Effect.map(Clock.currentTimeMillis, (now) => now - Date.parse(status.checkedAt));

/** Runs `use` with a client that lives as long as it. */
export function withRomeNode<A, E>(
  use: (node: RomeNode) => Effect.Effect<A, E>,
  createClient: () => Client = () => createNodeClient(nodeConfigFromEnvironment(process.env)),
): Effect.Effect<A, E> {
  return Effect.acquireUseRelease(
    Effect.sync(createClient),
    (client) => use(new RomeNode(client)),
    (client) => Effect.sync(() => client.disconnect()),
  );
}

/** The client takes no signal: a call it sent stays with the device when its
 *  caller is interrupted. */
export class RomeNode {
  constructor(private readonly client: Client) {}

  /** Whether Rome Node runs. Asking does not start it. */
  readonly running: Effect.Effect<boolean> = Effect.tryPromise(() =>
    this.client.getConnectionStatus(),
  ).pipe(
    Effect.map((status) => status !== null),
    Effect.catch(() => Effect.succeed(false)),
  );

  /** Fails with why Rome Node did not take a request, for an error that a client
   *  threw before it sent one. `otherwise` is for when Rome Node runs. */
  unusable(error: unknown, otherwise = reasonOf(error)): Effect.Effect<never, NotRunError> {
    const setup = setupFault(error);
    if (setup) return Effect.fail(unavailable(setup));
    if (error instanceof DeviceActionError) return Effect.fail(unavailable(otherwise));
    return Effect.flatMap(this.running, (running) =>
      Effect.fail(unavailable(running ? otherwise : SERVICE.notRunning)),
    );
  }

  /** Rome Cloud's list of the account's devices, read now. Starts Rome Node. */
  readonly devices: Effect.Effect<readonly ListedDevice[], NotListed> = Effect.tryPromise({
    try: () => this.client.listDevices(),
    catch: (cause) => new NotListed({ cause }),
  }).pipe(
    Effect.map(({ items }) =>
      items.map(({ id, device_name: name, platform, last_used_at: used }) => {
        const lastUsedAt = typeof used === "string" ? Date.parse(used) : Number.NaN;
        return {
          id,
          name: typeof name === "string" ? name : id,
          ...(typeof platform === "string" ? { platform } : {}),
          ...(Number.isNaN(lastUsedAt) ? {} : { lastUsedAt }),
        };
      }),
    ),
  );

  /** Who is online, as checked in the last minute, or undefined. Rome Node
   *  answers with its last check at once and starts a new one, so this asks
   *  again until the new one is there or the wait is over. */
  readonly status: Effect.Effect<DevicesStatus | undefined> = Effect.suspend(() => {
    let last: DevicesStatus | null = null;
    const check = Effect.gen({ self: this }, function* () {
      while (true) {
        last = yield* Effect.tryPromise(() => this.client.getDevicesStatus());
        if (!last || (yield* checkedAgo(last)) < FRESH_MS) return;
        yield* Effect.sleep("250 millis");
      }
    });
    return check.pipe(
      Effect.timeout(CHECK_WAIT),
      Effect.catch(() => Effect.void),
      Effect.andThen(
        Effect.gen(function* () {
          return last && (yield* checkedAgo(last)) < TOO_OLD_MS ? last : undefined;
        }),
      ),
    );
  });

  /** Sends one call. `name` is the device's, for the answer's words, and `bytes`
   *  says how those of the tool travel. */
  run(
    call: DeviceCall,
    name: string,
    bytes?: ComputerBytes,
  ): Effect.Effect<ToolResult, NotRunError | NoAnswerError> {
    if (bytes?.by === "copy") return this.#copy(call, name, bytes);
    if (bytes?.by === "frame") return this.#runWithFile(call, name, bytes.type);
    return this.#runText(call, name);
  }

  #runText(call: DeviceCall, name: string): Effect.Effect<ToolResult, NotRunError | NoAnswerError> {
    return Effect.tryPromise({
      try: () => this.client.run(call.device, call.tool, call.args),
      // Once a call is out, the client answers with a code. It throws only
      // when it could not reach or start Rome Node to begin with.
      catch: (error) => error,
    }).pipe(
      Effect.catch((error) => this.unusable(error)),
      Effect.flatMap((response) =>
        response.ok
          ? Effect.succeed(resultOf(response.result))
          : failed(response.error, { device: name, tool: call.tool }),
      ),
    );
  }

  /** The answer comes with bytes, or without: they become a file of `type`. */
  #runWithFile(call: DeviceCall, name: string, type: string) {
    return Effect.tryPromise({
      try: () => this.client.runBinary(call.device, call.tool, call.args),
      catch: (error) => error,
    }).pipe(
      Effect.catch((error) => this.unusable(error)),
      Effect.flatMap(({ response, body }) => {
        if (!response.ok) return failed(response.error, { device: name, tool: call.tool });
        const result = resultOf(response.result);
        if (body.byteLength === 0) return Effect.succeed(result);
        return inNewFolder((folder) => {
          const path = join(folder, `${call.tool}.${type.split("/")[1]}`);
          return Effect.map(
            Effect.tryPromise(() => writeFile(path, body)),
            (): ToolResult => ({
              ...result,
              content: [...result.content, fileBlock(path, body.byteLength, type)],
            }),
          );
        }).pipe(
          Effect.catchTag("UnknownError", (error) =>
            Effect.fail(
              new NoAnswerError({
                message: `${name} ran ${call.tool}, but Rome could not keep the file it answered with: ${reasonOf(error.cause)}`,
                cause: error,
              }),
            ),
          ),
        );
      }),
    );
  }

  /** Copies the call's file, which Rome Node checks by its size and SHA-256. A
   *  file where it goes is replaced only once the whole copy arrived. */
  #copy(
    call: DeviceCall,
    name: string,
    bytes: Extract<ComputerBytes, { by: "copy" }>,
  ): Effect.Effect<ToolResult, NotRunError | NoAnswerError> {
    const remotePath = String(call.args[bytes.path]);
    /** What fails on Rome's side of the copy. */
    const ownFault = bytes.direction === "push" ? "read_failed" : "write_failed";
    const copied = (
      localPath: string,
      answer: (copy: { bytes: number; sha256: string }) => ToolResult,
    ) =>
      Effect.tryPromise({
        try: () =>
          this.client.copy({
            direction: bytes.direction,
            localPath,
            deviceId: call.device,
            remotePath,
          }),
        catch: (error) => error,
      }).pipe(
        Effect.map(({ bytes, sha256 }) => answer({ bytes, sha256 })),
        Effect.catch((error) =>
          !(error instanceof DeviceActionError)
            ? this.unusable(error)
            : error.code === ownFault
              ? Effect.fail(
                  notRun(
                    "unavailable",
                    `Rome's own disk failed, so ${call.tool} changed nothing on ${name}. ${error.message}`,
                  ),
                )
              : failed(copyErrorOf(error), { device: name, tool: call.tool }),
        ),
      );
    if (bytes.direction === "push") {
      const file = String(call.args[bytes.file]);
      return Effect.andThen(
        sendable(file),
        copied(file, (copy) => resultOf({ path: remotePath, ...copy })),
      );
    }
    return inNewFolder((folder) => {
      const file = join(folder, nameOf(remotePath));
      return copied(file, (copy) => ({
        content: [fileBlock(file, copy.bytes)],
        structuredContent: copy,
      }));
    }).pipe(
      Effect.catchTag("UnknownError", (error) => Effect.fail(unavailable(reasonOf(error.cause)))),
    );
  }

  /** What the device says of itself, `system.info`. Changes nothing there. */
  info(device: string, name: string): Effect.Effect<unknown, NotRunError> {
    return this.run({ device, tool: "system.info", args: {} }, name).pipe(
      Effect.map(({ structuredContent }) => structuredContent),
      Effect.timeout(INFO_WAIT),
      Effect.catchTags({
        NoAnswer: () => Effect.fail(silent(name)),
        TimeoutError: () => Effect.fail(silent(name)),
      }),
    );
  }

  rename(device: string, name: string) {
    return this.#manage(() => this.client.renameDevice(device, name), device);
  }

  remove(device: string) {
    return this.#manage(() => this.client.removeDevice(device), device);
  }

  /** A change to the account's list, which Rome Cloud makes without the device. */
  #manage(
    request: () => Promise<void>,
    device: string,
  ): Effect.Effect<void, NotRunError | NoAnswerError> {
    return Effect.tryPromise({
      try: request,
      catch: (error) => {
        const setup = setupFault(error);
        if (setup) return unavailable(setup);
        if (error instanceof DeviceActionError) {
          if (error.code === "device_not_found")
            return notRun("no_such_device", `There is no device with the id "${device}".`);
          if (error.code === "invalid_device_name" || error.code === "invalid_request")
            return notRun("bad_arguments", error.message);
          // Rome Cloud no longer takes this Rome's sign-in, so it changed nothing.
          if (error.code === "invalid_device_session") return unavailable(error.message);
        }
        return new NoAnswerError({
          message:
            "Rome Cloud did not confirm the change, so it may or may not have happened. Look at the list of devices before you try again.",
          cause: error,
        });
      },
    });
  }
}

/** How a call ended that was answered with an error code. */
function failed(
  error: Parameters<typeof failureOf>[0],
  call: Parameters<typeof failureOf>[1],
): Effect.Effect<ToolResult, NotRunError | NoAnswerError> {
  const failure = failureOf(error, call);
  return failure instanceof NotRunError || failure instanceof NoAnswerError
    ? Effect.fail(failure)
    : Effect.succeed(failure);
}

/** The error of a copy, in the codes of a call. One that lost the device, or
 *  waited in vain for it, may have ended there before its last word came. */
function copyErrorOf({ code, message }: DeviceActionError) {
  if (code === "connection_lost" || code === "timeout") return { code: "unknown_outcome", message };
  if (code === "unsupported_device") return { code: "unsupported_action", message };
  return { code, message };
}

const setupFault = (error: unknown): string | undefined => {
  if (error instanceof DaemonVersionError) return SERVICE.otherVersion;
  return error instanceof CallerConfigurationError && error.code === "not_configured"
    ? SERVICE.notSetUp
    : undefined;
};

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

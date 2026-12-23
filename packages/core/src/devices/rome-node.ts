// Rome Node as the devices module uses it: each request once, its outcome typed.
// Each use opens a client of its own and closes it, so none outlives its use or
// stays tied to a Rome Node that was since restarted with another version.
// Closing it never stops Rome Node or cancels what a device runs.

import {
  CallerConfigurationError,
  createNodeClient,
  DaemonVersionError,
  DeviceActionError,
  type DevicesStatus,
  nodeConfigFromEnvironment,
} from "@rome-os/node-core/client";
import { Clock, Data, Effect } from "effect";
import type { ToolResult } from "./devices.js";
import {
  failureOf,
  NoAnswerError,
  NotRunError,
  notRun,
  resultOf,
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

  /** Sends one call. `name` is the device's, for the answer's words. */
  run(
    call: { device: string; tool: string; args: Record<string, unknown> },
    name: string,
  ): Effect.Effect<ToolResult, NotRunError | NoAnswerError> {
    return Effect.tryPromise({
      try: () => this.client.run(call.device, call.tool, call.args),
      // Once a call is out, the client answers with a code. It throws only
      // when it could not reach or start Rome Node to begin with.
      catch: (error) => unavailable(reasonOf(error)),
    }).pipe(
      Effect.flatMap((response) => {
        if (response.ok) return Effect.succeed(resultOf(response.result));
        const failure = failureOf(response.error, { device: name, tool: call.tool });
        return failure instanceof NotRunError || failure instanceof NoAnswerError
          ? Effect.fail(failure)
          : Effect.succeed(failure);
      }),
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
        if (error instanceof CallerConfigurationError || error instanceof DaemonVersionError)
          return unavailable(reasonOf(error));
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

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

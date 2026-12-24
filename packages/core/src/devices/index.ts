// The implementation of Devices. It joins two sources: Rome Cloud's list, which
// says which devices there are, and the devices' own reports, which say what
// each lets Rome do. A device that does not report by itself is asked.

import { Ajv2020 } from "ajv/dist/2020.js";
import { Clock, Effect, Fiber, Result } from "effect";
import type { DrizzleDb } from "../db/index.js";
import { createLogger } from "../logger.js";
import { reportOfAnswer } from "./answers.js";
import type { Device, DeviceCall, Devices, DeviceTool } from "./devices.js";
import { notRun } from "./outcomes.js";
import {
  type KnownReport,
  type ReportedAbility,
  type Reported,
  reportsOf,
  storedReportOf,
  withoutTools,
} from "./reports.js";
import { DeviceConnectionsRepository } from "./repository.js";
import { type ListedDevice, type RomeNode, withRomeNode } from "./rome-node.js";

const log = createLogger("devices");

/** How long `list()` waits for the devices it asks. */
const ANSWERS_WAIT = "3 seconds";

export interface DevicesDeps {
  db: DrizzleDb;
  /** Turns off the synced data of an app install that no device has anymore.
   *  The data stays. */
  turnOffSyncedData: (installId: string) => void;
  /** Tests give the client of a Rome Node of their own. */
  createClient?: Parameters<typeof withRomeNode>[1];
}

/** `tools()` and `receiveReport()` never wait: they read and write only what
 *  Rome keeps, so `Effect.runSync` runs them. `list()` asks Rome Cloud, and
 *  waits up to four seconds more to learn who is online and what the devices
 *  that do not report let Rome do. A later answer is still kept. */
export function createDevices(deps: DevicesDeps): Devices {
  const store = new DeviceConnectionsRepository(deps.db);
  const withNode = <A, E>(use: (node: RomeNode) => Effect.Effect<A, E>) =>
    withRomeNode(use, deps.createClient);

  // The last list Rome Cloud gave, and when it was asked for. An answer that
  // was asked for earlier never replaces it.
  let known: { at: number; devices: readonly ListedDevice[] } | undefined;
  // The ids removed here, which are never used again. A list asked for before
  // the removal, or a late report, does not bring one back.
  const removed = new Set(store.removedIds());

  const refresh = (node: RomeNode) =>
    Effect.gen(function* () {
      const at = yield* Clock.currentTimeMillis;
      const devices = yield* node.devices;
      if (!known || at >= known.at) known = { at, devices };
      return devices;
    });

  /** The devices there are, with their reports. One that reported after the
   *  list was asked for may be too new for it. */
  const current = (): readonly (ListedDevice & { report?: Reported })[] => {
    const reports = reportsOf(store.list());
    const listed = known?.devices ?? [];
    const ids = new Set(listed.map(({ id }) => id));
    const newer = [...reports.values()].filter(
      ({ device, at }) => !ids.has(device) && (!known || at >= known.at),
    );
    const all = [
      ...listed.map((device) => ({ ...device, report: reports.get(device.id) })),
      ...newer.map((report) => ({
        id: report.device,
        name: report.name ?? report.device,
        ...(report.platform ? { platform: report.platform } : {}),
        report,
      })),
    ];
    return all.filter(({ id }) => !removed.has(id));
  };

  const keep = (report: KnownReport) =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      // A row of a removed device would keep its install's synced data on.
      if (removed.has(report.device)) return;
      const listed = known?.devices.find(({ id }) => id === report.device);
      store.report(storedReportOf(report, listed, store.list()), now);
    });

  /** Asks a device what it lets Rome do, and keeps the answer as its report. */
  const ask = (node: RomeNode, { id, name }: ListedDevice) =>
    Effect.gen(function* () {
      const info = yield* node.info(id, name);
      // It may have been removed, or have reported by itself, meanwhile.
      const device = current().find((each) => each.id === id);
      if (!device || reportsItself(device)) return;
      const report = reportOfAnswer(id, info, device.report);
      if (report) yield* keep(report);
    });

  /** Asks every device that has to be asked, with a client of its own, so that
   *  it may go on after whoever waits for it. */
  const askAll = withNode((node) =>
    Effect.forEach(
      current().filter((device) => !reportsItself(device)),
      (device) => Effect.result(ask(node, device)),
      { concurrency: "unbounded", discard: true },
    ),
  ).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() => log.warn("could not keep what the devices answered", { cause })),
    ),
  );

  const answered = Effect.gen(function* () {
    const asking = yield* Effect.forkDetach(askAll);
    yield* Effect.timeoutOption(Fiber.await(asking), ANSWERS_WAIT);
  });

  const noSuchDevice = (id: string) =>
    notRun(
      "no_such_device",
      `There is no device with the id "${id}". ${
        current()
          .map((device) => `${device.name} is ${device.id}.`)
          .join(" ") || "No device is signed in."
      }`,
    );

  const callTool = (call: DeviceCall) =>
    withNode((node) =>
      Effect.gen(function* () {
        const present = store.presentIds().get(call.device);
        if (present)
          return yield* notRun(
            "no_such_device",
            `The device signed in again, so "${call.device}" is no longer its id. It is ${present} now.`,
          );
        const find = () => current().find(({ id }) => id === call.device);
        let device = find();
        if (!device) {
          yield* refresh(node).pipe(
            Effect.catchTag("NotListed", ({ cause }) =>
              node.unusable(cause, "Rome could not read the list of devices from Rome Cloud."),
            ),
          );
          device = find();
        }
        if (!device) return yield* noSuchDevice(call.device);
        const { name } = device;
        let found = toolOf(device.report, call.tool);
        // What it said last may be out of date.
        if (!found?.ability.on && !reportsItself(device)) {
          yield* ask(node, device);
          device = find() ?? device;
          found = toolOf(device.report, call.tool);
        }
        if (!found) {
          const names = (device.report?.abilities ?? [])
            .flatMap(({ on, tools }) => (on ? tools : []))
            .map((each) => each.name);
          return yield* notRun(
            "unknown_tool",
            `${name} has no tool ${call.tool}. It has ${names.join(", ") || "none"}.`,
          );
        }
        const { ability, tool } = found;
        if (!ability.on) return yield* isOff(ability, name);
        const wrong = misfit(call.args, tool.inputSchema);
        if (wrong)
          return yield* notRun("bad_arguments", `The arguments do not fit ${call.tool}: ${wrong}.`);

        return yield* node.run(call, name, tool.bytes).pipe(
          Effect.catchTag("NotRun", (failure) =>
            Effect.gen(function* () {
              // A computer that was switched off since its last answer names no
              // file transfers, as an old one does.
              if (failure.reason === "unknown_tool" && !reportsItself(device)) {
                yield* Effect.ignore(ask(node, device));
                const now = toolOf(find()?.report, call.tool);
                return yield* now && !now.ability.on ? isOff(now.ability, name) : failure;
              }
              // Offline may also be a device that was removed elsewhere.
              if (failure.reason !== "offline") return yield* failure;
              const listed = yield* Effect.result(refresh(node));
              return yield* Result.isSuccess(listed) && !find()
                ? noSuchDevice(call.device)
                : failure;
            }),
          ),
        );
      }),
    );

  const remove = (id: string) =>
    withNode(
      (node) =>
        Effect.gen(function* () {
          const isListed = Effect.result(
            Effect.map(refresh(node), (devices) => devices.some((device) => device.id === id)),
          );
          const before = yield* isListed;
          yield* node.remove(id).pipe(
            // A lost answer counts as done when Rome Cloud listed the device
            // before and lists it no more.
            Effect.catchTag("NoAnswer", (failure) =>
              Effect.gen(function* () {
                if (Result.isFailure(before) || !before.success) return yield* failure;
                const after = yield* isListed;
                if (Result.isFailure(after) || after.success) return yield* failure;
              }),
            ),
            // It was removed before, unconfirmed or in another place. What Rome
            // still keeps of it goes now.
            Effect.catchTag("NotRun", (failure) =>
              failure.reason === "no_such_device" && store.holds(id)
                ? Effect.void
                : Effect.fail(failure),
            ),
          );
          removed.add(id);
          for (const installId of store.removeDevice(id).orphanedOrigins)
            deps.turnOffSyncedData(installId);
        }),
      // A stop between Rome Cloud's part and Rome's would leave the synced
      // data of a removed device on.
    ).pipe(Effect.uninterruptible);

  return {
    list: () =>
      withNode((node) =>
        Effect.gen(function* () {
          // Rome Node that someone stopped stays stopped.
          const status = (yield* node.running)
            ? (yield* Effect.all(
                [Effect.andThen(Effect.result(refresh(node)), answered), node.status],
                { concurrency: "unbounded" },
              ))[1]
            : undefined;
          const checks = new Map(status?.devices.map((device) => [device.id, device]));
          const presentIds = [...store.presentIds()];
          return current().map(({ report, lastUsedAt, ...device }): Device => {
            const lastSeenAt = Math.max(report?.at ?? 0, lastUsedAt ?? 0);
            const formerIds = presentIds.flatMap(([former, id]) =>
              id === device.id ? [former] : [],
            );
            const check = checks.get(device.id);
            return {
              ...device,
              ...(check && check.status !== "unknown"
                ? { online: check.status === "connected" }
                : {}),
              ...(check?.audit?.state === "unavailable"
                ? { problem: "It cannot write its log of what Rome asks, so it runs nothing." }
                : {}),
              ...(report?.needsUpdate ? { needsUpdate: true } : {}),
              ...(lastSeenAt ? { lastSeenAt: new Date(lastSeenAt).toISOString() } : {}),
              ...(report?.installId ? { installId: report.installId } : {}),
              ...(formerIds.length > 0 ? { formerIds } : {}),
              abilities: report?.abilities.map(withoutTools) ?? [],
            };
          });
        }),
      ),
    tools: () => Effect.sync(() => toolsOf(current().flatMap(({ report }) => report ?? []))),
    callTool,
    rename: (id, name) =>
      Effect.map(
        withNode((node) => node.rename(id, name)),
        () => {
          // The next report is stored with the name in this list.
          if (!known) return;
          const devices = known.devices.map((device) =>
            device.id === id ? { ...device, name: name.trim() } : device,
          );
          known = { ...known, devices };
        },
      ),
    remove,
    receiveReport: keep,
  };
}

/** Whether the device tells Rome by itself what it lets Rome do: its app says
 *  which install it is. An older app that does not is asked in vain. */
const reportsItself = ({ report }: { report?: Reported }) => report?.installId !== undefined;

const isOff = ({ title, offBecause }: ReportedAbility, name: string) =>
  notRun("off", `${title} is off on ${name}: ${TO_TURN_ON[offBecause ?? "unsaid"]}`);

/** Why an ability is off, and the one step that helps. */
const TO_TURN_ON = {
  switched_off: "it is switched off there. The person turns it on in the Rome app on that device.",
  not_allowed:
    "the device's system does not allow it. The person allows it in that device's own settings.",
  unsaid:
    "it is switched off there, or the device's system does not allow it. The person turns it on in the Rome app on that device, or allows it in the device's own settings.",
};

/** The tool a call names, with its ability: one that is on, if any is. */
function toolOf(report: Reported | undefined, name: string) {
  const having = (report?.abilities ?? []).flatMap((ability) => {
    const tool = ability.tools.find((each) => each.name === name);
    return tool ? [{ ability, tool }] : [];
  });
  return having.find(({ ability }) => ability.on) ?? having[0];
}

/** Each tool of an ability that is on, once. Devices with different versions of
 *  the app may describe it differently: the last report's words stand, and it
 *  only reads if it only reads on each. */
function toolsOf(reports: readonly Reported[]): readonly DeviceTool[] {
  const tools = new Map<string, DeviceTool>();
  for (const report of [...reports].sort((a, b) => b.at - a.at)) {
    for (const ability of report.abilities) {
      if (!ability.on) continue;
      for (const { inputSchema, bytes: _bytes, ...tool } of ability.tools) {
        const same = tools.get(tool.name);
        if (same?.devices.some(({ device }) => device === report.device)) continue;
        tools.set(tool.name, {
          ...(same ?? { ...tool, ability: ability.id }),
          readOnly: tool.readOnly && (same?.readOnly ?? true),
          devices: [...(same?.devices ?? []), { device: report.device, inputSchema }],
        });
      }
    }
  }
  return [...tools.values()];
}

/** Why the arguments do not fit the schema, or undefined. A schema that Rome
 *  cannot read refuses nothing: the device checks the arguments too. */
function misfit(args: Record<string, unknown>, schema: object): string | undefined {
  // Made for each check, since Ajv keeps every schema it has seen.
  const ajv = new Ajv2020({
    allErrors: true,
    strict: false,
    validateFormats: false,
    logger: false,
  });
  try {
    return ajv.validate(schema, args) ? undefined : ajv.errorsText(ajv.errors, { dataVar: "args" });
  } catch {
    return undefined;
  }
}

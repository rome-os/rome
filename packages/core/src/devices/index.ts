// The implementation of Devices. It joins two sources: Rome Cloud's list, which
// says which devices there are, and the devices' own reports, which say what
// each lets Rome do.

import { Ajv2020 } from "ajv/dist/2020.js";
import { Clock, Effect, Result } from "effect";
import type { DrizzleDb } from "../db/index.js";
import type { Device, DeviceCall, Devices, DeviceTool, ReportedTool } from "./devices.js";
import { notRun, unavailable } from "./outcomes.js";
import { type Reported, reportsOf, storedReportOf, withoutTools } from "./reports.js";
import { DeviceConnectionsRepository } from "./repository.js";
import { type ListedDevice, type RomeNode, withRomeNode } from "./rome-node.js";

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
 *  waits up to three seconds more to learn who is online. */
export function createDevices(deps: DevicesDeps): Devices {
  const store = new DeviceConnectionsRepository(deps.db);
  const withNode = <A, E>(use: (node: RomeNode) => Effect.Effect<A, E>) =>
    withRomeNode(use, deps.createClient);

  // The last list Rome Cloud gave, and when it was asked for. An answer that
  // was asked for earlier never replaces it.
  let known: { at: number; devices: readonly ListedDevice[] } | undefined;
  // The ids removed here, which are never used again. A list asked for before
  // the removal, or a late report, does not bring one back.
  const removed = new Set<string>();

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
            Effect.mapError(() => unavailable("Rome could not read the list of devices.")),
          );
          device = find();
        }
        if (!device) return yield* noSuchDevice(call.device);
        const { name, report } = device;

        const abilities = report?.abilities ?? [];
        const has = ({ tools }: { tools: readonly ReportedTool[] }) =>
          tools.some((tool) => tool.name === call.tool);
        const ability = abilities.find((each) => each.on && has(each)) ?? abilities.find(has);
        const tool = ability?.tools.find((each) => each.name === call.tool);
        if (!ability || !tool) {
          const names = abilities.flatMap(({ on, tools }) => (on ? tools : [])).map((t) => t.name);
          return yield* notRun(
            "unknown_tool",
            `${name} has no tool ${call.tool}. It has ${names.join(", ") || "none"}.`,
          );
        }
        if (!ability.on)
          return yield* notRun(
            "off",
            `${ability.title} is off on ${name}: it is switched off there, or the device's system does not allow it. The person turns it on in the Rome app on that device.`,
          );
        const wrong = misfit(call.args, tool.inputSchema);
        if (wrong)
          return yield* notRun("bad_arguments", `The arguments do not fit ${call.tool}: ${wrong}.`);

        return yield* node.run(call, name).pipe(
          Effect.catchTag("NotRun", (failure) =>
            Effect.gen(function* () {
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
              failure.reason === "no_such_device" && reportsOf(store.list()).has(id)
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
            ? (yield* Effect.all([Effect.result(refresh(node)), node.status], {
                concurrency: "unbounded",
              }))[1]
            : undefined;
          const checks = new Map(status?.devices.map((device) => [device.id, device]));
          const presentIds = [...store.presentIds()];
          return current().map(({ report, ...device }): Device => {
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
              ...(report ? { lastReportAt: new Date(report.at).toISOString() } : {}),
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
    receiveReport: (report) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        // A row of a removed device would keep its install's synced data on.
        if (removed.has(report.device)) return;
        const listed = known?.devices.find(({ id }) => id === report.device);
        store.report(storedReportOf(report, listed, store.list()), now);
      }),
  };
}

/** Each tool of an ability that is on, once. Devices with different versions of
 *  the app may describe it differently: the last report's words stand, and it
 *  only reads if it only reads on each. */
function toolsOf(reports: readonly Reported[]): readonly DeviceTool[] {
  const tools = new Map<string, DeviceTool>();
  for (const report of [...reports].sort((a, b) => b.at - a.at)) {
    for (const ability of report.abilities) {
      if (!ability.on) continue;
      for (const { inputSchema, ...tool } of ability.tools) {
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

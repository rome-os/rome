// Routines saved while one general tool ran things on a device. Each is carried
// to the device's own tool, `device:<tool>`, whose calls name their device.

import { Effect } from "effect";
import type { RoutinesRepository } from "../db/repositories/routines.js";
import type { Devices } from "../devices/devices.js";
import { createLogger } from "../logger.js";

const log = createLogger("saved-device-calls");

/** How long a start of Rome waits for the list of devices. */
const LIST_WAIT = "20 seconds";

type Row = Awaited<ReturnType<RoutinesRepository["findAll"]>>[number];

interface Having {
  id: string;
  name: string;
  /** It has not reported for a week, so it may lie in a drawer. */
  silent: boolean;
}
type DevicesByTool = ReadonlyMap<string, readonly Having[]>;
const SILENT_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const NONE: DevicesByTool = new Map();

interface DeviceCall {
  tool: string;
  device?: string;
  args: Record<string, unknown>;
}

/**
 * @deprecated Rewrites every routine saved under an older name. One that names
 * no device gets the only device that has its tool on and was heard from in the
 * last week. With several or none, it is left without one, so its runs do
 * nothing, and `ask` puts the choice to the guardian. No device is ever chosen
 * for it later: it then has the new name. When Rome cannot list the devices,
 * such a routine waits for the next start.
 * Call before the routine engine starts. Goes once no instance has such a routine.
 */
export async function carrySavedDeviceCalls(deps: {
  routines: Pick<RoutinesRepository, "findAll" | "deprecatedRewriteCalls">;
  devices: Pick<Devices, "list" | "tools">;
  /** Starts what the list of devices is read through. */
  startRomeNode: () => Promise<void>;
  /** Must be safe to repeat, since a start that stops midway asks again. `names`
   *  are the devices to choose from. */
  ask: (routine: Row, tool: string, names: readonly string[]) => Promise<void>;
}): Promise<void> {
  const undecided = (await deps.routines.findAll()).flatMap((row) => {
    const call = callOf(row.actionName, (row.args ?? {}) as Record<string, unknown>);
    return call && !call.device ? [{ row, tool: call.tool }] : [];
  });
  const having = undecided.length > 0 ? await devicesByTool(deps) : NONE;

  for (const { row, tool } of having ? undecided : []) {
    const devices = having?.get(tool) ?? [];
    if (onlyOne(devices) || !row.enabled) continue;
    try {
      await deps.ask(
        row,
        tool,
        devices.map(({ name }) => name),
      );
    } catch (error) {
      // Its next run says the same in its record.
      log.warn("could not ask for a routine's device", { routineId: row.id, error });
    }
  }

  const carried = await deps.routines.deprecatedRewriteCalls((name, saved) => {
    const call = callOf(name, saved);
    if (!call || (!call.device && !having)) return undefined;
    const device = call.device ?? onlyOne(having?.get(call.tool) ?? []);
    return {
      actionName: `device:${call.tool}`,
      ...(device ? { account: device } : {}),
      args: call.args,
    };
  });
  if (!having)
    log.warn("could not list the devices, so routines without one wait for the next start");
  if (carried.length > 0) log.info("routines carried to the devices' own tools", { carried });
}

/** A lost or replaced phone never says goodbye, so a silent device does not
 *  count. The older tools never chose one either. */
function onlyOne(devices: readonly Having[]): string | undefined {
  const heard = devices.filter(({ silent }) => !silent);
  return heard.length === 1 ? heard[0].id : undefined;
}

/** Where each older name has the tool's arguments and the device's id. */
const SLOTS = new Map([
  ["system:run_on_device", { args: "arguments", device: "deviceId" }],
  ["core:device_run", { args: "args", device: "device" }],
]);

/** The call saved under an older name, or undefined for any other and for one
 *  that names no tool. */
function callOf(actionName: string, saved: Record<string, unknown>): DeviceCall | undefined {
  const slots = SLOTS.get(actionName);
  if (!slots) return undefined;
  const args = saved[slots.args];
  const device = saved[slots.device];
  const { operation } = saved;
  if (typeof operation !== "string" || !operation) return undefined;
  return {
    tool: operation.replace(/^device:/, ""),
    ...(typeof device === "string" && device ? { device } : {}),
    args: (args ?? {}) as Record<string, unknown>,
  };
}

/** The devices that have each tool on. Rome Cloud's list is read first, as a
 *  device removed elsewhere is no choice. While Rome Cloud is out of reach,
 *  what devices last reported decides. Undefined when no list came in time. */
async function devicesByTool({
  devices,
  startRomeNode,
}: Pick<Parameters<typeof carrySavedDeviceCalls>[0], "devices" | "startRomeNode">): Promise<
  DevicesByTool | undefined
> {
  const listed = await Effect.runPromise(
    Effect.promise(startRomeNode).pipe(
      Effect.andThen(devices.list()),
      Effect.timeout(LIST_WAIT),
      // A fault in Rome's own settings of Rome Node too: Rome starts anyway.
      Effect.catchCause(() => Effect.succeed(undefined)),
    ),
  );
  if (!listed) return undefined;
  const known = new Map(listed.map((device) => [device.id, device]));
  return new Map(
    Effect.runSync(devices.tools()).map((tool) => [
      tool.name,
      tool.devices.map(({ device: id }) => {
        const device = known.get(id);
        const reported = Date.parse(device?.lastReportAt ?? "");
        return { id, name: device?.name ?? id, silent: !(Date.now() - reported < SILENT_AFTER_MS) };
      }),
    ]),
  );
}

/** What the guardian reads about a routine left without a device, in their
 *  language. */
export function deviceChoiceNotice(
  routine: string,
  tool: string,
  names: readonly string[],
  language: string | null,
): string {
  if (language?.startsWith("zh"))
    return names.length > 0
      ? `自动任务「${routine}」要在你的一台设备上执行（${tool}），现在能用的有：${names.join("、")}。Rome 不再替你选设备，所以它先不执行。告诉我用哪一台，我来改好。`
      : `自动任务「${routine}」要在你的一台设备上执行（${tool}），但现在没有设备打开这项功能，所以它先不执行。请在那台设备的 Rome 里打开，再告诉我用哪一台。`;
  return names.length > 0
    ? `The routine "${routine}" runs on one of your devices (${tool}). These can do it: ${names.join(", ")}. Rome no longer picks a device for you, so the routine does nothing for now. Tell me which one to use and I'll set it.`
    : `The routine "${routine}" runs on one of your devices (${tool}), but none has that turned on, so the routine does nothing for now. Turn it on in the Rome app on the device, then tell me which one to use.`;
}

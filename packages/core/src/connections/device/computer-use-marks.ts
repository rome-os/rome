// The stop marks Core holds for Computer Use: the latest mark each Mac's
// helper reported, and the marks each guardian message was stamped with when
// it reached Core. A call carries the stamp of the newest guardian message its
// turn has taken in, so a Stop holds until the person speaks again.
// Design: docs/design/computer-use.md.

import {
  COMPUTER_USE_PROTOCOL,
  isCapability,
  isStopMark,
  isUuid,
  stopMarkOf,
} from "@rome-os/node-core";
import type { createNodeDevicesService, DeviceRunResult } from "../../desktops/node-devices.js";
import { createLogger } from "../../logger.js";

const log = createLogger("computer-use-marks");

/** Stamps kept for the newest messages. An older message's call sends no mark and is refused. */
const MAX_STAMPS = 4096;
/** How often Core looks for connected Macs whose stop mark it does not watch yet. */
const SCAN_MS = 30_000;

function deviceKey(deviceId: string): string {
  return isUuid(deviceId) ? deviceId.toLowerCase() : deviceId;
}

/** The `computer_use` capability a device's `system.info` reports, as reported, or undefined. */
export function computerUseCapabilityOf(info: DeviceRunResult): unknown {
  if (!info.ok || !info.result || typeof info.result !== "object") return;
  const capabilities = (info.result as { capabilities?: unknown }).capabilities;
  if (!Array.isArray(capabilities)) return;
  return capabilities.find(
    (capability: unknown) =>
      !!capability &&
      typeof capability === "object" &&
      (capability as { id?: unknown }).id === "computer_use",
  );
}

export class StopMarks {
  /** The latest mark of each Mac, replaced whole on a change so stamps can share it. */
  private current: ReadonlyMap<string, string> = new Map();
  private readonly stamps = new Map<string, ReadonlyMap<string, string>>();

  /** Keeps `mark` as the Mac's latest. A mark equal to the one held changes nothing. */
  hold(deviceId: string, mark: unknown): void {
    if (!isStopMark(mark)) return;
    const key = deviceKey(deviceId);
    if (this.current.get(key) === mark) return;
    this.current = new Map(this.current).set(key, mark);
  }

  /** The mark Core holds for the Mac, or undefined before the Mac reported one. */
  of(deviceId: string): string | undefined {
    return this.current.get(deviceKey(deviceId));
  }

  /** Stamps a guardian message that just reached Core. A message keeps its first stamp. */
  stamp(messageId: string): void {
    if (this.stamps.has(messageId)) return;
    this.stamps.set(messageId, this.current);
    if (this.stamps.size > MAX_STAMPS) this.stamps.delete(this.stamps.keys().next().value!);
  }

  /** The mark `messageId` was stamped with for the Mac. Empty when it has none, which the helper refuses. */
  stampOf(messageId: string, deviceId: string): string {
    return this.stamps.get(messageId)?.get(deviceKey(deviceId)) ?? "";
  }
}

interface WatcherDeps {
  devices: Pick<ReturnType<typeof createNodeDevicesService>, "getStatus" | "runAction">;
  marks: StopMarks;
  scanMs?: number;
}

/**
 * Long-polls `computer.watch` on every connected Mac whose host speaks
 * Computer Use protocol 2, and keeps each mark it answers. A watch that fails
 * ends, and the next scan starts it again.
 */
export class StopMarkWatcher {
  private readonly watching = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;

  constructor(private readonly deps: WatcherDeps) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.scan();
  }

  stop(): void {
    this.running = false;
    clearTimeout(this.timer);
  }

  /** Starts a watch for each connected Mac that has none. Resolves once every new watch began. */
  async scan(): Promise<void> {
    try {
      const status = await this.deps.devices.getStatus();
      for (const device of status.devices) {
        const key = deviceKey(device.id);
        if (device.status !== "connected" || this.watching.has(key)) continue;
        this.watching.add(key);
        void this.watch(device.id).finally(() => this.watching.delete(key));
      }
    } catch (error) {
      log.warn("could not list devices to watch their stop marks", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    clearTimeout(this.timer);
    if (this.running) {
      this.timer = setTimeout(() => void this.scan(), this.deps.scanMs ?? SCAN_MS);
      this.timer.unref?.();
    }
  }

  private async watch(deviceId: string): Promise<void> {
    const { devices, marks } = this.deps;
    const capability = computerUseCapabilityOf(
      await devices.runAction(deviceId, "system.info", {}),
    );
    if (!isCapability(capability) || capability.protocol !== COMPUTER_USE_PROTOCOL) return;
    marks.hold(deviceId, capability.stopMark);
    while (this.running) {
      const after = marks.of(deviceId);
      const response = await devices.runAction(deviceId, "computer.watch", {
        protocol: COMPUTER_USE_PROTOCOL,
        ...(after && { after }),
      });
      const mark = stopMarkOf(response.ok ? response.result : response.details);
      marks.hold(deviceId, mark);
      if (!response.ok || !mark) return;
    }
  }
}

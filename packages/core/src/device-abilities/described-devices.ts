// The devices as `connect_service`'s description names their abilities. The
// description is built on every turn, and `Devices.list()` asks Rome Cloud each
// time, so this holds the last list.

import { Effect } from "effect";
import type { Device, Devices } from "../devices/devices.js";

export interface DescribedDevices {
  /** The last list read. Waits only while there is none yet. For the
   *  description alone: a call reads `Devices.list()` itself. */
  current(): Promise<readonly Device[]>;
  /** Reads the list again, behind whoever calls. Call it once a device has
   *  reported or was removed. */
  readAgain(): void;
}

/** Starts the first read at once. */
export function describedDevices(
  devices: Pick<Devices, "list">,
  onError: (error: unknown) => void,
): DescribedDevices {
  let held: { read: number; devices: readonly Device[] } | undefined;
  let started = 0;
  let latest: Promise<void> = Promise.resolve();

  const readAgain = () => {
    const read = ++started;
    latest = Effect.runPromise(devices.list()).then((list) => {
      // Reads may end out of order: one that started earlier never replaces
      // what a later one saw.
      if (!held || read > held.read) held = { read, devices: list };
    }, onError);
  };
  readAgain();

  return {
    async current() {
      if (!held) await latest;
      if (!held) readAgain();
      return held?.devices ?? [];
    },
    readAgain,
  };
}

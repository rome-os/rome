// The devices as `connect_service`'s description names their abilities. The
// description is built on every turn, and `Devices.list()` asks Rome Cloud each
// time, so this holds the last list. Reading the list is also how Rome learns
// what a device that does not report by itself lets it do, so an old one is
// read again.

import { Effect } from "effect";
import type { Device, Devices } from "../devices/devices.js";

/** A turn that finds the last read older than this starts another. */
const READ_AGAIN_AFTER_MS = 5 * 60_000;

export interface DescribedDevices {
  /** The last list read. Waits only while there is none yet, and starts
   *  another read behind the caller when it is old. For the description
   *  alone: a call reads `Devices.list()` itself. */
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
  let startedAt = 0;
  let latest: Promise<void> = Promise.resolve();

  const readAgain = () => {
    const read = ++started;
    startedAt = Date.now();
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
      if (!held || Date.now() - startedAt > READ_AGAIN_AFTER_MS) readAgain();
      return held?.devices ?? [];
    },
    readAgain,
  };
}

// The devices as `connect_service`'s description names their abilities. The
// description is built on every turn, and `Devices.list()` asks Rome Cloud each
// time, so this holds the last list. Reading the list is also how Rome learns
// what a device that does not report by itself lets it do, so an old one is
// read again. The answer to a call takes the device's name from it too, and
// Settings › Devices shows it until its own read ends.

import { Effect } from "effect";
import type { Device, Devices } from "../devices/devices.js";

/** A turn that finds the last read older than this starts another. */
const READ_AGAIN_AFTER_MS = 5 * 60_000;

export interface DescribedDevices {
  /** The last list read. Waits only while there is none yet, and starts
   *  another read behind the caller when it is old. For the description
   *  alone: a call reads `Devices.list()` itself. */
  current(): Promise<readonly Device[]>;
  /** The last list read, or none before the first. Never waits, so who is
   *  online is as of then. */
  last(): readonly Device[];
  /** Reads the list now, and keeps it as the last one. */
  read(): Promise<readonly Device[]>;
  /** The device's name in the last list read, if one was. Never waits. */
  nameOf(device: string): string | undefined;
  /** Reads the list again, behind whoever calls. Call it once a device has
   *  reported, or was renamed or removed. */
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

  const read = async () => {
    const number = ++started;
    startedAt = Date.now();
    const list = await Effect.runPromise(devices.list());
    // Reads may end out of order: one that started earlier never replaces
    // what a later one saw.
    if (!held || number > held.read) held = { read: number, devices: list };
    return list;
  };
  const readAgain = () => {
    latest = read().then(() => {}, onError);
  };
  readAgain();

  return {
    async current() {
      if (!held) await latest;
      if (!held || Date.now() - startedAt > READ_AGAIN_AFTER_MS) readAgain();
      return held?.devices ?? [];
    },
    last: () => held?.devices ?? [],
    read,
    nameOf: (device) => held?.devices.find(({ id }) => id === device)?.name,
    readAgain,
  };
}

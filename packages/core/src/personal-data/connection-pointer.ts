// Where an Agent can read what the store does not hold: the devices that sync
// the source. The store points; it never says how to run a device, and it never
// picks one. Contract: docs/personal-data.md#live.

import { READ_DEVICES_TOOL, RUN_ON_DEVICE_TOOL } from "../connections/device/live-route.js";
import { connectStep } from "../device-abilities/connect-step.js";
import { devicesWith } from "../device-abilities/find.js";
import type { Device } from "../devices/devices.js";

/** A gap up to this long is answered from the store; a wider one is read live. */
export const LIVE_READ_GAP_MS = 60 * 60 * 1000;

export type ConnectionPointer =
  | {
      /** `working`: each of `devices` has the ability on. `off`: none of them does. */
      state: "working" | "off";
      /** The ability's id, the kind `connect_service` takes for it. */
      kind: string;
      title: string;
      devices: Pick<Device, "id" | "name" | "online" | "lastReportAt">[];
    }
  | {
      state: "not_connected";
      connect: string;
      /** The kind `connect_service` takes, when another device has the ability. */
      kind?: string;
      /** The asking device, which does not have it. */
      device?: { id: string };
    };

/**
 * The pointer for a source: the device the guardian asks from when it has an
 * ability that syncs the source, on or off, else every device that has one on.
 */
export function connectionPointer(
  source: string,
  devices: readonly Device[],
  askingDeviceId?: string,
): ConnectionPointer {
  const having = devicesWith(devices, (ability) => ability.syncs === source);
  const asking = having.filter(({ device }) => device.id === askingDeviceId);
  const on = having.filter(({ ability }) => ability.on);
  // With no asking device, the ones that have it off are where to turn it on.
  const named = asking.length > 0 ? asking : on.length > 0 ? on : askingDeviceId ? [] : having;
  const [first] = named;
  if (!first) {
    const kind = having[0]?.ability.id;
    return {
      state: "not_connected",
      connect: askingDeviceId
        ? "The device the guardian is asking from has no such connection. Ask them to connect it in the Rome app on that device."
        : "No device connection reads this live. Ask the guardian to connect it in the Rome app on their device.",
      ...(kind ? { kind } : {}),
      ...(askingDeviceId ? { device: { id: askingDeviceId } } : {}),
    };
  }
  return {
    state: first.ability.on ? "working" : "off",
    kind: first.ability.id,
    title: first.ability.title,
    devices: named.map(({ device: { id, name, online, lastReportAt } }) => ({
      id,
      name,
      ...(online !== undefined ? { online } : {}),
      ...(lastReportAt ? { lastReportAt } : {}),
    })),
  };
}

/**
 * What the Agent does in the reply that found the gap: read it live when a
 * device can, otherwise what to turn on. The query carries it so the step does not hang on prompt
 * prose alone; the catalog lists the pointer without it.
 */
export function withNextStep(
  pointer: ConnectionPointer,
  gapMs = Number.POSITIVE_INFINITY,
): ConnectionPointer & { next?: string } {
  const fresh = "In this same reply, answer from the stored data and say how fresh it is";
  if (pointer.state === "not_connected") return { ...pointer, next: connectStep(pointer, fresh) };
  const names = pointer.devices.map(({ name }) => name).join(", ");
  if (pointer.state === "off")
    return {
      ...pointer,
      next: connectStep({ ...pointer, device: { name: names }, orNotAllowed: true }, fresh),
    };
  // Working, and the store lags by minutes: a live read would cost more than
  // it adds.
  if (gapMs <= LIVE_READ_GAP_MS) {
    return {
      ...pointer,
      next:
        `${fresh}, which is under an hour behind. Read live only when the guardian asks about the ` +
        "last minutes, and schedule no later check to fill this gap.",
    };
  }
  // Working with a wider gap: the device reads it now, and is often in front
  // just after it connected, while a backfill is still landing. A check
  // scheduled for later would answer long after the data arrived.
  const [only, ...others] = pointer.devices;
  const target =
    only && others.length === 0
      ? `Read the rest from ${pointer.title} on ${names} live now with ${RUN_ON_DEVICE_TOOL} and deviceId "${only.id}"`
      : `Read the rest from ${pointer.title} live now with ${RUN_ON_DEVICE_TOOL} and the deviceId of one device: ` +
        `${pointer.devices.map(({ id, name }) => `"${id}" (${name})`).join(" or ")}. Choose the one the question ` +
        "is about, and say which one you read. Take";
  return {
    ...pointer,
    next:
      `${target}${others.length === 0 ? "," : ""} the operation and arguments from ${READ_DEVICES_TOOL}. Do not ` +
      "schedule a later check for this. If the " +
      "device does not answer, answer from the stored data and say how fresh it is.",
  };
}

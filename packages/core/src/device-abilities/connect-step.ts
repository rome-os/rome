// What the Agent tells the guardian when a device's ability cannot answer:
// the step to turn it on. The personal-data pointer and
// `system:read_devices` give the same words. Concept:
// docs/rome-node.md#devices-in-rome.

import type { Ability } from "../devices/devices.js";

export type ConnectStepTarget =
  | {
      /** The ability's id, the kind `connect_service` takes for it. */
      kind: string;
      title: string;
      device: { name: string | null };
      state: "working" | "off";
      offBecause?: Ability["offBecause"];
    }
  | { state: "not_connected"; kind?: string; device?: { id: string } };

/**
 * The step for an ability that is not working, or undefined for one that
 * is. `before` is what the Agent does first in the same reply, such as
 * answering from stored data.
 */
export function connectStep(target: ConnectStepTarget, before?: string): string | undefined {
  const then = (verb: string) => (before ? `${before}, then ${verb}` : capitalize(verb));
  if (target.state === "not_connected") {
    const there = target.device ? "the device they are asking from" : "their device";
    return target.kind
      ? `${then("offer")} to connect it: show the card with connect_service and kind ` +
          `"${target.kind}" when connect_service lists it, otherwise ask the guardian to connect ` +
          `it in the Rome app on ${there}.`
      : `${then("ask")} the guardian to connect it in the Rome app on ${there}.`;
  }
  const on = target.device.name ? `${target.title} on ${target.device.name}` : target.title;
  if (target.state === "off") {
    if (target.offBecause === "not_allowed")
      return `The device's system does not allow Rome to use ${on}. ${then("ask")} the guardian to allow it in the device's own settings; its switch in the Rome app does not help.`;
    const known = target.offBecause === "switched_off";
    return (
      `Live access to ${on} is off: it is switched off there${known ? "" : ", or the device's system does not allow it"}. ${then("offer")} to turn it on: show the card with ` +
      `connect_service and kind "${target.kind}" when connect_service lists it, otherwise ` +
      "ask the guardian to turn on Live access in the Rome app on their device." +
      (known ? "" : " If it stays off, they allow it in the device's own settings.")
    );
  }
  return undefined;
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// A device in the message field. The field is a textarea, which holds only
// characters, so each device link of the message stands in it as a run of
// characters no keyboard types: room for the icon, then the name. The run says
// which device it is, so an undo or a redo brings back the device with its
// name, and text that is typed or pasted never turns into a device.

import { deviceLink, type LinkedDevice, splitDeviceLinks } from "@rome/api-types/device-link";

// The em space is the icon's room. The word joiners take no width and keep
// a line from breaking there, and their number tells devices with one name apart.
const RUN = /\u2003\u2060+\u00a0(?:(?!\u00a0\u2060)[^\u2003\n])*\u00a0\u2060/g;
const RUN_START = /\u2003\u2060/;

/** Whether `text` holds a device's run, or a part of one. */
export const holdsDeviceRun = (text: string) => text.includes("\u2060");

export interface DeviceBlock {
  start: number;
  end: number;
}

/** The devices one field has shown, and the run each one stands as. */
export class DeviceBlocks {
  private readonly devices = new Map<string, LinkedDevice>();

  /** The run `device` stands as. */
  run(device: LinkedDevice): string {
    // A name never breaks inside: its spaces do not, and what a line may break after is joined.
    const name = device.name
      .replace(/\u2060/g, "")
      .replace(/\s/g, "\u00a0")
      .replace(/[^\p{Script=Latin}\p{N}\u00a0]/gu, "$&\u2060");
    for (let joiners = "\u2060"; ; joiners += "\u2060") {
      const run = `\u2003${joiners}\u00a0${name}\u00a0\u2060`;
      const taken = this.devices.get(run);
      if (!taken) this.devices.set(run, device);
      else if (taken.id !== device.id || taken.name !== device.name) continue;
      return run;
    }
  }

  /** A message, or a draft, as the field shows it. */
  show(text: string): string {
    return splitDeviceLinks(text)
      .map((part) => (typeof part === "string" ? part : this.run(part)))
      .join("");
  }

  /** The field's text as the message it is. */
  links(value: string): string {
    return value.replace(RUN, (run) => {
      const device = this.devices.get(run);
      return device ? deviceLink(device) : run;
    });
  }

  /** Where the devices stand in the field. */
  find(value: string): DeviceBlock[] {
    return [...value.matchAll(RUN)]
      .filter(([run]) => this.devices.has(run))
      .map(({ 0: run, index }) => ({ start: index, end: index + run.length }));
  }

  /** What is left of a run a keyboard took its last characters from, or null. */
  remnant(value: string): DeviceBlock | null {
    const blocks = this.find(value);
    let start = value.search(RUN_START);
    while (start !== -1) {
      const block = blocks.find((one) => one.start === start);
      if (!block) {
        let end = start;
        for (const run of this.devices.keys()) {
          let length = 0;
          while (length < run.length && run[length] === value[start + length]) length++;
          end = Math.max(end, start + length);
        }
        return { start, end };
      }
      const next = value.slice(block.end).search(RUN_START);
      start = next === -1 ? -1 : block.end + next;
    }
    return null;
  }
}

// Finds an ability among the guardian's devices, as `Devices.list()` gives them.

import type { Ability, Device } from "../devices/devices.js";

export interface DeviceWithAbility {
  device: Device;
  ability: Ability;
}

/** Each device that reported an ability that `matches`, on or off, in the list's order. */
export function devicesWith(
  devices: readonly Device[],
  matches: (ability: Ability) => boolean,
): DeviceWithAbility[] {
  return devices.flatMap((device) => {
    const ability = device.abilities.find(matches);
    return ability ? [{ device, ability }] : [];
  });
}

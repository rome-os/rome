// Saved routines name their device by an id, and a phone gets a new one when it
// signs in again. They follow the phone.

import type { RoutinesRepository } from "../db/repositories/routines.js";
import { toRoutine } from "../db/repositories/routines.js";
import type { Device } from "../devices/devices.js";
import { createLogger } from "../logger.js";
import type { RoutineEngine } from "../routines/engine.js";

const log = createLogger("moved-device-calls");

/** Moves each routine saved for a former id of a device to its present one, a
 *  paused one too. Safe to repeat. Never rejects. */
export async function moveSavedDeviceCalls(
  deps: {
    routines: Pick<RoutinesRepository, "moveDevice">;
    engine: Pick<RoutineEngine, "activate">;
  },
  devices: readonly Device[],
): Promise<void> {
  for (const { id, formerIds = [] } of devices) {
    try {
      const moved = await deps.routines.moveDevice(formerIds, id);
      // The engine fires an enabled routine as it was when it was activated.
      for (const row of moved) if (row.enabled) await deps.engine.activate(toRoutine(row));
      if (moved.length > 0)
        log.info("routines moved to the new id of their device", {
          device: id,
          routines: moved.map((row) => row.id),
        });
    } catch (error) {
      log.error("could not move the routines of a device", { device: id, error });
    }
  }
}

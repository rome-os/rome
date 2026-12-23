// A computer does not report by itself: it answers `system.info` with the names
// of what it can run now. The words and schemas of those come from
// COMPUTER_ABILITIES, and only this file knows that a device needs that.

import { COMPUTER_ABILITIES } from "@rome-os/node-core";
import { z } from "zod";
import type { DeviceReport } from "./devices.js";
import type { ReportedAbility } from "./reports.js";

const answerSchema = z.object({
  actions: z.array(z.string()),
  /** What needs more than the computer's switch, such as a permission of its system. */
  capabilities: z
    .array(z.object({ id: z.string(), state: z.string(), sessionApi: z.number().optional() }))
    .catch([]),
});

/** The report that `info`, a device's answer to `system.info`, stands for, or
 *  undefined for one that names nothing a computer runs. An ability it names no
 *  action of stays as in `before`, turned off: a computer whose switch is off
 *  names none. */
export function reportOfAnswer(
  device: string,
  info: unknown,
  before: readonly ReportedAbility[],
): DeviceReport | undefined {
  const answer = answerSchema.safeParse(info);
  if (!answer.success) return undefined;
  const { actions, capabilities } = answer.data;
  const abilities = COMPUTER_ABILITIES.flatMap(
    ({ tools, sessionApi, ...ability }): ReportedAbility[] => {
      const known = before.find(({ id }) => id === ability.id);
      const capability = capabilities.find(({ id }) => id === ability.id);
      const named =
        sessionApi === capability?.sessionApi
          ? tools.filter(({ name }) => actions.includes(name))
          : [];
      if (named.length === 0) return known ? [{ ...known, on: false }] : [];
      return [{ ...ability, on: !capability || capability.state === "on", tools: named }];
    },
  );
  return abilities.length > 0 ? { device, abilities } : undefined;
}

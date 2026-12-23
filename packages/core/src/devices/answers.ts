// A computer does not report by itself: it answers `system.info` with the names
// of what it can run now. The words and schemas of those come from
// COMPUTER_ABILITIES, and only this file knows that a device needs that.

import { COMPUTER_ABILITIES } from "@rome-os/node-core";
import { z } from "zod";
import type { KnownReport, ReportedAbility } from "./reports.js";

/** The version of the file transfers that Rome Node here speaks. */
const TRANSFER_VERSION = 1;

const answerSchema = z.object({
  actions: z.array(z.string()),
  /** The version of the file transfers it has. One whose switch is off says none. */
  transferVersion: z.unknown(),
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
): KnownReport | undefined {
  const answer = answerSchema.safeParse(info);
  if (!answer.success) return undefined;
  const { actions, capabilities, transferVersion } = answer.data;
  const abilities = COMPUTER_ABILITIES.flatMap(
    ({ tools, sessionApi, ...ability }): ReportedAbility[] => {
      const known = before.find(({ id }) => id === ability.id);
      const capability = capabilities.find(({ id }) => id === ability.id);
      const named =
        sessionApi === capability?.sessionApi
          ? tools.filter(({ name, bytes }) =>
              bytes?.by === "copy" ? transferVersion === TRANSFER_VERSION : actions.includes(name),
            )
          : [];
      if (named.length === 0) return known ? [{ ...known, on: false }] : [];
      return [{ ...ability, on: !capability || capability.state === "on", tools: named }];
    },
  );
  return abilities.length > 0 ? { device, abilities } : undefined;
}

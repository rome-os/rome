// A computer does not report by itself: it answers `system.info`. A new version
// describes its abilities there. An installed one gives only the names of what it
// can run now, whose words and schemas are looked up, and only this file knows
// that a device needs that.

import { abilitiesOf, COMPUTER_ABILITIES } from "@rome-os/node-core";
import { z } from "zod";
import type { DeviceReport } from "./devices.js";
import type { ReportedAbility } from "./reports.js";

const words = { title: z.string().min(1), summary: z.string().optional() };

/** What a computer says of itself. Later versions may add fields. */
const described = z
  .array(
    z.object({
      id: z.string().min(1),
      ...words,
      on: z.boolean(),
      labels: z.record(z.string(), z.object(words)).optional(),
      icon: z.string().optional(),
      syncs: z.string().optional(),
      tools: z.array(
        z.object({
          name: z.string().min(1),
          description: z.string(),
          readOnly: z.boolean(),
          inputSchema: z.record(z.string(), z.unknown()),
        }),
      ),
    }),
  )
  .refine((list) => new Set(list.map(({ id }) => id)).size === list.length, "each ability once");

const answerSchema = z.object({
  /** Absent for a version that names its actions only. */
  abilities: described.optional().catch(undefined),
  actions: z.array(z.string()),
  /** What needs more than the computer's switch, such as a permission of its system. */
  capabilities: z
    .array(z.object({ id: z.string(), state: z.string(), sessionApi: z.number().optional() }))
    .catch([]),
});

/** The report that `info`, a device's answer to `system.info`, stands for, or
 *  undefined for one that names nothing a computer runs. An ability that is in
 *  `before` alone stays, turned off: a computer whose switch is off names none. */
export function reportOfAnswer(
  device: string,
  info: unknown,
  before: readonly ReportedAbility[],
): DeviceReport | undefined {
  const answer = answerSchema.safeParse(info);
  if (!answer.success) return undefined;
  const now: readonly ReportedAbility[] = answer.data.abilities ?? abilitiesOf(answer.data);
  // An older phone names actions too, and what it reported is not a computer's.
  const isOfComputer = ({ id }: ReportedAbility) =>
    answer.data.abilities !== undefined || COMPUTER_ABILITIES.some((ability) => ability.id === id);
  const off = before
    .filter((known) => isOfComputer(known) && !now.some(({ id }) => id === known.id))
    .map((known) => ({ ...known, on: false }));
  const abilities = [...now, ...off];
  return abilities.length > 0 ? { device, abilities } : undefined;
}

// A computer does not report by itself: it answers `system.info`. A new version
// describes its abilities there. An installed one gives only the names of what it
// can run now, whose words and schemas are looked up, and only this file knows
// that a device needs that.

import { abilitiesOf, COMPUTER_ABILITIES, lacksTools } from "@rome-os/node-core";
import { z } from "zod";
import type { KnownReport, Reported, ReportedAbility } from "./reports.js";

const words = { title: z.string().min(1), summary: z.string().optional() };

const bytes = z.union([
  z.object({
    by: z.literal("copy"),
    direction: z.literal("push"),
    file: z.string(),
    path: z.string(),
  }),
  z.object({ by: z.literal("copy"), direction: z.literal("pull"), path: z.string() }),
  z.object({ by: z.literal("frame"), type: z.string().regex(/^[a-z]+\/[\w.+-]+$/) }),
]);

const toolSchema = z.object({
  // Part of an action's name, and of the name of a file it answers with.
  name: z.string().regex(/^[\w.-]+$/),
  description: z.string(),
  readOnly: z.boolean(),
  inputSchema: z.record(z.string(), z.unknown()),
  bytes: bytes.optional(),
});

/** What a computer says of itself. Later versions may add fields. A tool that
 *  Rome cannot read, as one whose bytes travel in a later way, is left out: sent
 *  as a plain call it would fail. */
const described = z
  .array(
    z.object({
      id: z.string().min(1),
      ...words,
      on: z.boolean(),
      personal: z.boolean().optional().catch(undefined),
      offBecause: z.enum(["switched_off", "not_allowed"]).optional().catch(undefined),
      labels: z.record(z.string(), z.object(words)).optional(),
      icon: z.string().optional(),
      syncs: z.string().optional(),
      tools: z.array(z.unknown()).transform((tools) =>
        tools.flatMap((tool) => {
          const read = toolSchema.safeParse(tool);
          return read.success ? [read.data] : [];
        }),
      ),
    }),
  )
  .refine((list) => new Set(list.map(({ id }) => id)).size === list.length, "each ability once");

const answerSchema = z.object({
  /** Absent for a version that names its actions only. */
  abilities: described.optional().catch(undefined),
  actions: z.array(z.string()),
  /** The version of the file transfers it has. One whose switch is off says none. */
  transferVersion: z.number().optional().catch(undefined),
  /** What needs more than the computer's switch, such as a permission of its system. */
  capabilities: z
    .array(
      z.object({
        id: z.string(),
        state: z.string(),
        sessionApi: z.number().optional(),
        personal: z.boolean().optional(),
      }),
    )
    .catch([]),
});

/** The report that `info`, a device's answer to `system.info`, stands for, or
 *  undefined for one that names nothing a computer runs. An ability that is in
 *  `before` alone stays, turned off: a computer whose switch is off names none.
 *  One that names others does not say why this one is gone. Whether it needs an
 *  update stays too while an older version is switched off. */
export function reportOfAnswer(
  device: string,
  info: unknown,
  before?: Pick<Reported, "abilities" | "needsUpdate">,
): KnownReport | undefined {
  const answer = answerSchema.safeParse(info);
  if (!answer.success) return undefined;
  const now: readonly ReportedAbility[] = answer.data.abilities ?? abilitiesOf(answer.data);
  // An older phone names actions too, and what it reported is not a computer's.
  const isOfComputer = ({ id }: ReportedAbility) =>
    answer.data.abilities !== undefined || COMPUTER_ABILITIES.some((ability) => ability.id === id);
  const off = (before?.abilities ?? [])
    .filter((known) => isOfComputer(known) && !now.some(({ id }) => id === known.id))
    .map(({ offBecause: _, ...known }) => ({
      ...known,
      on: false,
      ...(now.length === 0 ? { offBecause: "switched_off" as const } : {}),
    }));
  const abilities = [...now, ...off];
  const needsUpdate =
    lacksTools(answer.data) ||
    (now.length === 0 && !answer.data.abilities && before?.needsUpdate === true);
  return abilities.length > 0 ? { device, abilities, needsUpdate } : undefined;
}

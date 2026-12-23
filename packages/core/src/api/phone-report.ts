// What a phone's app sends to `PUT /api/device-connections`, and the report that
// Devices takes made from it. Older apps stay installed, so what they send
// keeps validating.

import { z } from "zod";
import type { DeviceReport } from "../devices/devices.js";

/** At most this many bytes in one report. */
export const MAX_REPORT_BYTES = 64 * 1024;

const identifier = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);

/**
 * One operation as the device's registry declares it. `description`, `input`
 * and `examples` came later and stay optional, so an older app's report still
 * validates.
 */
const operationSchema = z.object({
  name: z.string().min(1).max(100),
  access: z.enum(["read", "write"]),
  /** What it does and how to call it, in English, for the Agent. */
  description: z.string().max(4000).optional(),
  /** The JSON schema of its arguments. */
  input: z.record(z.string(), z.unknown()).optional(),
  /** Argument objects that work as they are. */
  examples: z.array(z.record(z.string(), z.unknown())).max(10).optional(),
});

/** A language code as Rome names the guardian's, such as `en` or `zh-CN`. */
const language = z.string().regex(/^[a-z]{2}(-[A-Za-z0-9]{2,4})?$/);

/**
 * The words the guardian reads for a capability, in one language: its name
 * and what it lets Rome do, as its page on the device says them.
 */
const labelSchema = z.object({
  title: z.string().min(1).max(100),
  summary: z.string().min(1).max(300).optional(),
});

/** One device's full list of connections, as `PUT /api/device-connections` takes it. */
export const phoneReportSchema = z.object({
  version: z.literal(1),
  device: z.object({
    id: z.string().min(1).max(100),
    name: z.string().max(100).optional(),
    platform: z.string().max(40).optional(),
    // The personal-data origin of the app install: the same across its
    // sign-ins, while `id` changes at each. Optional: older apps send none.
    originId: z.string().min(1).max(100).optional(),
  }),
  connections: z
    .array(
      z.object({
        capability: identifier,
        title: z.string().min(1).max(100),
        prefix: identifier,
        personal: z.boolean(),
        operations: z.array(operationSchema).max(100),
        permission: z.enum(["granted", "denied", "not_needed", "unknown"]),
        live: z.boolean(),
        // What the capability also syncs to, such as `apple_health`. Opaque
        // to connections.
        feeds: identifier.optional(),
        // What it lets Rome do, in English, as its page says. Optional: older
        // apps send none.
        summary: z.string().min(1).max(300).optional(),
        // The icon for its card, by a name the readers draw, such as
        // `calendar`. A name they do not draw shows none.
        icon: z.string().min(1).max(40).optional(),
        // Its name and summary in each language the device has them, so a
        // connect card reads in the guardian's language.
        labels: z
          .record(language, labelSchema)
          .refine((labels) => Object.keys(labels).length <= 8, "at most 8 languages")
          .optional(),
      }),
    )
    .max(50)
    .refine(
      (list) => new Set(list.map((c) => c.capability)).size === list.length,
      "each capability once",
    ),
});

export type PhoneReport = z.infer<typeof phoneReportSchema>;

type Capability = PhoneReport["connections"][number];

/** Whether Rome can use it: a permission that the phone cannot tell, such as
 *  Apple Health's, counts as given. */
export const isOn = ({ live, permission }: Capability): boolean => live && permission !== "denied";

/** Why Rome cannot use it. A phone tells `unknown` for a permission that its
 *  system never asked for or does not reveal: turning the switch on asks. */
const offBecause = (connection: Capability) =>
  isOn(connection)
    ? {}
    : {
        offBecause:
          connection.permission === "denied" ? ("not_allowed" as const) : ("switched_off" as const),
      };

export function deviceReportOf({ device, connections }: PhoneReport): DeviceReport {
  return {
    device: device.id,
    ...(device.originId ? { installId: device.originId } : {}),
    abilities: connections.map((connection) => ({
      id: connection.capability,
      title: connection.title,
      on: isOn(connection),
      ...offBecause(connection),
      personal: connection.personal,
      ...(connection.summary ? { summary: connection.summary } : {}),
      ...(connection.labels ? { labels: connection.labels } : {}),
      ...(connection.icon ? { icon: connection.icon } : {}),
      ...(connection.feeds ? { syncs: connection.feeds } : {}),
      tools: connection.operations.map(({ name, access, description, input, examples }) => ({
        name,
        description: description ?? "",
        readOnly: access === "read",
        // JSON Schema has a keyword for the examples that phones send beside it.
        inputSchema: { type: "object", ...input, ...(examples?.length ? { examples } : {}) },
      })),
    })),
  };
}

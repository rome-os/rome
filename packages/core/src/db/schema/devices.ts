import { sqliteTable, text, integer, primaryKey } from "drizzle-orm/sqlite-core";

// What each of the guardian's devices lets Agents reach live over rome-node,
// one row per device and ability, as the device last reported it. Holds nothing
// of personal data or sync. Concept: docs/rome-node.md#devices-in-rome. All access goes through
// packages/core/src/devices/repository.ts.
export const deviceConnections = sqliteTable(
  "device_connections",
  {
    // The rome-node device id.
    deviceId: text("device_id").notNull(),
    // The device's own id for the capability, such as `apple_health`.
    capability: text("capability").notNull(),
    deviceName: text("device_name"),
    platform: text("platform"),
    title: text("title").notNull(),
    // The command prefix, without the dot, such as `health`.
    prefix: text("prefix").notNull(),
    // Its tools read the person's own data. Null when the device does not say.
    personal: integer("personal", { mode: "boolean" }),
    // Each operation as the device reports it: name, access, and the optional
    // description, input schema and examples.
    operations: text("operations", { mode: "json" })
      .$type<
        {
          name: string;
          access: "read" | "write";
          description?: string;
          input?: Record<string, unknown>;
          examples?: Record<string, unknown>[];
        }[]
      >()
      .notNull(),
    permission: text("permission").notNull(), // granted | denied | not_needed | unknown

    // The device's Live access switch.
    live: integer("live", { mode: "boolean" }).notNull(),
    // What the capability also syncs to, as the device names it, such as
    // `apple_health`: opaque here, so a reader of that data can find the
    // ability before the first sync. Null when it syncs nothing.
    feeds: text("feeds"),
    // What the capability lets Rome do, in English, as the device's page says.
    // Null for an app that reports none.
    summary: text("summary"),
    // Its name and summary by language (`en`, `zh-CN`), as the device has
    // them, so a connect card reads in the guardian's language.
    labels: text("labels", { mode: "json" }).$type<
      Record<string, { title: string; summary?: string }>
    >(),
    // The icon for its card, by a name the readers draw, such as `calendar`.
    icon: text("icon"),
    // The personal-data origin of the app install that reports the row, which
    // stays the same across its sign-ins while the device id does not. Null
    // for an app that reports none.
    originId: text("origin_id"),
    // The device's app is too old for something Rome can do with such a device.
    // The same in all rows of a device.
    needsUpdate: integer("needs_update", { mode: "boolean" }).notNull().default(false),
    // When a report last listed the row.
    lastSeenAt: integer("last_seen_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.deviceId, table.capability] })],
);

// The ids that each app install has reported under. A new sign-in gives the same
// phone a new id. Kept apart from the rows above, since a sign-out deletes those.
export const deviceInstalls = sqliteTable("device_installs", {
  deviceId: text("device_id").primaryKey(),
  // Null once the device was removed through Rome: the id is never used again.
  installId: text("install_id"),
  // Another id of the install reported later. An install has one that is not.
  former: integer("former", { mode: "boolean" }).notNull(),
});

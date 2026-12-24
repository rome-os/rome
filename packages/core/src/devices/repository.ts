// The stored reports' one way into the database. Concept:
// docs/rome-node.md#devices-in-rome.

import { and, asc, eq, inArray, isNotNull, isNull, ne, notInArray } from "drizzle-orm";
import type { DrizzleDb } from "../db/index.js";
import { deviceConnections, deviceInstalls } from "../db/schema/devices.js";
import type { DeviceLabel, DeviceOperation, StoredReport } from "./report.js";

/** One ability of one device, as the device last reported it. */
export interface DeviceConnection {
  device: { id: string; name: string | null; platform: string | null };
  /** The personal-data origin of the app install that reports it, or null. */
  originId: string | null;
  capability: string;
  title: string;
  prefix: string;
  /** Whether its tools read the person's own data, or null when not said. */
  personal: boolean | null;
  operations: DeviceOperation[];
  /** Its Live access switch is on and the device's system does not deny it. A
   *  permission the device cannot tell, as Apple Health's, counts as given. */
  on: boolean;
  /** Whether the device's system allows it, as `StoredReport` has it. */
  permission: string;
  /** What the capability also syncs to, as the device names it, or null. */
  feeds: string | null;
  /** What it lets Rome do, in English, as its page says, or null. */
  summary: string | null;
  /** Its name and summary by language, as the device has them. */
  labels: Record<string, DeviceLabel>;
  /** The icon the device names for its card, or null. */
  icon: string | null;
  /** The device's app is too old for something Rome can do with it. */
  needsUpdate: boolean;
  lastSeenAt: string;
}

type Row = typeof deviceConnections.$inferSelect;

export class DeviceConnectionsRepository {
  constructor(private readonly db: DrizzleDb) {}

  /**
   * Replaces one device's rows with its report: a capability the report no
   * longer lists is removed, the others written as reported. The other ids of
   * its app install are former from now on, and their rows go.
   */
  report(report: StoredReport, now: number): void {
    const deviceId = report.device.id;
    const { originId } = report.device;
    const capabilities = report.connections.map((c) => c.capability);
    this.db.transaction((tx) => {
      if (originId) {
        tx.update(deviceInstalls)
          .set({ former: true })
          .where(eq(deviceInstalls.installId, originId))
          .run();
        const install = { deviceId, installId: originId, former: false };
        tx.insert(deviceInstalls)
          .values(install)
          .onConflictDoUpdate({ target: deviceInstalls.deviceId, set: install })
          .run();
        tx.delete(deviceConnections)
          .where(
            and(eq(deviceConnections.originId, originId), ne(deviceConnections.deviceId, deviceId)),
          )
          .run();
      }
      tx.delete(deviceConnections)
        .where(
          and(
            eq(deviceConnections.deviceId, deviceId),
            capabilities.length > 0
              ? notInArray(deviceConnections.capability, capabilities)
              : undefined,
          ),
        )
        .run();
      for (const connection of report.connections) {
        const row = {
          deviceId,
          capability: connection.capability,
          deviceName: report.device.name ?? null,
          platform: report.device.platform ?? null,
          title: connection.title,
          prefix: connection.prefix,
          personal: connection.personal ?? null,
          operations: connection.operations,
          permission: connection.permission,
          live: connection.live,
          feeds: connection.feeds ?? null,
          summary: connection.summary ?? null,
          labels: connection.labels ?? null,
          icon: connection.icon ?? null,
          originId: originId ?? null,
          needsUpdate: report.needsUpdate ?? false,
          lastSeenAt: now,
        };
        tx.insert(deviceConnections)
          .values(row)
          .onConflictDoUpdate({
            target: [deviceConnections.deviceId, deviceConnections.capability],
            set: row,
          })
          .run();
      }
    });
  }

  /**
   * Deletes a removed device's rows, and with a phone's present id its former
   * ones, so that nothing leads from them to its next sign-in. Remembers that
   * the id is removed. Answers the origins no other device's row still maps to.
   */
  removeDevice(deviceId: string): { orphanedOrigins: string[] } {
    return this.db.transaction((tx) => {
      const install = tx
        .select()
        .from(deviceInstalls)
        .where(eq(deviceInstalls.deviceId, deviceId))
        .get();
      if (install?.installId && !install.former)
        tx.delete(deviceInstalls).where(eq(deviceInstalls.installId, install.installId)).run();
      const gone = { deviceId, installId: null, former: false };
      tx.insert(deviceInstalls)
        .values(gone)
        .onConflictDoUpdate({ target: deviceInstalls.deviceId, set: gone })
        .run();
      const origins = tx
        .selectDistinct({ originId: deviceConnections.originId })
        .from(deviceConnections)
        .where(eq(deviceConnections.deviceId, deviceId))
        .all()
        .flatMap((row) => (row.originId ? [row.originId] : []));
      tx.delete(deviceConnections).where(eq(deviceConnections.deviceId, deviceId)).run();
      if (origins.length === 0) return { orphanedOrigins: [] };
      const kept = new Set(
        tx
          .selectDistinct({ originId: deviceConnections.originId })
          .from(deviceConnections)
          .where(inArray(deviceConnections.originId, origins))
          .all()
          .map((row) => row.originId),
      );
      return { orphanedOrigins: origins.filter((origin) => !kept.has(origin)) };
    });
  }

  /** The ids that {@link removeDevice} was given. */
  removedIds(): string[] {
    const removed = isNull(deviceInstalls.installId);
    return this.db
      .select()
      .from(deviceInstalls)
      .where(removed)
      .all()
      .map((row) => row.deviceId);
  }

  /** Whether anything is kept of a device that was not removed. */
  holds(deviceId: string): boolean {
    const install = and(eq(deviceInstalls.deviceId, deviceId), isNotNull(deviceInstalls.installId));
    return (
      this.db.select().from(deviceInstalls).where(install).get() !== undefined ||
      this.list().some(({ device }) => device.id === deviceId)
    );
  }

  /** The present id of the same phone, by each former id. */
  presentIds(): ReadonlyMap<string, string> {
    const rows = this.db.select().from(deviceInstalls).all();
    const present = new Map(
      rows.flatMap(({ former, installId, deviceId }) => (former ? [] : [[installId, deviceId]])),
    );
    return new Map(
      rows.flatMap(({ former, installId, deviceId }) => {
        const now = present.get(installId);
        return former && now ? [[deviceId, now]] : [];
      }),
    );
  }

  /** Every device's connections, by device, then capability. */
  list(): DeviceConnection[] {
    return this.db
      .select()
      .from(deviceConnections)
      .orderBy(asc(deviceConnections.deviceId), asc(deviceConnections.capability))
      .all()
      .map(toConnection);
  }
}

function toConnection(row: Row): DeviceConnection {
  return {
    device: { id: row.deviceId, name: row.deviceName, platform: row.platform },
    originId: row.originId,
    capability: row.capability,
    title: row.title,
    prefix: row.prefix,
    personal: row.personal,
    operations: row.operations,
    on: row.live && row.permission !== "denied",
    permission: row.permission,
    feeds: row.feeds,
    summary: row.summary,
    labels: row.labels ?? {},
    icon: row.icon,
    needsUpdate: row.needsUpdate,
    lastSeenAt: new Date(row.lastSeenAt).toISOString(),
  };
}

// What devices last reported, between the table's rows and the module's form.

import type { ComputerBytes } from "@rome-os/node-core";
import type { Ability, Device, DeviceReport, ReportedTool } from "./devices.js";
import type { Permission, StoredReport } from "./report.js";
import type { DeviceConnection } from "./repository.js";

/** A tool with how its bytes travel, which callers need not know: to them they
 *  are files. */
export interface KnownTool extends ReportedTool {
  readonly bytes?: ComputerBytes;
}

export type ReportedAbility = Omit<DeviceReport["abilities"][number], "tools"> & {
  readonly tools: readonly KnownTool[];
};

/** A report, with what the module knows of its tools. */
export type KnownReport = Omit<DeviceReport, "abilities"> & {
  readonly abilities: readonly ReportedAbility[];
  readonly needsUpdate?: Device["needsUpdate"];
};

/** One device's last report. */
export interface Reported {
  readonly device: string;
  /** As the device called itself, for one that Rome Cloud's list lacks. */
  readonly name?: string;
  readonly platform?: string;
  readonly installId?: string;
  readonly at: number;
  readonly needsUpdate?: boolean;
  readonly abilities: readonly ReportedAbility[];
}

/** The last report of each device that has an ability, by id. */
export function reportsOf(rows: readonly DeviceConnection[]): ReadonlyMap<string, Reported> {
  const reports = new Map<string, Reported>();
  for (const row of rows) {
    const { id, name, platform } = row.device;
    const before = reports.get(id);
    reports.set(id, {
      device: id,
      ...(name ? { name } : {}),
      ...(platform ? { platform } : {}),
      ...(row.originId ? { installId: row.originId } : {}),
      at: Math.max(before?.at ?? 0, Date.parse(row.lastSeenAt)),
      ...(row.needsUpdate ? { needsUpdate: true } : {}),
      abilities: [...(before?.abilities ?? []), abilityOf(row)],
    });
  }
  return reports;
}

function abilityOf(row: DeviceConnection): ReportedAbility {
  const offBecause = row.on ? undefined : offBecauseOf(row.permission);
  return {
    id: row.capability,
    title: row.title,
    ...(row.summary ? { summary: row.summary } : {}),
    on: row.on,
    ...(offBecause ? { offBecause } : {}),
    ...(row.personal === null ? {} : { personal: row.personal }),
    labels: row.labels,
    ...(row.icon ? { icon: row.icon } : {}),
    ...(row.feeds ? { syncs: row.feeds } : {}),
    tools: row.operations.map(toolOf),
  };
}

function offBecauseOf(permission: string): Ability["offBecause"] {
  if (permission === "denied") return "not_allowed";
  return permission === "granted" || permission === "not_needed" ? "switched_off" : undefined;
}

function permissionOf({ on, offBecause }: ReportedAbility): Permission {
  if (on || !offBecause) return "unknown";
  return offBecause === "not_allowed" ? "denied" : "granted";
}

/** Older apps report a tool's name alone, and examples beside the schema,
 *  where JSON Schema has a keyword for them. */
function toolOf(operation: DeviceConnection["operations"][number]): KnownTool {
  return {
    name: operation.name,
    description: operation.description ?? "",
    readOnly: operation.access === "read",
    inputSchema: {
      type: "object",
      ...operation.input,
      ...(operation.examples?.length ? { examples: operation.examples } : {}),
    },
    ...(operation.bytes ? { bytes: operation.bytes } : {}),
  };
}

/** A report as the table keeps it. Its name, platform and prefix, which a
 *  report does not say, come from the list or stay as `rows` has them. */
export function storedReportOf(
  report: KnownReport,
  listed: { name?: string; platform?: string } | undefined,
  rows: readonly DeviceConnection[],
): StoredReport {
  const before = rows.filter((row) => row.device.id === report.device);
  const name = listed?.name ?? before[0]?.device.name;
  const platform = listed?.platform ?? before[0]?.device.platform;
  return {
    device: {
      id: report.device,
      ...(name ? { name } : {}),
      ...(platform ? { platform } : {}),
      ...(report.installId ? { originId: report.installId } : {}),
    },
    ...(report.needsUpdate ? { needsUpdate: true } : {}),
    connections: report.abilities.map((ability) => {
      const row = before.find(({ capability }) => capability === ability.id);
      return {
        capability: ability.id,
        title: ability.title,
        prefix: row?.prefix ?? ability.tools[0]?.name.split(".")[0] ?? ability.id,
        ...(ability.personal === undefined ? {} : { personal: ability.personal }),
        operations: ability.tools.map((tool) => ({
          name: tool.name,
          access: tool.readOnly ? ("read" as const) : ("write" as const),
          ...(tool.description ? { description: tool.description } : {}),
          input: { ...tool.inputSchema },
          ...(tool.bytes ? { bytes: tool.bytes } : {}),
        })),
        permission: permissionOf(ability),
        live: ability.on,
        ...(ability.syncs ? { feeds: ability.syncs } : {}),
        ...(ability.summary ? { summary: ability.summary } : {}),
        ...(ability.icon ? { icon: ability.icon } : {}),
        ...(ability.labels ? { labels: { ...ability.labels } } : {}),
      };
    }),
  };
}

/** The ability without its tools, as {@link Device} lists it. */
export function withoutTools({ tools: _tools, ...ability }: ReportedAbility): Ability {
  return ability;
}

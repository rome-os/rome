// What devices last reported, between the table's rows and the module's form.

import type { Ability, DeviceReport, ReportedTool } from "./devices.js";
import type { DeviceReport as StoredReport } from "./report.js";
import type { DeviceConnection } from "./repository.js";

export type ReportedAbility = DeviceReport["abilities"][number];

/** One device's last report. */
export interface Reported {
  readonly device: string;
  /** As the device called itself, for one that Rome Cloud's list lacks. */
  readonly name?: string;
  readonly platform?: string;
  readonly installId?: string;
  readonly at: number;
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
      abilities: [...(before?.abilities ?? []), abilityOf(row)],
    });
  }
  return reports;
}

function abilityOf(row: DeviceConnection): ReportedAbility {
  return {
    id: row.capability,
    title: row.title,
    ...(row.summary ? { summary: row.summary } : {}),
    on: row.state === "working",
    labels: row.labels,
    ...(row.icon ? { icon: row.icon } : {}),
    ...(row.feeds ? { syncs: row.feeds } : {}),
    tools: row.operations.map(toolOf),
  };
}

/** Older apps report a tool's name alone, and examples beside the schema,
 *  where JSON Schema has a keyword for them. */
function toolOf(operation: DeviceConnection["operations"][number]): ReportedTool {
  return {
    name: operation.name,
    description: operation.description ?? "",
    readOnly: operation.access === "read",
    inputSchema: {
      type: "object",
      ...operation.input,
      ...(operation.examples?.length ? { examples: operation.examples } : {}),
    },
  };
}

/** A report as the table keeps it. Its name, platform, prefix and `personal`,
 *  which a report does not say, come from the list or stay as `rows` has them.
 *  Why an ability is off is not kept: one that the system denies reads as
 *  switched off. */
export function storedReportOf(
  report: DeviceReport,
  listed: { name?: string; platform?: string } | undefined,
  rows: readonly DeviceConnection[],
): StoredReport {
  const before = rows.filter((row) => row.device.id === report.device);
  const name = listed?.name ?? before[0]?.device.name;
  const platform = listed?.platform ?? before[0]?.device.platform;
  return {
    version: 1,
    device: {
      id: report.device,
      ...(name ? { name } : {}),
      ...(platform ? { platform } : {}),
      ...(report.installId ? { originId: report.installId } : {}),
    },
    connections: report.abilities.map((ability) => {
      const row = before.find(({ capability }) => capability === ability.id);
      return {
        capability: ability.id,
        title: ability.title,
        prefix: row?.prefix ?? ability.tools[0]?.name.split(".")[0] ?? ability.id,
        personal: row?.personal ?? false,
        operations: ability.tools.map((tool) => ({
          name: tool.name,
          access: tool.readOnly ? ("read" as const) : ("write" as const),
          ...(tool.description ? { description: tool.description } : {}),
          input: { ...tool.inputSchema },
        })),
        permission: "unknown" as const,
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

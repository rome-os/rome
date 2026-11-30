import { dirname } from "node:path";
import type {
  Action,
  ActionConfig,
  ActionResult,
  AppActionRuntimeDeps,
} from "@rome-os/app-runtime";
import {
  type CheckoutDeps,
  assessCheckout,
  checkoutOptions,
  diskOf,
  readCheckouts,
  sizeOf,
} from "../../lib/checkouts.js";
import { userSkillsCarrierDir } from "../../lib/user-skills-carrier.js";

const MB = 1024 * 1024;
const GB = 1024 * MB;

export function createAction(
  config: ActionConfig,
  deps: AppActionRuntimeDeps<CheckoutDeps>,
): Action {
  const options = checkoutOptions(deps, dirname(userSkillsCarrierDir()));
  return {
    config,
    inputSchema: { type: "object", properties: {}, required: [] },
    async execute(): Promise<ActionResult> {
      const checkouts = await readCheckouts(options.root);
      const rows = [];
      for (const checkout of checkouts) {
        const [assessment, size] = await Promise.all([
          assessCheckout(checkout, checkouts, options),
          sizeOf(checkout.path),
        ]);
        rows.push({ checkout, assessment, size });
      }

      const repos = new Map<string, typeof rows>();
      for (const row of rows) {
        const key = row.checkout.repo ?? row.checkout.path;
        repos.set(key, [...(repos.get(key) ?? []), row]);
      }
      const groups = [...repos.values()]
        .map((group) => ({
          repository: group.find((row) => row.checkout.origin)?.checkout.origin ?? "(no remote)",
          sizeMB: Math.round(group.reduce((sum, row) => sum + (row.size ?? 0), 0) / MB),
          checkouts: group.map(({ checkout, assessment, size }) => ({
            path: checkout.path,
            kind: checkout.kind,
            branch: checkout.branch,
            sizeMB: size === null ? null : Math.round(size / MB),
            lastChangedAt: assessment.lastChangedAt.toISOString(),
            removable: assessment.removable,
            ...(assessment.removable ? {} : { keptBecause: assessment.reasons }),
          })),
        }))
        .sort((a, b) => b.sizeMB - a.sizeMB);

      const removable = rows.filter((row) => row.assessment.removable);
      const disk = await diskOf(options.root);
      return {
        status: "ok",
        data: {
          projectDirectories: options.root,
          ...(disk
            ? {
                disk: {
                  totalGB: Number((disk.totalBytes / GB).toFixed(1)),
                  freeGB: Number((disk.freeBytes / GB).toFixed(1)),
                  freePercent: Math.round((disk.freeBytes / disk.totalBytes) * 100),
                },
              }
            : {}),
          checkouts: rows.length,
          removable: {
            count: removable.length,
            sizeMB: Math.round(removable.reduce((sum, row) => sum + (row.size ?? 0), 0) / MB),
          },
          repositories: groups,
        },
      };
    },
  };
}

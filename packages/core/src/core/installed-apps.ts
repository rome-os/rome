// The short list of enabled apps an agent reads, so it knows which app a
// request is for and then reads that app's actions and skills. Field roles:
// docs/concepts/apps.md. The Concierge reads it in the sticky
// `<installed_apps>` header (sticky-headers.ts), and not in its system prompt,
// because a resumed session keeps the prompt it opened with.

import type { ResolvedApp } from "../apps/state.js";
import { DESCRIPTION_LISTED_CHARS } from "../apps/packaging/manifest.js";

/** What the list reads of an app. */
export type ListedApp = Pick<ResolvedApp, "appId" | "displayName"> & {
  manifest: Pick<ResolvedApp["manifest"], "description">;
};

/** Keeps what an app wrote on its line and inside the block around it. */
const clean = (text: string) => text.replace(/\s+/g, " ").replace(/</g, "‹").trim();

/** `description` on one line, cut to {@link DESCRIPTION_LISTED_CHARS} characters. */
function listedDescription(description: string): string {
  const chars = Array.from(clean(description));
  if (chars.length <= DESCRIPTION_LISTED_CHARS) return chars.join("");
  return `${chars
    .slice(0, DESCRIPTION_LISTED_CHARS - 1)
    .join("")
    .trimEnd()}…`;
}

/**
 * One line per app: its id, name and description. Sorted by id, so the same
 * apps always give the same lines, whatever order they were installed in.
 */
export function appListLines(apps: readonly ListedApp[]): string[] {
  return [...apps]
    .sort((a, b) => (a.appId < b.appId ? -1 : 1))
    .map(
      ({ appId, displayName, manifest }) =>
        `- ${appId} · ${clean(displayName)} · ${listedDescription(manifest.description)}`,
    );
}

/** The list as a turn's header. */
export function installedAppsBlock(apps: readonly ListedApp[]): string {
  if (apps.length === 0) return "<installed_apps/>";
  return ["<installed_apps>", ...appListLines(apps), "</installed_apps>"].join("\n");
}

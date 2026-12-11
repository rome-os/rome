import type { AppOrigin } from "@rome/api-types/apps";

// The sidebar's Recent zone is derived, never stored: which apps show is a pure
// function of the installed cards, the pin set, and a per-app "last opened"
// map that lives in this browser (see hooks/use-recent-apps.ts). Everything
// here takes `now` as an argument so the expiry edge is testable. The order
// is by recency when the page loads: after that, `keepSeenOrder` holds the
// visible tiles still until the next load.

/** Rail tiles shown before the More menu. */
export const RECENT_APPS_VISIBLE = 3;
/** An app leaves the zone after this long without being installed or opened.
 *  14 days, not 7: a weekly habit would otherwise expire an hour before its
 *  next use. */
const RECENT_APPS_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
/** appId → ISO-8601 time of the last recorded open. */
export type AppLastOpened = Record<string, string>;

export interface RecentAppCandidate {
  id: string;
  displayName: string;
  hasFrontend: boolean;
  href: string | null;
  status: string;
  origin?: AppOrigin;
  installedAt?: string | null;
}

function toMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

export function parseAppLastOpened(raw: unknown): AppLastOpened {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const out: AppLastOpened = {};
  for (const [id, value] of Object.entries(raw)) {
    if (typeof value === "string" && toMs(value) !== null) out[id] = value;
  }
  return out;
}

/** Entries older than the window can no longer affect the zone. Dropping them
 *  on write keeps the map bounded without needing the installed list. */
export function pruneAppLastOpened(lastOpened: AppLastOpened, now: number): AppLastOpened {
  const out: AppLastOpened = {};
  for (const [id, iso] of Object.entries(lastOpened)) {
    const ms = toMs(iso);
    if (ms !== null && now - ms <= RECENT_APPS_WINDOW_MS) out[id] = iso;
  }
  return out;
}

// Built-in apps all install in one pass on a fresh instance's first boot. If
// that counted as activity, a new guardian's first sidebar would be a column
// of system apps. They earn a place only by being opened.
function installSignalMs(app: RecentAppCandidate): number | null {
  return app.origin === "builtin" ? null : toMs(app.installedAt);
}

export function lastActiveMs(app: RecentAppCandidate, lastOpened: AppLastOpened): number | null {
  const opened = toMs(lastOpened[app.id]);
  const installed = installSignalMs(app);
  if (opened === null) return installed;
  if (installed === null) return opened;
  return Math.max(opened, installed);
}

/** Installed (with a known time) and never opened. Legacy installs have no
 *  `installedAt`, so rollout day does not light a dot on every old app. */
export function isUnopened(app: RecentAppCandidate, lastOpened: AppLastOpened): boolean {
  return installSignalMs(app) !== null && toMs(lastOpened[app.id]) === null;
}

export function selectRecentApps<T extends RecentAppCandidate>(
  apps: readonly T[],
  pinnedAppIds: ReadonlySet<string>,
  lastOpened: AppLastOpened,
  now: number,
): T[] {
  const rows: Array<{ app: T; at: number }> = [];
  for (const app of apps) {
    if (!app.hasFrontend || !app.href) continue;
    if (app.status === "disabled") continue;
    if (pinnedAppIds.has(app.id)) continue;
    const at = lastActiveMs(app, lastOpened);
    if (at === null || now - at > RECENT_APPS_WINDOW_MS) continue;
    rows.push({ app, at });
  }
  rows.sort((x, y) => y.at - x.at || x.app.displayName.localeCompare(y.app.displayName));
  return rows.map((row) => row.app);
}

/** An app in the order the sidebar shows, with its activity time as last
 *  seen and whether the last result listed it. */
export interface SeenRecentApp {
  id: string;
  at: number;
  shown: boolean;
}

/**
 * Puts `recent` (newest first) in the order the sidebar has already shown.
 * The first `RECENT_APPS_VISIBLE` apps, the tiles on screen, keep their
 * places even after one is opened again, so a click never moves a tile under
 * the pointer. Any other app opened since it was last seen, from the More
 * menu or the Apps page, moves to the top. An app that joins goes in before
 * the first shown app it is newer than. `seen` keeps apps that left the zone
 * too, such as one pinned, so one that comes back unopened returns to its
 * place. Returns the apps to show and the `seen` to pass next time.
 */
export function keepSeenOrder<T extends RecentAppCandidate>(
  recent: readonly T[],
  seen: readonly SeenRecentApp[],
  lastOpened: AppLastOpened,
): { apps: T[]; seen: SeenRecentApp[] } {
  const byId = new Map(recent.map((app) => [app.id, app]));
  const at = (app: T) => lastActiveMs(app, lastOpened) ?? 0;
  // The tiles on screen are the ones the last result put first, not the first
  // ones listed now: an app that comes back from a pin was not on screen.
  const tiles = new Set(
    seen
      .filter((entry) => entry.shown)
      .slice(0, RECENT_APPS_VISIBLE)
      .map((entry) => entry.id),
  );
  const moved: SeenRecentApp[] = [];
  const kept: SeenRecentApp[] = [];
  for (const entry of seen) {
    const app = byId.get(entry.id);
    if (app === undefined) {
      kept.push({ ...entry, shown: false });
      continue;
    }
    const appAt = at(app);
    // A tile takes in its new time, so it does not move up later when an
    // app above it pushes it into the More menu.
    if (tiles.has(entry.id)) kept.push({ id: entry.id, at: appAt, shown: true });
    else if (appAt > entry.at) moved.push({ id: entry.id, at: appAt, shown: true });
    else kept.push({ ...entry, shown: true });
  }
  moved.sort((x, y) => y.at - x.at);
  const nextSeen = [...moved, ...kept];
  const seenIds = new Set(nextSeen.map((entry) => entry.id));
  for (const app of recent) {
    if (seenIds.has(app.id)) continue;
    const appAt = at(app);
    const before = nextSeen.findIndex((entry) => {
      const other = byId.get(entry.id);
      return other !== undefined && at(other) < appAt;
    });
    nextSeen.splice(before === -1 ? nextSeen.length : before, 0, {
      id: app.id,
      at: appAt,
      shown: true,
    });
    seenIds.add(app.id);
  }
  return { apps: nextSeen.flatMap((entry) => byId.get(entry.id) ?? []), seen: nextSeen };
}

/**
 * Whether each person is at one of their web dashboards now, the guardian or
 * a visitor. A dashboard socket counts for {@link DASHBOARD_ACTIVE_MS} after
 * its last `active` signal, for the person signed in on it. After it says
 * `away` it counts for {@link DASHBOARD_AWAY_GRACE_MS} more at most, so a
 * glance at another window holds nothing back, and it stops counting at once
 * when it closes. While any of a person's dashboards counts, the Concierge
 * pushes nothing to that person's phone:
 * docs/architecture/notification-delivery.md.
 */
export const DASHBOARD_ACTIVE_MS = 60_000;
export const DASHBOARD_AWAY_GRACE_MS = 30_000;

/** What kind of client a dashboard runs in, for logs only. */
export type DashboardClient = "desktop app" | "browser";

/** One dashboard socket's signals. Every call after `close()` does nothing. */
export interface DashboardSocketActivity {
  active(): void;
  away(): void;
  close(): void;
}

/** One of a person's dashboards as it stood at one moment, for logs. */
export interface DashboardSeen {
  client: DashboardClient;
  /** Seconds since its last `active` signal, or null before its first. */
  activeAgoS: number | null;
  /** Seconds since it said `away`, or null while it has not since its last `active`. */
  awayAgoS: number | null;
  /** Whether it held back that person's pushes at that moment. */
  counts: boolean;
  /** Seconds it goes on counting without a new signal, 0 when it does not count. */
  countsForS: number;
}

interface SocketState {
  owner: string;
  client: DashboardClient;
  activeAt: number | null;
  awayAt: number | null;
}

const agoS = (now: number, at: number | null) =>
  at === null ? null : Math.round((now - at) / 100) / 10;

export class DashboardActivity {
  /** Each open dashboard socket's owner and its latest signals. */
  private readonly sockets = new Map<object, SocketState>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Starts tracking one of `owner`'s sockets, as not active until its first `active()`. */
  open(owner: string, client: DashboardClient = "browser"): DashboardSocketActivity {
    const socket = {};
    const state: SocketState = { owner, client, activeAt: null, awayAt: null };
    this.sockets.set(socket, state);
    let closed = false;
    return {
      active: () => {
        if (closed) return;
        state.activeAt = this.now();
        state.awayAt = null;
      },
      away: () => {
        if (closed) return;
        // The grace runs from when the person left, not from a repeated signal.
        state.awayAt ??= this.now();
      },
      close: () => {
        closed = true;
        this.sockets.delete(socket);
      },
    };
  }

  isActive(owner: string): boolean {
    return this.activeOwners().has(owner);
  }

  /** The people at one of their dashboards now. */
  activeOwners(): Set<string> {
    const owners = new Set<string>();
    for (const [owner, seen] of this.seen()) {
      if (seen.some((dashboard) => dashboard.counts)) owners.add(owner);
    }
    return owners;
  }

  /** Each person's open dashboards as they stand now. */
  seen(): Map<string, DashboardSeen[]> {
    const now = this.now();
    const byOwner = new Map<string, DashboardSeen[]>();
    for (const state of this.sockets.values()) {
      const countsForMs =
        state.activeAt === null
          ? 0
          : Math.max(
              0,
              Math.min(
                state.activeAt + DASHBOARD_ACTIVE_MS - now,
                state.awayAt === null ? Infinity : state.awayAt + DASHBOARD_AWAY_GRACE_MS - now,
              ),
            );
      const list = byOwner.get(state.owner) ?? [];
      list.push({
        client: state.client,
        activeAgoS: agoS(now, state.activeAt),
        awayAgoS: agoS(now, state.awayAt),
        counts: countsForMs > 0,
        // Up to the next tenth, so waiting this long always outlasts it.
        countsForS: Math.ceil(countsForMs / 100) / 10,
      });
      byOwner.set(state.owner, list);
    }
    return byOwner;
  }
}

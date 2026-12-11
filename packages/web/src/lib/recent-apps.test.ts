import { describe, expect, it } from "@rstest/core";
import {
  type RecentAppCandidate,
  isUnopened,
  keepSeenOrder,
  lastActiveMs,
  parseAppLastOpened,
  pruneAppLastOpened,
  selectRecentApps,
} from "./recent-apps";

const NOW = Date.parse("2026-09-17T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString();

function app(id: string, overrides: Partial<RecentAppCandidate> = {}): RecentAppCandidate {
  return {
    id,
    displayName: id,
    hasFrontend: true,
    href: `/apps/${id}`,
    status: "active",
    origin: "local",
    installedAt: null,
    ...overrides,
  };
}

describe("parseAppLastOpened", () => {
  it("keeps only string values that parse as dates", () => {
    expect(parseAppLastOpened({ a: iso(NOW), b: "not a date", c: 5, d: null })).toEqual({
      a: iso(NOW),
    });
  });

  it("returns an empty map for anything that is not a plain object", () => {
    expect(parseAppLastOpened(undefined)).toEqual({});
    expect(parseAppLastOpened(["x"])).toEqual({});
    expect(parseAppLastOpened("x")).toEqual({});
  });
});

describe("pruneAppLastOpened", () => {
  it("drops entries older than the window", () => {
    expect(
      pruneAppLastOpened({ keep: iso(NOW - 13 * DAY), drop: iso(NOW - 15 * DAY) }, NOW),
    ).toEqual({ keep: iso(NOW - 13 * DAY) });
  });
});

describe("lastActiveMs", () => {
  it("takes the later of install and last open", () => {
    const candidate = app("a", { installedAt: iso(NOW - 5 * DAY) });
    expect(lastActiveMs(candidate, { a: iso(NOW - DAY) })).toBe(NOW - DAY);
    expect(lastActiveMs(candidate, {})).toBe(NOW - 5 * DAY);
  });

  it("is null when there is neither signal", () => {
    expect(lastActiveMs(app("a"), {})).toBeNull();
  });

  it("ignores installedAt for built-in apps", () => {
    const builtin = app("a", { origin: "builtin", installedAt: iso(NOW) });
    expect(lastActiveMs(builtin, {})).toBeNull();
    expect(lastActiveMs(builtin, { a: iso(NOW - DAY) })).toBe(NOW - DAY);
  });
});

describe("isUnopened", () => {
  it("is true for an installed, never-opened, non-built-in app", () => {
    expect(isUnopened(app("a", { installedAt: iso(NOW) }), {})).toBe(true);
  });

  it("is false once opened, for legacy installs, and for built-ins", () => {
    expect(isUnopened(app("a", { installedAt: iso(NOW) }), { a: iso(NOW) })).toBe(false);
    expect(isUnopened(app("a"), {})).toBe(false);
    expect(isUnopened(app("a", { origin: "builtin", installedAt: iso(NOW) }), {})).toBe(false);
  });
});

describe("selectRecentApps", () => {
  const none = new Set<string>();

  it("orders by most recent activity first", () => {
    const apps = [app("old"), app("new"), app("built", { installedAt: iso(NOW - HOUR) })];
    const opened = { old: iso(NOW - 3 * DAY), new: iso(NOW - 2 * HOUR) };
    expect(selectRecentApps(apps, none, opened, NOW).map((a) => a.id)).toEqual([
      "built",
      "new",
      "old",
    ]);
  });

  it("keeps an app at 13 days 23 hours and drops it at 14 days 1 second", () => {
    const apps = [app("in"), app("out")];
    const opened = {
      in: iso(NOW - (14 * DAY - HOUR)),
      out: iso(NOW - (14 * DAY + 1000)),
    };
    expect(selectRecentApps(apps, none, opened, NOW).map((a) => a.id)).toEqual(["in"]);
  });

  it("excludes pinned, disabled, frontend-less, and signal-less apps", () => {
    const opened = { pinned: iso(NOW), off: iso(NOW), headless: iso(NOW), nolink: iso(NOW) };
    const apps = [
      app("pinned"),
      app("off", { status: "disabled" }),
      app("headless", { hasFrontend: false }),
      app("nolink", { href: null }),
      app("silent"),
    ];
    expect(selectRecentApps(apps, new Set(["pinned"]), opened, NOW)).toEqual([]);
  });

  it("does not let a freshly installed built-in app in until it is opened", () => {
    const builtin = app("sys", { origin: "builtin", installedAt: iso(NOW) });
    expect(selectRecentApps([builtin], none, {}, NOW)).toEqual([]);
    expect(selectRecentApps([builtin], none, { sys: iso(NOW) }, NOW)).toEqual([builtin]);
  });
});

describe("keepSeenOrder", () => {
  const ids = (list: readonly { id: string }[]) => list.map((a) => a.id);
  /** `seen` as a page load would have left it: each app at its time in `opened`. */
  const seenAt = (order: string[], opened: Record<string, string>) =>
    order.map((id) => ({ id, at: Date.parse(opened[id]), shown: true }));
  const apps = [app("a"), app("b"), app("c")];

  it("starts from the order it is given", () => {
    const opened = { a: iso(NOW - HOUR), b: iso(NOW - 2 * HOUR), c: iso(NOW - 3 * HOUR) };
    const result = keepSeenOrder(apps, [], opened);
    expect(ids(result.apps)).toEqual(["a", "b", "c"]);
    expect(result.seen).toEqual(seenAt(["a", "b", "c"], opened));
  });

  it("keeps a visible tile in place when it is opened again", () => {
    const before = { a: iso(NOW - HOUR), b: iso(NOW - 2 * HOUR), c: iso(NOW - 3 * HOUR) };
    const opened = { ...before, b: iso(NOW) };
    // Recency now says b, a, c; the sidebar already showed a, b, c.
    const live = [apps[1], apps[0], apps[2]];
    expect(ids(keepSeenOrder(live, seenAt(["a", "b", "c"], before), opened).apps)).toEqual([
      "a",
      "b",
      "c",
    ]);
  });

  it("moves an app opened from the More menu to the top", () => {
    const before = {
      a: iso(NOW - HOUR),
      b: iso(NOW - 2 * HOUR),
      c: iso(NOW - 3 * HOUR),
      d: iso(NOW - 4 * HOUR),
      e: iso(NOW - 5 * HOUR),
    };
    const opened = { ...before, e: iso(NOW) };
    const live = ["e", "a", "b", "c", "d"].map((id) => app(id));
    const result = keepSeenOrder(live, seenAt(["a", "b", "c", "d", "e"], before), opened);
    expect(ids(result.apps)).toEqual(["e", "a", "b", "c", "d"]);
  });

  it("does not move a tile up after it was opened and then pushed into More", () => {
    const before = {
      a: iso(NOW - HOUR),
      b: iso(NOW - 2 * HOUR),
      c: iso(NOW - 3 * HOUR),
      d: iso(NOW - 4 * HOUR),
    };
    const live = ["a", "b", "c", "d"].map((id) => app(id));
    // c, a tile, is opened: it stays third and takes in its new time.
    const clicked = { ...before, c: iso(NOW - 30 * 60_000) };
    const first = keepSeenOrder(live, seenAt(["a", "b", "c", "d"], before), clicked);
    expect(ids(first.apps)).toEqual(["a", "b", "c", "d"]);
    // d is opened from More: it goes first and pushes c into More, where c stays.
    const fromMore = { ...clicked, d: iso(NOW) };
    const second = keepSeenOrder(live, first.seen, fromMore);
    expect(ids(second.apps)).toEqual(["d", "a", "b", "c"]);
    expect(ids(keepSeenOrder(live, second.seen, fromMore).apps)).toEqual(["d", "a", "b", "c"]);
  });

  it("puts an app that joins before the first shown app it is newer than", () => {
    const opened = {
      a: iso(NOW - HOUR),
      b: iso(NOW - 3 * HOUR),
      fresh: iso(NOW),
      middle: iso(NOW - 2 * HOUR),
      old: iso(NOW - 4 * HOUR),
    };
    const live = [app("fresh"), app("a"), app("middle"), app("b"), app("old")];
    const result = keepSeenOrder(live, seenAt(["a", "b"], opened), opened);
    expect(ids(result.apps)).toEqual(["fresh", "a", "middle", "b", "old"]);
    expect(ids(result.seen)).toEqual(["fresh", "a", "middle", "b", "old"]);
  });

  it("returns an app that left and came back unopened to its place", () => {
    const opened = { a: iso(NOW - HOUR), b: iso(NOW - 2 * HOUR), c: iso(NOW - 3 * HOUR) };
    // b was pinned: it leaves the list but keeps its place in `seen`.
    const without = keepSeenOrder([apps[0], apps[2]], seenAt(["a", "b", "c"], opened), opened);
    expect(ids(without.apps)).toEqual(["a", "c"]);
    expect(ids(without.seen)).toEqual(["a", "b", "c"]);
    expect(ids(keepSeenOrder(apps, without.seen, opened).apps)).toEqual(["a", "b", "c"]);
  });

  it("moves an app opened while it was pinned to the top when it comes back", () => {
    const before = {
      a: iso(NOW - HOUR),
      b: iso(NOW - 2 * HOUR),
      c: iso(NOW - 3 * HOUR),
      d: iso(NOW - 4 * HOUR),
    };
    const all = ["a", "b", "c", "d"].map((id) => app(id));
    const without = keepSeenOrder(
      all.filter((a) => a.id !== "b"),
      seenAt(["a", "b", "c", "d"], before),
      before,
    );
    const opened = { ...before, b: iso(NOW) };
    expect(ids(keepSeenOrder(all, without.seen, opened).apps)).toEqual(["b", "a", "c", "d"]);
  });
});

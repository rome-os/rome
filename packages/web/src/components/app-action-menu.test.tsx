import { afterEach, describe, expect, it, rs } from "@rstest/core";
import type { TFunction } from "i18next";
import type { InstalledAppCard } from "@rome/api-types/apps";
import type { AppLifecycle } from "@/hooks/use-app-lifecycle";
import type { UpgradeCandidate } from "@/hooks/use-apps";
import { getAppActionMenuEntries, type AppActionMenuEntry } from "./app-action-menu";

// Labels come back as raw i18n keys; the tests assert structure, not copy.
const t = ((key: string) => key) as TFunction<"apps">;

function makeApp(overrides: Partial<InstalledAppCard> = {}): InstalledAppCard {
  return {
    id: "@ray/demo",
    version: "1.2.0",
    description: "",
    displayName: "Demo",
    status: "active",
    phase: "installed",
    hasFrontend: true,
    href: "/apps/@ray/demo",
    fullHref: "/full/apps/@ray/demo",
    capabilities: [],
    capabilityDetails: { agents: [], actions: [], skills: [], hooks: [] },
    isEnabled: true,
    canToggle: true,
    canUninstall: true,
    canPublish: true,
    accessMode: "private",
    isPublic: false,
    cloudAllowedEmails: [],
    canManagePublicAccess: true,
    source: { mode: "source", path: "projects/apps/demo" },
    projectPath: "projects/apps/demo",
    origin: "local",
    iconUrl: null,
    ...overrides,
  };
}

function makeLifecycle(overrides: Partial<AppLifecycle> = {}): AppLifecycle {
  return {
    lifecycleBusy: false,
    accessBusy: false,
    bulkUpgradePending: false,
    isAppActing: () => false,
    actingLabelFor: () => null,
    freshCandidate: () => undefined,
    upgradeTargets: [],
    toggle: rs.fn(),
    upgrade: rs.fn(),
    upgradeAll: rs.fn(),
    requestUninstall: rs.fn(),
    requestPublish: rs.fn(),
    requestAccess: rs.fn(),
    chatWithApp: rs.fn(),
    dialogs: null,
    ...overrides,
  };
}

const keysOf = (entries: AppActionMenuEntry[]) => entries.map((entry) => entry.key);

describe("getAppActionMenuEntries", () => {
  it("yields the full ordered menu for a fully-capable app", () => {
    const entries = getAppActionMenuEntries({
      app: makeApp(),
      lifecycle: makeLifecycle(),
      t,
      disabled: false,
      pin: { pinned: false, onToggle: rs.fn() },
      onRemix: rs.fn(),
    });
    expect(keysOf(entries)).toEqual([
      "details",
      "chat",
      "full-view",
      "pin",
      "distribution-separator",
      "access",
      "publish",
      "danger-separator",
      "toggle",
      "uninstall",
      "uninstall-purge",
    ]);
  });

  it("collapses to just View details when no capability applies", () => {
    const entries = getAppActionMenuEntries({
      app: makeApp({
        hasFrontend: false,
        href: null,
        fullHref: null,
        projectPath: null,
        canToggle: false,
        canUninstall: false,
        canPublish: false,
        canManagePublicAccess: false,
      }),
      lifecycle: makeLifecycle(),
      t,
      disabled: false,
      pin: { pinned: false, onToggle: rs.fn() },
      onRemix: rs.fn(),
    });
    expect(keysOf(entries)).toEqual(["details"]);
  });

  it("prepends the upgrade entry when a fresh candidate exists", () => {
    const candidate: UpgradeCandidate = {
      appId: "@ray/demo",
      currentVersion: "1.2.0",
      availableVersion: "1.3.0",
      targetSource: { mode: "source", path: "projects/apps/demo" },
    };
    const entries = getAppActionMenuEntries({
      app: makeApp(),
      lifecycle: makeLifecycle({ freshCandidate: () => candidate }),
      t,
      disabled: false,
      pin: { pinned: false, onToggle: rs.fn() },
      onRemix: rs.fn(),
    });
    expect(keysOf(entries).slice(0, 3)).toEqual(["upgrade", "upgrade-separator", "details"]);
  });

  it("shows Remix only for a remixable app", () => {
    const remixable = makeApp({ origin: "appstore", includeSource: true });
    const remixableEntries = getAppActionMenuEntries({
      app: remixable,
      lifecycle: makeLifecycle(),
      t,
      disabled: false,
      pin: { pinned: false, onToggle: rs.fn() },
      onRemix: rs.fn(),
    });
    expect(keysOf(remixableEntries).slice(0, 2)).toEqual(["remix", "remix-separator"]);

    const notRemixable = getAppActionMenuEntries({
      app: makeApp({ origin: "local" }),
      lifecycle: makeLifecycle(),
      t,
      disabled: false,
      pin: { pinned: false, onToggle: rs.fn() },
      onRemix: rs.fn(),
    });
    expect(keysOf(notRemixable)).not.toContain("remix");
  });

  it("hides Pin without an embedded frontend", () => {
    const noFrontend = getAppActionMenuEntries({
      app: makeApp({ hasFrontend: false, href: null }),
      lifecycle: makeLifecycle(),
      t,
      disabled: false,
      pin: { pinned: false, onToggle: rs.fn() },
      onRemix: rs.fn(),
    });
    expect(keysOf(noFrontend)).not.toContain("pin");
  });

  it("marks destructive entries and routes disabled only to mutating ones", () => {
    const entries = getAppActionMenuEntries({
      app: makeApp(),
      lifecycle: makeLifecycle(),
      t,
      disabled: true,
      pin: { pinned: false, onToggle: rs.fn() },
      onRemix: rs.fn(),
    });
    const byKey = new Map(entries.map((entry) => [entry.key, entry]));
    const action = (key: string) => {
      const entry = byKey.get(key);
      if (entry?.type !== "action") throw new Error(`expected action entry: ${key}`);
      return entry;
    };
    // Enabled app: Disable reads as destructive; uninstalls always do.
    expect(action("toggle").destructive).toBe(true);
    expect(action("uninstall").destructive).toBe(true);
    expect(action("uninstall-purge").destructive).toBe(true);
    expect(action("access").destructive).toBeUndefined();
    // Busy lifecycle grays the writes but never the navigational entries.
    expect(action("toggle").disabled).toBe(true);
    expect(action("publish").disabled).toBe(true);
    expect(action("uninstall").disabled).toBe(true);
    expect(action("chat").disabled).toBeUndefined();
    expect(action("pin").disabled).toBeUndefined();
  });

  it("reads Enable (non-destructive) for a disabled app", () => {
    const entries = getAppActionMenuEntries({
      app: makeApp({ isEnabled: false, status: "disabled" }),
      lifecycle: makeLifecycle(),
      t,
      disabled: false,
      pin: { pinned: false, onToggle: rs.fn() },
      onRemix: rs.fn(),
    });
    const toggle = entries.find((entry) => entry.key === "toggle");
    expect(toggle?.type === "action" && toggle.destructive).toBe(false);
    expect(toggle?.type === "action" && toggle.label).toBe("toggle.enable");
  });

  it("wires entry callbacks to the lifecycle", () => {
    const lifecycle = makeLifecycle();
    const app = makeApp();
    const entries = getAppActionMenuEntries({
      app,
      lifecycle,
      t,
      disabled: false,
      pin: { pinned: false, onToggle: rs.fn() },
      onRemix: rs.fn(),
    });
    const select = (key: string) => {
      const entry = entries.find((candidate) => candidate.key === key);
      if (entry?.type !== "action") throw new Error(`expected action entry: ${key}`);
      entry.onSelect();
    };
    select("chat");
    expect(lifecycle.chatWithApp).toHaveBeenCalledWith(app);
    select("uninstall");
    expect(lifecycle.requestUninstall).toHaveBeenCalledWith(app, false);
    select("uninstall-purge");
    expect(lifecycle.requestUninstall).toHaveBeenCalledWith(app, true);
  });
});

describe("Add to Desktop", () => {
  const menu = (app = makeApp(), shareShortcutApp: string | null = null) =>
    getAppActionMenuEntries({
      app,
      lifecycle: makeLifecycle(),
      t,
      disabled: false,
      pin: { pinned: false, onToggle: rs.fn() },
      onRemix: rs.fn(),
      shareShortcutApp,
    });

  afterEach(() => {
    Reflect.deleteProperty(globalThis, "window");
  });

  it("is offered in a Mac app that can put apps on the Desktop, and adds this app", () => {
    const addToDesktop = rs.fn(async () => ({ path: "/Users/me/Desktop/Demo.app" }));
    Object.assign(globalThis, { window: { rome: { apps: { addToDesktop } } } });
    const entries = menu();
    expect(keysOf(entries).slice(0, 5)).toEqual([
      "details",
      "chat",
      "full-view",
      "add-to-desktop",
      "pin",
    ]);
    const entry = entries.find((e) => e.key === "add-to-desktop");
    if (entry?.type !== "action") throw new Error("missing Add to Desktop");
    expect(entry.label).toBe("installed.addToDesktop");
    entry.onSelect();
    expect(addToDesktop).toHaveBeenCalledWith("@ray/demo");
  });

  it("is not offered for an app without a page, or by a Mac app without it", () => {
    Object.assign(globalThis, { window: { rome: { apps: { addToDesktop: rs.fn() } } } });
    expect(keysOf(menu(makeApp({ hasFrontend: false, href: null })))).not.toContain(
      "add-to-desktop",
    );
    Object.assign(globalThis, { window: { rome: {} } });
    expect(keysOf(menu())).not.toContain("add-to-desktop");
  });

  it("offers the share shortcut for an app that takes shared text, and assigns it", () => {
    const useWithShareShortcut = rs.fn(async () => ({ shortcut: "⌥D" }));
    Object.assign(globalThis, {
      window: { rome: { apps: { addToDesktop: rs.fn(), useWithShareShortcut } } },
    });
    const entry = menu(makeApp({ acceptsSharedText: true })).find(
      (e) => e.key === "share-shortcut",
    );
    if (entry?.type !== "action") throw new Error("missing the share shortcut");
    expect(entry.label).toBe("installed.useWithShareShortcut");
    entry.onSelect();
    expect(useWithShareShortcut).toHaveBeenCalledWith("@ray/demo");
  });

  it("offers to turn the share shortcut off in the app it opens", () => {
    const useWithShareShortcut = rs.fn();
    const stopShareShortcut = rs.fn(async () => {});
    const shareShortcutApp = rs.fn(async () => null);
    Object.assign(globalThis, {
      window: { rome: { apps: { useWithShareShortcut, shareShortcutApp, stopShareShortcut } } },
    });
    const app = makeApp({ acceptsSharedText: true });
    const entry = menu(app, "@ray/demo").find((e) => e.key === "share-shortcut");
    if (entry?.type !== "action") throw new Error("missing the share shortcut");
    expect(entry.label).toBe("installed.stopShareShortcut");
    entry.onSelect();
    expect(stopShareShortcut).toHaveBeenCalled();
    expect(useWithShareShortcut).not.toHaveBeenCalled();

    const other = menu(app, "@ray/other").find((e) => e.key === "share-shortcut");
    expect(other?.type === "action" && other.label).toBe("installed.useWithShareShortcut");
  });

  it("does not offer the share shortcut for an app that takes no shared text", () => {
    Object.assign(globalThis, {
      window: { rome: { apps: { addToDesktop: rs.fn(), useWithShareShortcut: rs.fn() } } },
    });
    expect(keysOf(menu())).not.toContain("share-shortcut");
    Object.assign(globalThis, { window: { rome: { apps: { addToDesktop: rs.fn() } } } });
    expect(keysOf(menu(makeApp({ acceptsSharedText: true })))).not.toContain("share-shortcut");
  });
});

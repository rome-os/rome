import { describe, expect, it, rs } from "@rstest/core";

rs.mock("./logger", () => ({
  createLogger: () => ({ error: rs.fn(), info: rs.fn(), warn: rs.fn() }),
}));

import type { MessageBoxOptions } from "electron";
import { createRomeMenu, type RomeMenuDeps, type RomeMenuView, romeMenuItems } from "./rome-menu";
import type { UpdateStatus } from "./updater";

const ray = { id: "i1", name: "Ray's Rome", origin: "https://ray.romeos.cc", status: "running" };
const team = { id: "i2", name: "Team Rome", origin: "https://team.romeos.cc", status: "stopped" };

const upToDate: RomeMenuView["update"] = {
  state: "not-available",
  autoUpdateEnabled: true,
  progress: null,
};

function view(patch: Partial<RomeMenuView> = {}): RomeMenuView {
  return {
    signedIn: true,
    current: { id: ray.id, name: ray.name },
    romes: [ray, team],
    update: upToDate,
    ...patch,
  };
}

const noActions = {
  choose: rs.fn(),
  signIn: rs.fn(),
  checkForUpdates: rs.fn(),
  installUpdate: rs.fn(),
  setAutoCheck: rs.fn(),
  viewComputerUseLogs: rs.fn(),
  viewLogs: rs.fn(),
  signOut: rs.fn(),
};

type Item = Electron.MenuItemConstructorOptions;

/** Each item's label, with a submenu's labels after it in brackets. */
const labels = (items: Item[]): unknown[] =>
  items.map((item) =>
    item.type === "separator"
      ? "—"
      : Array.isArray(item.submenu)
        ? [item.label, labels(item.submenu)]
        : item.label,
  );

/** The item at a path of labels, such as ["Updates", "Check for Updates…"]. */
const at = (items: Item[], ...path: string[]): Item | undefined => {
  let item: Item | undefined;
  let level: Item[] = items;
  for (const label of path) {
    item = level.find((entry) => entry.label === label);
    level = (item?.submenu as Item[] | undefined) ?? [];
  }
  return item;
};

const submenu = (items: Item[], label: string) => at(items, label)?.submenu as Item[];

const click = (item: Item | undefined, checked = false) =>
  (item?.click as (item: { checked: boolean }) => void)({ checked });

describe("romeMenuItems", () => {
  it("groups updates, logs and the Romes, then logs out", () => {
    const items = romeMenuItems(view(), noActions);
    expect(labels(items)).toEqual([
      ["Updates", ["Check for Updates…", "Update Automatically"]],
      ["Logs", ["Computer Use Logs…", "Rome Logs"]],
      ["Instances", ["Ray's Rome", "Team Rome — Stopped"]],
      "Log Out…",
    ]);
    expect(submenu(items, "Instances").map((item) => [item.type, item.checked])).toEqual([
      ["radio", true],
      ["radio", false],
    ]);
    expect(at(items, "Updates", "Update Automatically")).toMatchObject({
      type: "checkbox",
      checked: true,
    });
  });

  it("offers sign-in and no log-out while signed out", () => {
    const items = romeMenuItems(view({ signedIn: false, current: null, romes: null }), noActions);
    expect(labels(items)).toEqual([
      ["Updates", ["Check for Updates…", "Update Automatically"]],
      ["Logs", ["Computer Use Logs…", "Rome Logs"]],
      ["Instances", ["Sign In…"]],
    ]);
  });

  it("names the open Rome before its account list has loaded", () => {
    const items = romeMenuItems(view({ romes: null }), noActions);
    expect(submenu(items, "Instances")).toEqual([
      expect.objectContaining({ label: "Ray's Rome", checked: true }),
    ]);
  });

  it.each([
    [{ state: "checking" }, "Checking for Updates…", false],
    [{ state: "available" }, "Downloading Update…", false],
    [
      {
        state: "downloading",
        progress: { percent: 41.6, transferred: 0, total: 0, bytesPerSecond: 0 },
      },
      "Downloading Update… 42%",
      false,
    ],
    [{ state: "downloaded" }, "Restart to Install", true],
    [{ state: "error" }, "Check for Updates…", true],
    [{ state: "idle" }, "Check for Updates…", true],
  ] as const)("shows the update item for %o", (update, label, enabled) => {
    const items = romeMenuItems(view({ update: { ...upToDate, ...update } }), noActions);
    const item = at(items, "Updates", label);
    expect(item).toBeDefined();
    expect(item?.enabled ?? true).toBe(enabled);
  });

  it("speaks the app's language", () => {
    const items = romeMenuItems(
      view({ update: { ...upToDate, state: "downloaded" } }),
      noActions,
      "zh-Hans",
    );
    expect(labels(items)).toEqual([
      ["更新", ["重启以安装", "自动更新"]],
      ["日志", ["Computer Use 日志…", "Rome 日志"]],
      ["实例", ["Ray's Rome", "Team Rome — 已停止"]],
      "退出登录…",
    ]);
  });

  it("wires each item to its action", () => {
    const actions = {
      choose: rs.fn(),
      signIn: rs.fn(),
      checkForUpdates: rs.fn(),
      installUpdate: rs.fn(),
      setAutoCheck: rs.fn(),
      viewComputerUseLogs: rs.fn(),
      viewLogs: rs.fn(),
      signOut: rs.fn(),
    };
    const items = romeMenuItems(view(), actions);
    click(at(items, "Instances", "Team Rome — Stopped"));
    click(at(items, "Updates", "Check for Updates…"));
    click(at(items, "Updates", "Update Automatically"), false);
    click(at(items, "Logs", "Computer Use Logs…"));
    click(at(items, "Logs", "Rome Logs"));
    click(at(items, "Log Out…"));
    expect(actions.choose).toHaveBeenCalledWith(team);
    expect(actions.checkForUpdates).toHaveBeenCalled();
    expect(actions.setAutoCheck).toHaveBeenCalledWith(false);
    expect(actions.viewComputerUseLogs).toHaveBeenCalled();
    expect(actions.viewLogs).toHaveBeenCalled();
    expect(actions.signOut).toHaveBeenCalled();
    const downloaded = romeMenuItems(
      view({ update: { ...upToDate, state: "downloaded" } }),
      actions,
    );
    click(at(downloaded, "Updates", "Restart to Install"));
    expect(actions.installUpdate).toHaveBeenCalled();
  });
});

function setup(patch: Partial<RomeMenuDeps> = {}) {
  let signedIn = true;
  let answer = true;
  const asked: MessageBoxOptions[] = [];
  const updateListeners: (() => void)[] = [];
  const status: UpdateStatus = {
    state: "not-available",
    autoUpdateEnabled: true,
    currentVersion: "1.2.3",
    updateVersion: null,
    lastCheckedAt: null,
    message: "",
    error: null,
    progress: null,
  };
  const deps: RomeMenuDeps = {
    isSignedIn: rs.fn(async () => signedIn),
    listRomes: rs.fn(async () => [ray, team]),
    current: () => ({ id: ray.id, name: ray.name }),
    romeOpen: () => true,
    choose: rs.fn(),
    showSignIn: rs.fn(),
    signOut: rs.fn(async () => {
      signedIn = false;
    }),
    openLogs: rs.fn(async () => {}),
    openComputerUseLogs: rs.fn(),
    updater: {
      status: () => status,
      check: rs.fn(async () => {}),
      install: rs.fn(async () => {}),
      setAutoCheck: rs.fn(),
      onChange: (listener) => updateListeners.push(listener),
    },
    confirm: rs.fn(async (options: MessageBoxOptions) => {
      asked.push(options);
      return answer;
    }),
    locale: () => "en",
    ...patch,
  };
  const menu = createRomeMenu(deps);
  return {
    deps,
    menu,
    asked,
    updateListeners,
    answer: (value: boolean) => {
      answer = value;
    },
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("createRomeMenu", () => {
  it("reads the account ahead, since a native menu cannot wait", async () => {
    const { menu } = setup();
    const changed = rs.fn();
    menu.onChange(changed);
    expect(labels(submenu(menu.items(), "Instances"))).toEqual(["Sign In…"]);
    await menu.refresh();
    expect(changed).toHaveBeenCalledTimes(1);
    expect(labels(submenu(menu.items(), "Instances"))).toEqual([
      "Ray's Rome",
      "Team Rome — Stopped",
    ]);
  });

  it("reads once for several menus opening together", async () => {
    const { menu, deps } = setup();
    await Promise.all([menu.refresh(), menu.refresh()]);
    expect(deps.listRomes).toHaveBeenCalledTimes(1);
  });

  it("keeps the last list when a read fails", async () => {
    const listRomes = rs.fn(async () => [ray, team]);
    const { menu } = setup({ listRomes });
    await menu.refresh();
    listRomes.mockRejectedValueOnce(new Error("offline"));
    await menu.refresh();
    expect(labels(submenu(menu.items(), "Instances"))).toEqual([
      "Ray's Rome",
      "Team Rome — Stopped",
    ]);
  });

  it("shows sign-in again when Rome Cloud rejected the credential while listing", async () => {
    let signedIn = true;
    const { menu } = setup({
      isSignedIn: async () => signedIn,
      listRomes: async () => {
        signedIn = false;
        throw new Error("cloud_unauthorized");
      },
    });
    await menu.refresh();
    expect(labels(submenu(menu.items(), "Instances"))).toEqual(["Sign In…"]);
  });

  it("asks before switching, and switches only on yes", async () => {
    const { menu, deps, asked, answer } = setup();
    await menu.refresh();
    const changed = rs.fn();
    menu.onChange(changed);
    answer(false);
    click(submenu(menu.items(), "Instances")[1]);
    await settle();
    expect(asked.at(-1)).toMatchObject({
      message: "Switch to Team Rome?",
      detail: "Rome restarts.",
      buttons: ["Switch", "Cancel"],
      cancelId: 1,
    });
    expect(deps.choose).not.toHaveBeenCalled();
    // The radio ticked itself on the click; the rebuild puts the tick back.
    expect(changed).toHaveBeenCalled();
    answer(true);
    click(submenu(menu.items(), "Instances")[1]);
    await settle();
    expect(deps.choose).toHaveBeenCalledWith(team);
  });

  it("does not say it restarts when no Rome is open yet", async () => {
    const { menu, asked } = setup({ romeOpen: () => false });
    await menu.refresh();
    click(submenu(menu.items(), "Instances")[1]);
    await settle();
    expect(asked.at(-1)?.detail).toBeUndefined();
  });

  it("does nothing for the Rome that is already open", async () => {
    const { menu, deps } = setup();
    await menu.refresh();
    click(submenu(menu.items(), "Instances")[0]);
    await settle();
    expect(deps.confirm).not.toHaveBeenCalled();
    expect(deps.choose).not.toHaveBeenCalled();
  });

  it("asks before logging out, then reads the account again", async () => {
    const { menu, deps, asked, answer } = setup();
    await menu.refresh();
    answer(false);
    click(at(menu.items(), "Log Out…"));
    await settle();
    expect(deps.signOut).not.toHaveBeenCalled();
    answer(true);
    click(at(menu.items(), "Log Out…"));
    await settle();
    await settle();
    expect(asked.at(-1)).toMatchObject({
      message: "Log out of Rome Cloud?",
      buttons: ["Log Out", "Cancel"],
    });
    expect(deps.signOut).toHaveBeenCalledTimes(1);
    expect(labels(submenu(menu.items(), "Instances"))).toEqual(["Sign In…"]);
  });

  it("answers whether the dashboard's sign-out went ahead", async () => {
    const { menu, deps, answer } = setup();
    answer(false);
    await expect(menu.signOut()).resolves.toBe(false);
    expect(deps.signOut).not.toHaveBeenCalled();
    answer(true);
    await expect(menu.signOut()).resolves.toBe(true);
    expect(deps.signOut).toHaveBeenCalledTimes(1);
  });

  it("rebuilds when the update status changes", () => {
    const { menu, updateListeners } = setup();
    const changed = rs.fn();
    menu.onChange(changed);
    for (const listener of updateListeners) listener();
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("passes update, log and sign-in clicks through", async () => {
    const { menu, deps } = setup();
    const items = menu.items();
    click(at(items, "Instances", "Sign In…"));
    click(at(items, "Updates", "Check for Updates…"));
    click(at(items, "Updates", "Update Automatically"), false);
    click(at(items, "Logs", "Computer Use Logs…"));
    click(at(items, "Logs", "Rome Logs"));
    expect(deps.showSignIn).toHaveBeenCalled();
    expect(deps.updater.check).toHaveBeenCalled();
    expect(deps.updater.setAutoCheck).toHaveBeenCalledWith(false);
    expect(deps.openComputerUseLogs).toHaveBeenCalled();
    expect(deps.openLogs).toHaveBeenCalled();
  });
});

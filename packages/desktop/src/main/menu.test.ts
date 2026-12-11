import { EventEmitter } from "events";
import { afterAll, beforeAll, expect, it, rs } from "@rstest/core";

const built = rs.hoisted(
  () => [] as { template: Electron.MenuItemConstructorOptions[]; holder: EventEmitter }[],
);
const setApplicationMenu = rs.hoisted(() => rs.fn());

rs.mock("electron", () => ({
  app: { name: "Rome" },
  Menu: {
    buildFromTemplate: (template: Electron.MenuItemConstructorOptions[]) => {
      const holder = new EventEmitter();
      built.push({ template, holder });
      return { items: [{ submenu: holder }] };
    },
    setApplicationMenu,
  },
  shell: { openExternal: rs.fn() },
}));
rs.mock("./lifecycle", () => ({ requestStopAndQuit: rs.fn() }));

import { setupApplicationMenu } from "./menu";

const platform = process.platform;
beforeAll(() => {
  Object.defineProperty(process, "platform", { value: "darwin" });
});
afterAll(() => {
  Object.defineProperty(process, "platform", { value: platform });
});

function appMenu(): Electron.MenuItemConstructorOptions[] {
  return built.at(-1)?.template[0]?.submenu as Electron.MenuItemConstructorOptions[];
}

function setup() {
  let romeItems: Electron.MenuItemConstructorOptions[] = [{ label: "Ray's Rome" }];
  const options = {
    showDashboard: rs.fn(),
    openSettings: rs.fn(),
    openAuditLog: rs.fn(),
    rome: () => ({ label: "Rome", items: romeItems }),
    onRomeMenuWillShow: rs.fn(),
  };
  const menu = setupApplicationMenu(options);
  return {
    menu,
    options,
    setRomeItems: (items: Electron.MenuItemConstructorOptions[]) => {
      romeItems = items;
    },
  };
}

it("opens the Rome's Settings on ⌘, and carries the Rome menu", () => {
  const { options } = setup();
  const items = appMenu();
  const settings = items.find((item) => item.label === "Settings…");
  expect(settings?.accelerator).toBe("CmdOrCtrl+,");
  (settings?.click as () => void)();
  expect(options.openSettings).toHaveBeenCalled();
  expect(items.find((item) => item.label === "Rome")?.submenu).toEqual([{ label: "Ray's Rome" }]);
  // Updates live in the Rome menu now, not beside About.
  expect(items.some((item) => item.label === "Check for Updates…")).toBe(false);
  expect(setApplicationMenu).toHaveBeenCalled();
});

it("reads the account when the menu opens, and rebuilds only after it closes", () => {
  const { menu, options, setRomeItems } = setup();
  const before = built.length;
  const holder = built.at(-1)!.holder;
  holder.emit("menu-will-show");
  expect(options.onRomeMenuWillShow).toHaveBeenCalled();
  setRomeItems([{ label: "Team Rome" }]);
  menu.rebuild();
  expect(built.length).toBe(before);
  holder.emit("menu-will-close");
  expect(built.length).toBe(before + 1);
  expect(appMenu().find((item) => item.label === "Rome")?.submenu).toEqual([
    { label: "Team Rome" },
  ]);
  menu.rebuild();
  expect(built.length).toBe(before + 2);
});

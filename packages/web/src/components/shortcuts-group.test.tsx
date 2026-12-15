// @rstest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import i18n from "@/i18n";
import type { DesktopQuickStartShortcut } from "@/lib/electron-shell";
import { ShortcutsGroup } from "./shortcuts-group";

rs.mock("@/hooks/use-concierge", () => ({ useConciergeName: () => "Milo" }));

const ALT_SPACE: DesktopQuickStartShortcut = {
  accelerator: "Alt+Space",
  label: "⌥Space",
  registered: true,
  recording: false,
  problem: null,
};
const RECORDING: DesktopQuickStartShortcut = { ...ALT_SPACE, recording: true };
const OFF: DesktopQuickStartShortcut = {
  accelerator: null,
  label: null,
  registered: false,
  recording: false,
  problem: null,
};

/** The Mac app's bridge; `push` is the app telling the page the key changed. */
function bridge(initial: DesktopQuickStartShortcut | null = ALT_SPACE) {
  let listener: ((shortcut: DesktopQuickStartShortcut) => void) | null = null;
  const value = {
    get: rs.fn(async () => initial),
    record: rs.fn(async (recording: boolean) => (recording ? RECORDING : ALT_SPACE)),
    turnOff: rs.fn(async () => OFF),
    onChange: rs.fn((callback: (shortcut: DesktopQuickStartShortcut) => void) => {
      listener = callback;
      return () => {
        listener = null;
      };
    }),
  };
  window.rome = { quickStartShortcut: value };
  const push = async (shortcut: DesktopQuickStartShortcut) => {
    await act(async () => listener?.(shortcut));
  };
  return { ...value, push, listening: () => listener !== null };
}

async function mount() {
  const view = render(<ShortcutsGroup />);
  await act(async () => {});
  return view;
}

const keyButton = () => screen.getByRole("button", { name: "Change the quick start shortcut" });

beforeAll(async () => {
  await i18n.changeLanguage("en");
});
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, "rome");
});

describe("ShortcutsGroup", () => {
  it("shows nothing in a browser, or in a Mac app without quick start", async () => {
    await mount();
    expect(screen.queryByText("Shortcuts")).toBeNull();
    bridge(null);
    await mount();
    expect(screen.queryByText("Shortcuts")).toBeNull();
  });

  it("shows the key the Mac app holds, with ✕ to turn it off", async () => {
    bridge();
    await mount();
    expect(screen.getByText("Shortcuts")).toBeTruthy();
    expect(screen.getByText("Opens a box for a message to Milo from any app")).toBeTruthy();
    expect(keyButton().textContent).toBe("⌥Space");
    expect(screen.getByRole("button", { name: "Turn off the shortcut" })).toBeTruthy();
  });

  it("has the Mac app record a new key, and shows what the app made of it", async () => {
    const app = bridge();
    await mount();
    await act(async () => {
      fireEvent.click(keyButton());
    });
    expect(app.record).toHaveBeenLastCalledWith(true);
    const recorder = screen.getByRole("button", { name: "Type a shortcut…" });
    expect(recorder.getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByRole("button", { name: "Turn off the shortcut" })).toBeNull();

    await app.push({ ...RECORDING, problem: { reason: "invalid" } });
    expect(screen.getByRole("alert").textContent).toBe("Use ⌘, ⌃ or ⌥ with a key.");

    await app.push({ ...ALT_SPACE, accelerator: "Shift+Command+K", label: "⇧⌘K" });
    expect(keyButton().textContent).toBe("⇧⌘K");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says when a key is another of Rome's, and when a key does not work", async () => {
    const app = bridge();
    await mount();
    await app.push({ ...RECORDING, problem: { reason: "reserved", label: "⌥D" } });
    expect(screen.getByRole("alert").textContent).toBe(
      "⌥D is already one of Rome's shortcuts. Choose another shortcut.",
    );
    await app.push({
      ...ALT_SPACE,
      registered: false,
      problem: { reason: "taken", label: "⌥Space" },
    });
    expect(screen.getByRole("alert").textContent).toBe(
      "⌥Space does not work right now. Another app or macOS may be using it. Choose another shortcut.",
    );
  });

  it("ends recording when the key loses focus, or Settings closes", async () => {
    const app = bridge(RECORDING);
    const view = await mount();
    fireEvent.blur(screen.getByRole("button", { name: "Type a shortcut…" }));
    expect(app.record).toHaveBeenLastCalledWith(false);

    app.record.mockClear();
    view.unmount();
    expect(app.record).toHaveBeenCalledExactlyOnceWith(false);
    expect(app.listening()).toBe(false);
  });

  it("turns the key off with ✕", async () => {
    const app = bridge();
    await mount();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Turn off the shortcut" }));
    });
    expect(app.turnOff).toHaveBeenCalledOnce();
    expect(keyButton().textContent).toBe("Off");
    expect(screen.queryByRole("button", { name: "Turn off the shortcut" })).toBeNull();
  });

  it("shows the Point and Chat key beside the quick start key, each with its own controls", async () => {
    const quick = bridge();
    const point = {
      get: rs.fn(async () => ({ ...ALT_SPACE, accelerator: "Alt+Shift+Space", label: "⌥⇧Space" })),
      record: rs.fn(async () => RECORDING),
      turnOff: rs.fn(async () => OFF),
      onChange: rs.fn(() => () => {}),
    };
    Object.assign(window.rome as object, { pointChatShortcut: point });
    await mount();
    expect(screen.getByText("Point and Chat")).toBeTruthy();
    expect(screen.getByText("Point at anything on the screen and ask Milo about it")).toBeTruthy();
    const pointKey = screen.getByRole("button", { name: "Change the Point and Chat shortcut" });
    expect(pointKey.textContent).toBe("⌥⇧Space");
    await act(async () => {
      fireEvent.click(pointKey);
    });
    expect(point.record).toHaveBeenLastCalledWith(true);
    expect(quick.record).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Turn off the shortcut" }));
    });
    expect(quick.turnOff).toHaveBeenCalledOnce();
    expect(point.turnOff).not.toHaveBeenCalled();
  });

  it("shows the share shortcut while it is on, and turns it off with its own ✕", async () => {
    const stop = rs.fn(async () => {});
    window.rome = {
      apps: {
        shareShortcut: async () => ({ shortcut: "⌥D", app: "Clear Translate" }),
        stopShareShortcut: stop,
      },
    };
    await mount();
    expect(screen.getByText("Share selected text")).toBeTruthy();
    expect(
      screen.getByText("Opens Clear Translate with the text selected in any app"),
    ).toBeTruthy();
    expect(screen.getByText("⌥D")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Turn off the share shortcut" }));
    });
    expect(stop).toHaveBeenCalledOnce();
    expect(screen.queryByText("Share selected text")).toBeNull();
  });

  it("leaves the share shortcut out while it is off", async () => {
    const app = bridge();
    Object.assign(window.rome as object, {
      apps: { shareShortcut: async () => null, stopShareShortcut: rs.fn() },
    });
    await mount();
    expect(app.get).toHaveBeenCalled();
    expect(screen.queryByText("Share selected text")).toBeNull();
    expect(keyButton()).toBeTruthy();
  });
});

// @rstest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import i18n from "@/i18n";
import { ShortcutsGroup } from "./shortcuts-group";

rs.mock("@/hooks/use-concierge", () => ({ useConciergeName: () => "Milo" }));

const ALT_SPACE = { accelerator: "Alt+Space", label: "⌥Space", registered: true };

function bridge(initial: unknown = ALT_SPACE) {
  const value = {
    get: rs.fn(async () => initial),
    set: rs.fn(),
    record: rs.fn(async () => {}),
  };
  window.rome = { quickStartShortcut: value };
  return value;
}

async function mount() {
  render(<ShortcutsGroup />);
  await act(async () => {});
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

  it("shows the key the Mac app holds", async () => {
    bridge();
    await mount();
    expect(screen.getByText("Shortcuts")).toBeTruthy();
    expect(screen.getByText("Opens a box for a message to Milo from any app")).toBeTruthy();
    expect(keyButton().textContent).toBe("⌥Space");
  });

  it("records a new key, letting the old one through meanwhile", async () => {
    const app = bridge();
    const next = { accelerator: "Command+Shift+K", label: "⇧⌘K", registered: true };
    app.set.mockResolvedValue({ shortcut: next, refused: null });
    await mount();
    fireEvent.click(keyButton());
    const recorder = screen.getByRole("button", { name: "Type a shortcut…" });
    expect(app.record).toHaveBeenLastCalledWith(true);
    fireEvent.keyDown(recorder, { key: "Meta", metaKey: true });
    expect(app.set).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.keyDown(recorder, { key: "k", code: "KeyK", metaKey: true, shiftKey: true });
    });
    expect(app.set).toHaveBeenCalledExactlyOnceWith({
      code: "KeyK",
      meta: true,
      ctrl: false,
      alt: false,
      shift: true,
    });
    expect(keyButton().textContent).toBe("⇧⌘K");
  });

  it("keeps the old key on Esc", async () => {
    const app = bridge();
    await mount();
    fireEvent.click(keyButton());
    fireEvent.keyDown(screen.getByRole("button", { name: "Type a shortcut…" }), {
      key: "Escape",
    });
    expect(app.record).toHaveBeenLastCalledWith(false);
    expect(app.set).not.toHaveBeenCalled();
    expect(keyButton().textContent).toBe("⌥Space");
  });

  it("says why the Mac app refused a key, and keeps the old one", async () => {
    const app = bridge();
    app.set.mockResolvedValue({ shortcut: ALT_SPACE, refused: { reason: "taken", label: "⌃⌥2" } });
    await mount();
    fireEvent.click(keyButton());
    await act(async () => {
      fireEvent.keyDown(screen.getByRole("button", { name: "Type a shortcut…" }), {
        key: "2",
        code: "Digit2",
        ctrlKey: true,
        altKey: true,
      });
    });
    expect(screen.getByRole("alert").textContent).toBe(
      "⌃⌥2 is used by another app. Choose another shortcut.",
    );
    expect(keyButton().textContent).toBe("⌥Space");
  });

  it("says ⌥D belongs to the share shortcut", async () => {
    const app = bridge();
    app.set.mockResolvedValue({
      shortcut: ALT_SPACE,
      refused: { reason: "reserved", label: "⌥D" },
    });
    await mount();
    fireEvent.click(keyButton());
    await act(async () => {
      fireEvent.keyDown(screen.getByRole("button", { name: "Type a shortcut…" }), {
        key: "d",
        code: "KeyD",
        altKey: true,
      });
    });
    expect(screen.getByRole("alert").textContent).toBe(
      "⌥D is Rome's share shortcut. Choose another shortcut.",
    );
  });

  it("says when another app already holds the key", async () => {
    bridge({ ...ALT_SPACE, registered: false });
    await mount();
    expect(screen.getByRole("alert").textContent).toBe(
      "⌥Space is used by another app. Choose another shortcut.",
    );
  });

  it("turns the key off", async () => {
    const app = bridge();
    app.set.mockResolvedValue({
      shortcut: { accelerator: null, label: null, registered: false },
      refused: null,
    });
    await mount();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    });
    expect(app.set).toHaveBeenCalledExactlyOnceWith(null);
    expect(keyButton().textContent).toBe("Off");
    expect(screen.queryByRole("button", { name: "Turn off" })).toBeNull();
  });
});

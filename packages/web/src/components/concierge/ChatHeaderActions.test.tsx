// @rstest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import i18n from "@/i18n";
import { ChatHeaderActions, type HeaderMenu } from "./ChatHeaderActions";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});
afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
});

function renderActions({
  tasks = true,
  needsYou = false,
  caption,
}: {
  tasks?: boolean;
  needsYou?: boolean;
  caption?: string;
} = {}) {
  const ran: string[] = [];
  const item = (key: string, label: string, destructive = false) => ({
    key,
    icon: null,
    label,
    destructive,
    run: () => ran.push(key),
  });
  const menu: HeaderMenu = {
    sections: [
      [item("outputs", "Outputs"), item("routines", "Routines")],
      [item("rename", "Rename"), item("share", "Share chat"), item("delete", "Delete", true)],
    ],
    caption,
  };
  const { container } = render(
    <ChatHeaderActions
      tasks={tasks ? { needsYou, open: () => ran.push("tasks") } : undefined}
      menu={menu}
    />,
  );
  const more = screen.getByRole("button", { name: "More actions" });
  return { ran, more, container };
}
const items = () => screen.queryAllByRole("menuitem").map((item) => item.textContent);

describe("ChatHeaderActions", () => {
  it("starts a voice call from the capsule, alone in a draft that has no menu yet", () => {
    let calls = 0;
    const { container } = render(<ChatHeaderActions call={{ start: () => (calls += 1) }} />);
    expect(container.querySelectorAll("button")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Voice conversation" }));
    expect(calls).toBe(1);
  });

  it("hangs up in the phone's place while the call is folded", () => {
    let ended = 0;
    render(<ChatHeaderActions call={{ end: () => (ended += 1) }} />);
    expect(screen.queryByRole("button", { name: "Voice conversation" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "End voice conversation" }));
    expect(ended).toBe(1);
  });

  it("does not call again on the second click of a double click on hang up", () => {
    const now = rs.spyOn(Date, "now").mockReturnValue(1_000);
    let calls = 0;
    const idle = <ChatHeaderActions call={{ start: () => (calls += 1) }} />;
    const view = render(<ChatHeaderActions call={{ end: () => view.rerender(idle) }} />);
    fireEvent.click(screen.getByRole("button", { name: "End voice conversation" }));
    const phone = screen.getByRole("button", { name: "Voice conversation" });
    now.mockReturnValue(1_200);
    fireEvent.click(phone);
    expect(calls).toBe(0);
    // A click made on purpose, a moment later, calls.
    now.mockReturnValue(2_000);
    fireEvent.click(phone);
    expect(calls).toBe(1);
  });

  it("holds Tasks and ⋯ in one capsule, and Tasks opens the task list", () => {
    const { ran, container } = renderActions();
    const capsule = container.querySelector<HTMLElement>("[data-chat-header-actions]")!;
    expect(capsule.className).toContain("rounded-full");
    const buttons = [...capsule.querySelectorAll("button")].map((b) =>
      b.getAttribute("aria-label"),
    );
    expect(buttons).toEqual(["Tasks", "More actions"]);
    fireEvent.click(screen.getByRole("button", { name: "Tasks" }));
    expect(ran).toEqual(["tasks"]);
    expect(items()).toEqual([]);
  });

  it("leaves the buttons bare in the side pane's tab row", () => {
    const { container } = render(<ChatHeaderActions plain menu={{ sections: [] }} />);
    const actions = container.querySelector<HTMLElement>("[data-chat-header-actions]")!;
    expect(actions.className).not.toContain("rounded-full");
    expect(screen.getByRole("button", { name: "More actions" }).className).not.toContain(
      "rounded-full",
    );
  });

  it("keeps the needs-you dot on the Tasks button, and says it in the button's name", () => {
    const { container } = renderActions({ needsYou: true });
    const button = screen.getByRole("button", { name: "Tasks, A task needs you" });
    expect(button.querySelector("[data-chat-header-tasks-dot]")).not.toBeNull();
    expect(container.querySelectorAll("[data-chat-header-tasks-dot]")).toHaveLength(1);
    cleanup();
    renderActions({ needsYou: false });
    expect(screen.getByRole("button", { name: "Tasks" })).toBeTruthy();
    expect(document.querySelector("[data-chat-header-tasks-dot]")).toBeNull();
  });

  it("has ⋯ alone in a chat with no task list", () => {
    const { container } = renderActions({ tasks: false });
    expect(screen.queryByRole("button", { name: "Tasks" })).toBeNull();
    expect(container.querySelectorAll("[data-chat-header-actions] button")).toHaveLength(1);
  });

  it("shows the menu on hover, in sections, and runs the item chosen", () => {
    const { ran, more } = renderActions();
    fireEvent.pointerEnter(more, { pointerType: "mouse" });
    const sections = document.querySelectorAll("[data-chat-header-menu-section]");
    expect([...sections].map((section) => section.textContent)).toEqual([
      "OutputsRoutines",
      "RenameShare chatDelete",
    ]);
    expect(screen.getByRole("menuitem", { name: "Delete" }).className).toContain(
      "text-destructive",
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "Share chat" }));
    expect(ran).toEqual(["share"]);
    expect(items()).toEqual([]);
  });

  it("stays open while the pointer crosses from the button to the menu", async () => {
    const { more } = renderActions();
    fireEvent.pointerEnter(more, { pointerType: "mouse" });
    fireEvent.pointerLeave(more, { pointerType: "mouse" });
    fireEvent.pointerEnter(screen.getByRole("menu"), { pointerType: "mouse" });
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(items()).toHaveLength(5);
    fireEvent.pointerLeave(screen.getByRole("menu"), { pointerType: "mouse" });
    await waitFor(() => expect(items()).toEqual([]));
  });

  it("leaves focus in the composer when a hovered menu closes as the pointer leaves", async () => {
    render(
      <>
        <textarea aria-label="Message" />
        <ChatHeaderActions
          menu={{ sections: [[{ key: "outputs", icon: null, label: "Outputs", run: () => {} }]] }}
        />
      </>,
    );
    const composer = screen.getByRole("textbox", { name: "Message" });
    composer.focus();
    const more = screen.getByRole("button", { name: "More actions" });
    fireEvent.pointerEnter(more, { pointerType: "mouse" });
    expect(items()).toEqual(["Outputs"]);
    fireEvent.pointerLeave(more, { pointerType: "mouse" });
    await waitFor(() => expect(items()).toEqual([]));
    expect(document.activeElement).toBe(composer);
  });

  it("opens on a tap too, and closes on Escape with focus back on ⋯", async () => {
    const { more } = renderActions();
    fireEvent.click(more);
    expect(items()).toHaveLength(5);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(items()).toEqual([]));
    // From the keyboard: Arrow Down moves into the menu, Escape comes back.
    more.focus();
    fireEvent.keyDown(more, { key: "ArrowDown" });
    await waitFor(() => expect(document.activeElement?.textContent).toBe("Outputs"));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(items()).toEqual([]));
    expect(document.activeElement).toBe(more);
  });

  it("names the chat's model at its foot, as text only", () => {
    const { more } = renderActions({ caption: "Opus 5.5" });
    fireEvent.click(more);
    const caption = document.querySelector("[data-chat-header-menu-caption]");
    expect(caption?.textContent).toBe("Opus 5.5");
    expect(caption?.querySelector("button, a")).toBeNull();
  });

  it("moves focus into the menu on Arrow Down, and between its items", async () => {
    const { more } = renderActions();
    more.focus();
    fireEvent.keyDown(more, { key: "ArrowDown" });
    await waitFor(() => expect(document.activeElement?.textContent).toBe("Outputs"));
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement?.textContent).toBe("Routines");
    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    expect(document.activeElement?.textContent).toBe("Delete");
  });
});

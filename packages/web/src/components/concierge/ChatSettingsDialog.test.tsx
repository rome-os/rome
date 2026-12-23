// @rstest-environment jsdom
import { cleanup, render as renderPlain, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, rs } from "@rstest/core";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router-dom";
import type { ConciergeChatSettings } from "@rome/api-types/concierge";
import i18n from "@/i18n";
import {
  ChatApiError,
  createProject,
  getChatSettings,
  getSession,
  updateChatSettings,
  updateSessionModel,
} from "@/lib/chat-api";
import * as chatApiModule from "@/lib/chat-api" with { rstest: "importActual" };
import { ChatSettingsDialog } from "./ChatSettingsDialog";

rs.mock("@/lib/chat-api", () => ({
  ...chatApiModule,
  getChatSettings: rs.fn(),
  updateChatSettings: rs.fn(),
  createProject: rs.fn(),
  getSession: rs.fn(),
  updateSessionModel: rs.fn(),
}));

rs.mock("@/hooks/use-default-provider", () => ({
  useSignedInProviders: () => null,
  useAutoModelName: () => null,
}));

rs.mock("@/hooks/use-chat-locations", () => ({
  useChatLocations: () => ({
    query: { data: undefined, isPending: false, error: null },
    addProject: () => {},
  }),
}));

// The dialog links to the Memory page.
const render = (ui: ReactElement) => renderPlain(ui, { wrapper: MemoryRouter });

const MEMORY = "# Rome development project\n\n- Merge my PRs once CI passes (2026-12-03)";
const settings = (over: Partial<ConciergeChatSettings> = {}): ConciergeChatSettings => ({
  name: "Rome development project",
  workingFolders: [{ kind: "project", path: "rome" }],
  memory: { path: "memory/chats/topic-1.md", content: MEMORY },
  canEdit: true,
  ...over,
});

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

beforeEach(() => {
  rs.mocked(getChatSettings).mockResolvedValue(settings());
  rs.mocked(updateChatSettings).mockImplementation(async () => settings());
  rs.mocked(getSession).mockResolvedValue({ largeModelSelection: null } as never);
  rs.mocked(updateSessionModel).mockResolvedValue({} as never);
});

afterEach(() => {
  cleanup();
  rs.mocked(getChatSettings).mockReset();
  rs.mocked(updateChatSettings).mockReset();
});

const shownMemory = () => document.querySelector("[data-chat-memory]");

describe("ChatSettingsDialog", () => {
  it("shows the main chat's name greyed out, with its working folders and memory", async () => {
    render(<ChatSettingsDialog open chatId="concierge" main onClose={() => {}} />);
    expect(await screen.findByRole("heading", { name: "Settings" })).toBeTruthy();
    const name = screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement;
    await waitFor(() => expect(name.value).toBe("Main chat"));
    expect(name.disabled).toBe(true);
    expect(screen.getByRole("heading", { name: "Working folders" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add folder" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Memory" })).toBeTruthy();
    await waitFor(() => expect(shownMemory()?.textContent).toBe(MEMORY));
  });

  it("shows the chat's memory file to read, with a link to it on the Memory page", async () => {
    const onClose = rs.fn();
    render(<ChatSettingsDialog open chatId="topic-1" onClose={onClose} />);
    const link = await screen.findByRole("link", { name: "Open in Memory" });
    expect(link.getAttribute("href")).toBe("/memory/chats/topic-1.md");
    // The name is the only text to type in.
    expect(screen.getAllByRole("textbox")).toHaveLength(1);
    await userEvent.click(link);
    expect(onClose).toHaveBeenCalled();
  });

  it("says when the chat has no memory file, and links nowhere", async () => {
    rs.mocked(getChatSettings).mockResolvedValue(
      settings({ memory: { path: "memory/chats/topic-1.md", content: "" } }),
    );
    render(<ChatSettingsDialog open chatId="topic-1" onClose={() => {}} />);
    expect(await screen.findByText(/^Nothing saved for this chat yet/)).toBeTruthy();
    expect(screen.queryByRole("link")).toBeNull();
    expect(shownMemory()).toBeNull();
  });

  it("does not call the memory empty when the settings fail to load", async () => {
    rs.mocked(getChatSettings).mockRejectedValue(new Error("offline"));
    render(<ChatSettingsDialog open chatId="topic-1" onClose={() => {}} />);
    expect(await screen.findByText("Couldn't load the settings.")).toBeTruthy();
    expect(screen.queryByText(/^Nothing saved for this chat yet/)).toBeNull();
  });

  it("saves only what changed, and never the memory", async () => {
    const user = userEvent.setup();
    const onClose = rs.fn();
    render(<ChatSettingsDialog open chatId="topic-1" onClose={onClose} />);
    await user.click(await screen.findByRole("button", { name: /^Remove / }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(updateChatSettings).toHaveBeenCalledWith("topic-1", {
        workingFolders: [],
        expectedWorkingFolders: [{ kind: "project", path: "rome" }],
      }),
    );
    expect(onClose).toHaveBeenCalled();
  });

  it("shows folders someone changed meanwhile and keeps the dialog open", async () => {
    const user = userEvent.setup();
    const onClose = rs.fn();
    rs.mocked(updateChatSettings).mockRejectedValue(
      new ChatApiError("changed", 409, { code: "conflict" }),
    );
    render(<ChatSettingsDialog open chatId="topic-1" onClose={onClose} />);
    const remove = await screen.findByRole("button", { name: /^Remove / });
    rs.mocked(getChatSettings).mockResolvedValue(
      settings({ workingFolders: [{ kind: "project", path: "garden" }] }),
    );
    await user.click(remove);
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(
      await screen.findByText(
        "These settings changed while this was open. Check them and save again.",
      ),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove garden" })).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("adds a project made after the dialog was reopened to the list as read then", async () => {
    const user = userEvent.setup();
    let made = (_project: Awaited<ReturnType<typeof createProject>>) => {};
    rs.mocked(createProject).mockReturnValue(new Promise((resolve) => (made = resolve)));
    const dialog = (open: boolean) => (
      <ChatSettingsDialog open={open} chatId="topic-1" onClose={() => {}} />
    );
    const view = render(dialog(true));
    await user.click(await screen.findByRole("button", { name: "Remove rome" }));
    await user.click(screen.getByRole("button", { name: "Add folder" }));
    await user.click(await screen.findByText("Create project"));
    await user.type(await screen.findByPlaceholderText(/name/i), "garden{Enter}");
    await waitFor(() => expect(createProject).toHaveBeenCalledWith("garden"));
    view.rerender(dialog(false));
    view.rerender(dialog(true));
    await screen.findByRole("button", { name: "Remove rome" });
    made({ name: "garden", path: "/projects/garden" } as never);
    expect(await screen.findByRole("button", { name: "Remove garden" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove rome" })).toBeTruthy();
  });

  it("shows another owner's chat read-only to someone who may not edit it, and names its owner", async () => {
    rs.mocked(getChatSettings).mockResolvedValue(settings({ canEdit: false, owner: "Ada" }));
    render(<ChatSettingsDialog open chatId="topic-1" onClose={() => {}} />);
    expect(await screen.findByText("Owner: Ada")).toBeTruthy();
    expect(screen.getByText("These settings can't be changed from here.")).toBeTruthy();
    await waitFor(() => expect(shownMemory()?.textContent).toBe(MEMORY));
    expect(screen.queryByRole("button", { name: /^Remove / })).toBeNull();
    expect(screen.queryByRole("button", { name: "Add folder" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    expect((screen.getByLabelText("Name") as HTMLInputElement).disabled).toBe(true);
    await waitFor(() =>
      expect(
        (document.querySelector("[data-chat-settings-model] button") as HTMLButtonElement)
          ?.disabled,
      ).toBe(true),
    );
  });

  it("names nobody on the caller's own chat", async () => {
    render(<ChatSettingsDialog open chatId="topic-1" onClose={() => {}} />);
    await waitFor(() => expect(shownMemory()).not.toBeNull());
    expect(document.querySelector("[data-chat-settings-owner]")).toBeNull();
  });

  it("shows the chat's model, and lets the team pick a chat on a connection's", async () => {
    render(<ChatSettingsDialog open chatId="topic-1" onClose={() => {}} />);
    expect(await screen.findByText("Model")).toBeTruthy();
    const picker = () =>
      document.querySelector("[data-chat-settings-model] button") as HTMLButtonElement;
    await waitFor(() => expect(picker()?.disabled).toBe(false));
    cleanup();
    // Another owner's chat on a connection is the team's to edit, its
    // model included, and still names its owner.
    rs.mocked(getChatSettings).mockResolvedValue(settings({ fixedName: true, owner: "Eric" }));
    render(
      <ChatSettingsDialog
        open
        chatId="channel:discord_app:301"
        connectionPlatform="discord"
        onClose={() => {}}
      />,
    );
    expect(await screen.findByText("Owner: Eric")).toBeTruthy();
    await waitFor(() => expect(picker()?.disabled).toBe(false));
    expect(screen.queryByText("These settings can't be changed from here.")).toBeNull();
    expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
  });

  it("shows Auto while the chat follows the default, though Rome stored the model it runs", async () => {
    rs.mocked(getSession).mockResolvedValue({
      followsDefault: true,
      largeModelSelection: "claude-sonnet",
    } as never);
    render(<ChatSettingsDialog open chatId="topic-1" onClose={() => {}} />);
    const picker = () =>
      document.querySelector("[data-chat-settings-model] button") as HTMLButtonElement | null;
    await waitFor(() => expect(picker()?.textContent).toBe("Auto"));
  });

  it("keeps a chat on a connection's name", async () => {
    rs.mocked(getChatSettings).mockResolvedValue(settings({ name: "plans", fixedName: true }));
    render(
      <ChatSettingsDialog
        open
        chatId="channel:discord_app:301"
        connectionPlatform="discord"
        onClose={() => {}}
      />,
    );
    const name = screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement;
    await waitFor(() => expect(name.value).toBe("plans"));
    expect(name.disabled).toBe(true);
    // A save sends no name.
    await userEvent.click(await screen.findByRole("button", { name: /^Remove / }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(updateChatSettings).toHaveBeenCalled());
    expect(rs.mocked(updateChatSettings).mock.calls[0]?.[1]).not.toHaveProperty("name");
  });
});

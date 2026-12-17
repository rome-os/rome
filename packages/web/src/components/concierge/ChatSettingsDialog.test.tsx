// @rstest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, rs } from "@rstest/core";
import type { ConciergeChatSettings } from "@rome/api-types/concierge";
import i18n from "@/i18n";
import {
  ChatApiError,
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
  getSession: rs.fn(),
  updateSessionModel: rs.fn(),
}));

rs.mock("@/hooks/use-default-provider", () => ({
  useSignedInProviders: () => null,
}));

rs.mock("@/hooks/use-chat-locations", () => ({
  useChatLocations: () => ({
    query: { data: undefined, isPending: false, error: null },
    addProject: () => {},
  }),
}));

const thisYear = new Date().getFullYear();
const settings = (over: Partial<ConciergeChatSettings> = {}): ConciergeChatSettings => ({
  name: "Rome development project",
  workingFolders: [{ kind: "project", path: "rome" }],
  notes: "Check with me before changing code.",
  decisions: [
    {
      id: "d-old",
      text: "Use metric units",
      source: "以后都用公制",
      at: `${thisYear - 1}-11-28T12:00:00.000Z`,
    },
    {
      id: "d-new",
      text: "Merge my PRs once CI passes",
      source: "CI 绿了就可以合",
      scope: "authorization",
      at: `${thisYear}-12-03T12:00:00.000Z`,
    },
  ],
  canEdit: true,
  canChangeInstructions: true,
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

const notesField = () => screen.findByRole("textbox", { name: "Your instructions" });
const decisionRows = () =>
  Array.from(document.querySelectorAll("[data-decisions] li")).map((row) => row.textContent ?? "");

describe("ChatSettingsDialog", () => {
  it("shows the main chat's name greyed out, with its working folders and instructions", async () => {
    render(<ChatSettingsDialog open chatId="concierge" main onClose={() => {}} />);
    // The owner gets no line under Instructions.
    await screen.findByRole("heading", { name: "Instructions" });
    expect(screen.queryByText("Only the chat's owner changes these.")).toBeNull();
    expect(await screen.findByRole("heading", { name: "Settings" })).toBeTruthy();
    const name = screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement;
    await waitFor(() => expect(name.value).toBe("Main chat"));
    expect(name.disabled).toBe(true);
    expect(screen.getByRole("heading", { name: "Working folders" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add folder" })).toBeTruthy();
    expect(((await notesField()) as HTMLTextAreaElement).value).toBe(
      "Check with me before changing code.",
    );
  });

  it("lists the decisions newest first, each with the words it rests on and when", async () => {
    render(<ChatSettingsDialog open chatId="topic-1" onClose={() => {}} />);
    expect(await screen.findByRole("heading", { name: "Topic settings" })).toBeTruthy();
    await screen.findByText("Merge my PRs once CI passes");
    expect(decisionRows()).toEqual([
      "Merge my PRs once CI passes“CI 绿了就可以合” · Dec 3",
      `Use metric units“以后都用公制” · Nov 28, ${thisYear - 1}`,
    ]);
  });

  it("says where decisions show up when there are none", async () => {
    rs.mocked(getChatSettings).mockResolvedValue(settings({ decisions: [] }));
    render(<ChatSettingsDialog open chatId="topic-1" onClose={() => {}} />);
    expect(
      await screen.findByText("Decisions you hand over in this chat show up here."),
    ).toBeTruthy();
  });

  it("takes a decision out at once and removes it only on Save", async () => {
    const user = userEvent.setup();
    const onClose = rs.fn();
    const { rerender } = render(<ChatSettingsDialog open chatId="topic-1" onClose={onClose} />);
    await user.click(await screen.findByRole("button", { name: "Remove “Use metric units”" }));
    expect(decisionRows()).toHaveLength(1);
    expect(updateChatSettings).not.toHaveBeenCalled();
    // Cancel drops it: the dialog opens again with both.
    rerender(<ChatSettingsDialog open={false} chatId="topic-1" onClose={onClose} />);
    rerender(<ChatSettingsDialog open chatId="topic-1" onClose={onClose} />);
    await waitFor(() => expect(decisionRows()).toHaveLength(2));
    await user.click(screen.getByRole("button", { name: "Remove “Use metric units”" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(updateChatSettings).toHaveBeenCalledWith("topic-1", { removeDecisions: ["d-old"] }),
    );
    expect(onClose).toHaveBeenCalled();
  });

  it("saves changed notes with the notes it read", async () => {
    const user = userEvent.setup();
    render(<ChatSettingsDialog open chatId="concierge" main onClose={() => {}} />);
    const notes = await notesField();
    await waitFor(() => expect((notes as HTMLTextAreaElement).value).not.toBe(""));
    await user.clear(notes);
    await user.type(notes, "Keep replies short.");
    await user.click(screen.getByRole("button", { name: "Save" }));
    // The main chat sends no name.
    await waitFor(() =>
      expect(updateChatSettings).toHaveBeenCalledWith("concierge", {
        notes: "Keep replies short.",
        expectedNotes: "Check with me before changing code.",
      }),
    );
  });

  it("shows notes someone changed meanwhile and keeps the dialog open", async () => {
    const user = userEvent.setup();
    const onClose = rs.fn();
    rs.mocked(updateChatSettings).mockRejectedValue(
      new ChatApiError("changed", 409, { code: "conflict" }),
    );
    render(<ChatSettingsDialog open chatId="topic-1" onClose={onClose} />);
    const notes = await notesField();
    await waitFor(() => expect((notes as HTMLTextAreaElement).value).not.toBe(""));
    rs.mocked(getChatSettings).mockResolvedValue(settings({ notes: "Tell me less." }));
    await user.type(notes, " Mine.");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(
      await screen.findByText(
        "These settings changed while this was open. Check them and save again.",
      ),
    ).toBeTruthy();
    expect((notes as HTMLTextAreaElement).value).toBe("Tell me less.");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("shows another owner's chat read-only to someone who may not edit it, and names its owner", async () => {
    rs.mocked(getChatSettings).mockResolvedValue(settings({ canEdit: false, owner: "Ada" }));
    render(<ChatSettingsDialog open chatId="topic-1" onClose={() => {}} />);
    expect(await screen.findByText("Owner: Ada")).toBeTruthy();
    expect(screen.getByText("Only the chat's owner changes these settings.")).toBeTruthy();
    expect(((await notesField()) as HTMLTextAreaElement).readOnly).toBe(true);
    await screen.findByText("Use metric units");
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
    await notesField();
    await screen.findByText("Use metric units");
    expect(document.querySelector("[data-chat-settings-owner]")).toBeNull();
  });

  it("counts long notes and refuses notes over the limit", async () => {
    render(<ChatSettingsDialog open chatId="topic-1" onClose={() => {}} />);
    const notes = await notesField();
    await waitFor(() => expect((notes as HTMLTextAreaElement).value).not.toBe(""));
    fireEvent.change(notes, { target: { value: "a".repeat(1850) } });
    expect(screen.getByText("1,850 / 2,000")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    fireEvent.change(notes, { target: { value: "a".repeat(2001) } });
    expect(screen.getByText("Keep it under 2,000 characters.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("says a full list keeps no more", async () => {
    const decisions = Array.from({ length: 20 }, (_, i) => ({
      id: `d-${i}`,
      text: `Rule ${i}`,
      source: "said so",
      at: `${thisYear}-01-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`,
    }));
    rs.mocked(getChatSettings).mockResolvedValue(settings({ decisions }));
    render(<ChatSettingsDialog open chatId="topic-1" onClose={() => {}} />);
    expect(await screen.findByText("This chat keeps 20. Remove one to make room.")).toBeTruthy();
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
    expect(screen.queryByText("Only the chat's owner changes these settings.")).toBeNull();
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

  it("keeps a chat on a connection's name, and says its settings are everyone's in it", async () => {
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
    expect(
      screen.getByText(
        "Everyone in this Discord chat shares these settings. Its name stays as Discord has it.",
      ),
    ).toBeTruthy();
    // A save sends no name.
    fireEvent.change(await notesField(), { target: { value: "Tell me less." } });
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(updateChatSettings).toHaveBeenCalled());
    expect(rs.mocked(updateChatSettings).mock.calls[0]?.[1]).not.toHaveProperty("name");
  });
});

// @rstest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import type { InitialEntry } from "react-router-dom";
import { MODE_KEY, seedChatListMode } from "@/test/chat-list-mode";
import i18n from "@/i18n";
import * as conciergeModule from "@/hooks/use-concierge" with { rstest: "importActual" };
import { emitSessionsChanged } from "@/lib/session-events";
import { RecentChats } from "./RecentChats";

const concierge = rs.hoisted(() => ({
  chatId: "concierge" as string | null,
  // The Concierge's availability is still being asked.
  loading: false,
  chats: [] as Array<{
    id: string;
    name: string;
    main: boolean;
    unread: number;
    connection?: { platform: string; reachable: boolean };
  }>,
  // Reads the Concierge's chats from the server, so a refetch shows.
  fromServer: false,
}));
rs.mock("@/hooks/use-concierge", () => ({
  ...conciergeModule,
  useConciergeChatId: () => concierge.chatId,
  useConciergeChat: () => ({
    chatId: concierge.chatId,
    loading: concierge.loading,
    failed: false,
    retry: () => {},
  }),
  useConciergeChats: () =>
    concierge.fromServer ? conciergeModule.useConciergeChats() : concierge.chats,
  // The topic chats as the server lists them: in `concierge.chats` order.
  useTopicChats: (status: "active" | "archived" | "all") =>
    concierge.fromServer
      ? conciergeModule.useTopicChats(status)
      : concierge.chats.filter((chat) => !chat.main),
}));

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

beforeEach(() => {
  // Keep the dated fixtures inside the week shown by the topic list.
  rs.spyOn(Date, "now").mockReturnValue(Date.parse("2026-07-07T12:00:00Z"));
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  seedChatListMode();
  rs.restoreAllMocks();
  rs.unstubAllGlobals();
  concierge.chatId = "concierge";
  concierge.loading = false;
  concierge.chats = [];
  concierge.fromServer = false;
});

interface Row {
  id: string;
  name: string;
  activityAt?: string;
  running?: boolean;
  awaitingGuardian?: boolean;
  lastTurnFailed?: boolean;
  unread?: boolean;
  agentName?: string;
  triggerKind?: string;
  parentSessionId?: string;
}

const CONCIERGE_AGENT = "core:concierge";

function chat(id: string, name: string, extra: Partial<Row> = {}): Row {
  return { id, name, ...extra };
}
const mainChat = () => chat("concierge", "Concierge", { agentName: CONCIERGE_AGENT });
const topic = (id: string, name: string) => chat(id, name, { agentName: CONCIERGE_AGENT });
const task = (id: string, name: string, extra: Partial<Row> = {}) =>
  chat(id, name, { triggerKind: "concierge", ...extra });

/** What `/api/settings` answers: Chat and Agent unless a test says otherwise. */
let served: Record<string, unknown> = {};
/** The bodies of each `PUT /api/settings`, which the server stores unless `settingsSaveFails`. */
let settingsPuts: Array<Record<string, unknown>> = [];
let settingsSaveFails = false;

function serve(rows: Row[], settings: Record<string, unknown> = {}) {
  served = { chatListLayout: "chat_and_agent", ...settings };
  settingsPuts = [];
  settingsSaveFails = false;
  rs.spyOn(globalThis, "fetch").mockImplementation((async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    const url = String(input);
    if (init?.method === "DELETE") return Response.json({ ok: true });
    if (url === "/api/settings" && init?.method === "PUT") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      settingsPuts.push(body);
      if (settingsSaveFails) return Response.json({ error: "Disk full" }, { status: 500 });
      served = { ...served, ...body };
      return Response.json({ ok: true });
    }
    if (url === "/api/settings") return Response.json(served);
    if (url.startsWith("/api/chat/sessions")) {
      return Response.json(
        rows.map((row) => ({
          createdAt: "2026-07-01T00:00:00.000Z",
          activityAt: "2026-07-02T00:00:00.000Z",
          lastSeenActivityAt: null,
          unread: false,
          projectName: "default",
          projectPath: "default",
          ...row,
        })),
      );
    }
    if (url === "/api/concierge/session") return Response.json({ id: "concierge", unread: 0 });
    if (url === "/api/concierge/chats?includeChannelChats=1")
      return Response.json({ chats: concierge.chats });
    return new Response("not found", { status: 404 });
  }) as typeof fetch);
}

function Probe() {
  const location = useLocation();
  return (
    <>
      <output data-testid="path">{location.pathname}</output>
      <output data-testid="state">{JSON.stringify(location.state)}</output>
    </>
  );
}

/**
 * Renders the list at `entry`. The settings are already read, as the shell
 * reads them before the list shows, unless `settingsRead` is false.
 */
function open(entry: InitialEntry, { settingsRead = true } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (settingsRead) client.setQueryData(["settings"], served);
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        <RecentChats />
        <Probe />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

// Not "New chat in this project", which a project row offers.
const NEW_CHAT = /^New chat(?! in )/;
const radio = (name: string) => screen.getByRole("radio", { name: new RegExp(`^${name}`) });
const stored = () => localStorage.getItem(MODE_KEY);

describe("the Chat / Concierge switch", () => {
  it("has an icon-only radio for each mode, with an accessible name and a tooltip text", async () => {
    serve([chat("mine", "My chat")]);
    open("/chat/mine");
    await screen.findByRole("link", { name: "My chat" });
    const group = screen.getByRole("radiogroup", { name: "Chat list mode" });
    const [first, second] = within(group).getAllByRole("radio");
    expect([first.textContent, second.textContent]).toEqual(["Chat", "Agent"]);
    expect(first.getAttribute("aria-checked")).toBe("true");
    expect(first.querySelector("svg")).toBeTruthy();
    expect(second.querySelector("svg")).toBeTruthy();
  });

  it("sits on the header's left, with the list menu on the right and no title beside it", async () => {
    serve([chat("mine", "My chat")]);
    open("/chat/mine");
    await screen.findByRole("link", { name: "My chat" });
    const group = screen.getByRole("radiogroup", { name: "Chat list mode" });
    const menu = screen.getByRole("button", { name: "List settings" });
    expect(group.parentElement).not.toBe(menu.parentElement);
    expect(group.parentElement?.nextElementSibling).toBe(menu.parentElement);
    expect(document.querySelector(".text-section")).toBeNull();
  });

  it("shows the switcher at the stored mode while the Concierge is still being asked, and no title", async () => {
    seedChatListMode({ mode: "concierge" });
    concierge.chatId = null;
    concierge.loading = true;
    serve([chat("mine", "My chat")]);
    open("/chat/mine");
    expect((await screen.findByRole("radio", { name: "Agent" })).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(screen.queryByText("Chats")).toBeNull();
    // The project list does not flash under the Agent tab.
    expect(screen.queryByRole("link", { name: "My chat" })).toBeNull();
  });

  it("is absent without a Concierge, and the list keeps task chats under their project", async () => {
    concierge.chatId = null;
    serve([task("task-1", "Find flights"), chat("mine", "My chat")]);
    open("/chat/mine");
    await screen.findByRole("link", { name: "My chat" });
    expect(screen.queryByRole("radiogroup")).toBeNull();
    expect(screen.getByRole("link", { name: /Find flights/ })).toBeTruthy();
    expect(screen.getByRole("link", { name: NEW_CHAT }).getAttribute("href")).toBe("/chat");
    expect(screen.queryByRole("link", { name: "New topic" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Projects" })).toBeTruthy();
    expect(screen.getByText("Chats")).toBeTruthy();
  });

  describe("on a Rome with Agent only", () => {
    it("shows the Concierge's chats under the agent's name with no switch, whatever the device stored", async () => {
      seedChatListMode({ mode: "chat", lastChat: "mine" });
      serve([mainChat(), chat("mine", "My chat")], {
        chatListLayout: "agent_only",
        agentName: "Yo",
      });
      open("/message");
      await screen.findByRole("link", { name: "Main chat" });
      expect(screen.queryByRole("radiogroup")).toBeNull();
      expect(screen.queryByText("Chats")).toBeNull();
      expect(screen.getByText("Yo")).toBeTruthy();
      expect(screen.getByRole("link", { name: "New topic" })).toBeTruthy();
      expect(screen.queryByRole("link", { name: "My chat" })).toBeNull();
    });

    it("stays on the Concierge's chats while a common chat is open", async () => {
      serve([mainChat(), chat("mine", "My chat")], { chatListLayout: "agent_only" });
      open("/chat/mine");
      await screen.findByRole("link", { name: "Main chat" });
      expect(screen.queryByRole("heading", { name: "Projects" })).toBeNull();
    });

    it("titles the list Rome when the agent has no name", async () => {
      serve([mainChat()], { chatListLayout: "agent_only" });
      open("/message");
      await screen.findByRole("link", { name: "Main chat" });
      expect(await screen.findByText("Rome")).toBeTruthy();
    });

    it("shows the list's own chats without a Concierge", async () => {
      concierge.chatId = null;
      serve([chat("mine", "My chat")], { chatListLayout: "agent_only" });
      open("/chat/mine");
      await screen.findByRole("link", { name: "My chat" });
      expect(screen.queryByRole("radiogroup")).toBeNull();
      expect(screen.getByText("Chats")).toBeTruthy();
    });
  });

  it("shows neither switch nor title until the layout is known, then the switch", async () => {
    serve([mainChat(), chat("mine", "My chat")]);
    open("/message", { settingsRead: false });
    await screen.findByRole("link", { name: "Main chat" });
    expect(screen.queryByText("Chats")).toBeNull();
    expect(await screen.findByRole("radiogroup", { name: "Chat list mode" })).toBeTruthy();
  });

  describe("which mode shows", () => {
    // The switch opens a chat only where the sidebar is a column; a phone's list is a screen over the chat.
    const screenWidth = (wide: boolean) =>
      rs.stubGlobal("matchMedia", (query: string) => ({
        matches: wide && query === "(min-width: 48rem)",
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }));
    beforeEach(() => {
      screenWidth(true);
    });

    it("starts on Chat on a device that has not shown a mode", async () => {
      serve([mainChat(), chat("mine", "My chat")]);
      open("/chat/unlisted");
      await screen.findByRole("link", { name: "My chat" });
      expect(radio("Chat").getAttribute("aria-checked")).toBe("true");
    });

    it("starts on Chat for someone with only Concierge chats", async () => {
      serve([mainChat(), topic("topic-1", "Calendar"), task("task-1", "Find flights")]);
      concierge.chats = [
        { id: "concierge", name: "Concierge", main: true, unread: 0 },
        { id: "topic-1", name: "Calendar", main: false, unread: 0 },
      ];
      open("/chat/unlisted");
      expect(
        (await screen.findByRole("radio", { name: "Chat" })).getAttribute("aria-checked"),
      ).toBe("true");
      expect(screen.queryByRole("link", { name: "Main chat" })).toBeNull();
    });

    it("uses the stored mode over the chats it has", async () => {
      seedChatListMode({ mode: "concierge" });
      serve([mainChat(), chat("mine", "My chat")]);
      open("/chat/unlisted");
      await screen.findByRole("link", { name: "Main chat" });
      expect(screen.queryByRole("link", { name: "My chat" })).toBeNull();
    });

    it("follows a click on the other segment, and keeps it", async () => {
      seedChatListMode({ mode: "chat" });
      serve([mainChat(), chat("mine", "My chat")]);
      const user = userEvent.setup();
      open("/chat/mine");
      await screen.findByRole("link", { name: "My chat" });
      await user.click(radio("Agent"));
      await screen.findByRole("link", { name: "Main chat" });
      expect(screen.queryByRole("link", { name: "My chat" })).toBeNull();
      expect(stored()).toBe("concierge");
      // The switch opens a chat of the mode it picks: the main chat.
      expect(screen.getByTestId("path").textContent).toBe("/message");
    });

    it("opens the last ordinary chat on Chat, and a blank chat without one", async () => {
      seedChatListMode({ mode: "concierge", lastChat: "mine" });
      serve([mainChat(), chat("mine", "My chat")]);
      const user = userEvent.setup();
      open("/message");
      await screen.findByRole("link", { name: "Main chat" });
      await user.click(radio("Chat"));
      expect(screen.getByTestId("path").textContent).toBe("/chat/mine");
      await screen.findByRole("link", { name: "My chat" });
    });

    it("opens a blank chat on Chat when no ordinary chat was opened", async () => {
      seedChatListMode({ mode: "concierge" });
      serve([mainChat(), chat("mine", "My chat")]);
      const user = userEvent.setup();
      open("/message");
      await screen.findByRole("link", { name: "Main chat" });
      await user.click(radio("Chat"));
      expect(screen.getByTestId("path").textContent).toBe("/chat");
    });

    it("opens the last Concierge chat on Agent, else the main chat", async () => {
      seedChatListMode({ mode: "chat", lastConcierge: "topic-1" });
      concierge.chats = [
        { id: "concierge", name: "Concierge", main: true, unread: 0 },
        { id: "topic-1", name: "Calendar", main: false, unread: 0 },
      ];
      // The remembered chat is looked up in the loaded lists, so the
      // Concierge's list is read as the server answers it.
      concierge.fromServer = true;
      serve([mainChat(), chat("mine", "My chat")]);
      const user = userEvent.setup();
      open("/chat/mine");
      await screen.findByRole("link", { name: "My chat" });
      await user.click(radio("Agent"));
      expect(screen.getByTestId("path").textContent).toBe("/chat/topic-1");
    });

    it("opens the main chat on Agent when the remembered Concierge chat is gone", async () => {
      seedChatListMode({ mode: "chat", lastConcierge: "deleted-topic" });
      serve([mainChat(), chat("mine", "My chat")]);
      const user = userEvent.setup();
      open("/chat/mine");
      await screen.findByRole("link", { name: "My chat" });
      await user.click(radio("Agent"));
      expect(screen.getByTestId("path").textContent).toBe("/message");
    });

    it("opens a remembered archived topic chat on Agent, which only the full session list holds", async () => {
      seedChatListMode({ mode: "chat", lastConcierge: "old-topic" });
      serve([
        mainChat(),
        chat("mine", "My chat"),
        { ...topic("old-topic", "Old plans"), archivedAt: "2026-11-01T00:00:00Z" },
      ]);
      const user = userEvent.setup();
      open("/chat/mine");
      await screen.findByRole("link", { name: "My chat" });
      await user.click(radio("Agent"));
      expect(screen.getByTestId("path").textContent).toBe("/chat/old-topic");
    });

    it("only changes the list on a phone, where the list is a screen over the chat", async () => {
      screenWidth(false);
      seedChatListMode({ mode: "chat" });
      serve([mainChat(), chat("mine", "My chat")]);
      const user = userEvent.setup();
      open("/chat/mine");
      await screen.findByRole("link", { name: "My chat" });
      await user.click(radio("Agent"));
      await screen.findByRole("link", { name: "Main chat" });
      expect(screen.getByTestId("path").textContent).toBe("/chat/mine");
    });

    it("does nothing when the selected segment is clicked", async () => {
      seedChatListMode({ mode: "chat", lastConcierge: "topic-1" });
      serve([mainChat(), chat("mine", "My chat")]);
      const user = userEvent.setup();
      open("/chat/mine");
      await screen.findByRole("link", { name: "My chat" });
      await user.click(radio("Chat"));
      expect(screen.getByTestId("path").textContent).toBe("/chat/mine");
    });
  });

  describe("the guardian's own switch", () => {
    it("holds when the list mounts again on the same page, as the collapse toggle, the peek and the phone list do", async () => {
      seedChatListMode({ mode: "chat" });
      serve([mainChat(), chat("mine", "My chat")]);
      const user = userEvent.setup();
      const first = open("/chat/mine");
      await screen.findByRole("link", { name: "My chat" });
      await user.click(radio("Agent"));
      await screen.findByRole("link", { name: "Main chat" });
      first.unmount();

      open("/chat/mine");
      await screen.findByRole("link", { name: "Main chat" });
      expect(radio("Agent").getAttribute("aria-checked")).toBe("true");
      expect(screen.queryByRole("link", { name: "My chat" })).toBeNull();
    });

    it("does not follow the page itself: the shell owns that", async () => {
      seedChatListMode({ mode: "concierge" });
      serve([mainChat(), chat("mine", "My chat")]);
      open("/chat/mine");
      await screen.findByRole("link", { name: "Main chat" });
      expect(stored()).toBe("concierge");
    });

    it("stays on this tab's mode when another tab changes the stored one", async () => {
      seedChatListMode({ mode: "chat" });
      serve([mainChat(), chat("mine", "My chat")]);
      open("/chat/mine");
      await screen.findByRole("link", { name: "My chat" });

      localStorage.setItem(MODE_KEY, "concierge");
      act(() => {
        window.dispatchEvent(new StorageEvent("storage", { key: MODE_KEY, newValue: "concierge" }));
      });
      await act(async () => {});
      expect(radio("Chat").getAttribute("aria-checked")).toBe("true");
      expect(screen.getByRole("link", { name: "My chat" })).toBeTruthy();
    });

    it("starts a new tab from the last stored mode", async () => {
      serve([mainChat(), chat("mine", "My chat")]);
      const user = userEvent.setup();
      seedChatListMode({ mode: "chat" });
      const view = open("/chat/mine");
      await screen.findByRole("link", { name: "My chat" });
      await user.click(radio("Agent"));
      expect(stored()).toBe("concierge");
      view.unmount();

      // A page load reads the device's store again.
      seedChatListMode({ mode: localStorage.getItem(MODE_KEY) ?? undefined });
      open("/chat/unlisted");
      await screen.findByRole("link", { name: "Main chat" });
    });
  });
});

describe("deleting the open chat from the list", () => {
  const deleteOpenChat = async (id: string, name: string) => {
    const user = userEvent.setup();
    const link = await screen.findByRole("link", { name: new RegExp(`^${name}`) });
    const row = link.closest<HTMLElement>("[data-chat-row]") as HTMLElement;
    await user.click(within(row).getByRole("button", { name: "Chat actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    return id;
  };

  it("opens a new chat for an ordinary chat, so the list stays in Chat mode", async () => {
    seedChatListMode({ mode: "chat" });
    serve([mainChat(), chat("mine", "My chat")]);
    open("/chat/mine");
    await deleteOpenChat("mine", "My chat");
    await waitFor(() => expect(screen.getByTestId("path").textContent).toBe("/chat"));
    expect(radio("Chat").getAttribute("aria-checked")).toBe("true");
  });
});

describe("Chat mode", () => {
  it("leads with a New chat row that opens a blank ordinary chat, then lists only common and fork chats", async () => {
    seedChatListMode({ mode: "chat" });
    serve([
      mainChat(),
      topic("topic-1", "Calendar"),
      task("task-1", "Find flights"),
      chat("mine", "My chat"),
      chat("fork-1", "A fork", { parentSessionId: "mine" }),
    ]);
    const user = userEvent.setup();
    open("/chat/mine");
    await screen.findByRole("link", { name: "My chat" });
    expect(screen.getByRole("link", { name: "A fork" })).toBeTruthy();
    for (const hidden of [/Find flights/, "Calendar", "Main chat"]) {
      expect(screen.queryByRole("link", { name: hidden })).toBeNull();
    }
    expect(screen.queryByRole("region", { name: /^Tasks/ })).toBeNull();
    expect(document.querySelector("hr")).toBeNull();
    expect(screen.getByRole("heading", { name: "Projects" })).toBeTruthy();

    const row = screen.getByRole("link", { name: NEW_CHAT });
    expect(screen.getAllByRole("link")[0]).toBe(row);
    await user.click(row);
    expect(screen.getByTestId("path").textContent).toBe("/chat");
    expect(screen.getByTestId("state").textContent).toBe("null");
  });

  it("labels the list by the switcher alone, which keeps its accessible names", async () => {
    seedChatListMode({ mode: "chat" });
    serve([chat("mine", "My chat")]);
    open("/chat/mine");
    expect(await screen.findByRole("radio", { name: "Chat" })).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Agent" })).toBeTruthy();
    expect(screen.queryByText("Chats")).toBeNull();
  });

  it("shows the shortcut hint where there is a wide window and a fine pointer, and not on touch", async () => {
    seedChatListMode({ mode: "chat" });
    serve([chat("mine", "My chat")]);
    const stub = (...matching: string[]) =>
      rs.stubGlobal("matchMedia", (query: string) => ({
        matches: matching.includes(query),
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }));
    stub("(min-width: 48rem)");
    const view = open("/chat/mine");
    await screen.findByRole("link", { name: "My chat" });
    expect(screen.getByRole("link", { name: NEW_CHAT }).querySelector("kbd")?.textContent).toMatch(
      /^(Ctrl|⌘) ⇧ O$/,
    );
    view.unmount();

    stub("(min-width: 48rem)", "(hover: none) and (pointer: coarse)");
    open("/chat/mine");
    await screen.findByRole("link", { name: "My chat" });
    expect(screen.getByRole("link", { name: NEW_CHAT }).querySelector("kbd")).toBeNull();
  });
});

describe("Concierge mode", () => {
  const topics = [
    { id: "concierge", name: "Concierge", main: true, unread: 0 },
    { id: "topic-1", name: "Calendar", main: false, unread: 0 },
  ];

  it("leads with a New topic row that opens a blank topic chat, then the main chat and the topic chats", async () => {
    seedChatListMode({ mode: "concierge" });
    concierge.chats = topics;
    serve([mainChat(), topic("topic-1", "Calendar"), chat("mine", "My chat")]);
    const user = userEvent.setup();
    open("/chat/unlisted");
    await screen.findByRole("link", { name: "Main chat" });
    const row = screen.getByRole("link", { name: "New topic" });
    const links = screen.getAllByRole("link");
    expect(links.slice(0, 3)).toEqual([
      row,
      screen.getByRole("link", { name: "Main chat" }),
      screen.getByRole("link", { name: "Calendar" }),
    ]);
    // The row replaced the plus that used to sit beside the main chat.
    expect(screen.queryByRole("button", { name: /New topic/ })).toBeNull();
    expect(screen.queryByRole("region", { name: "Projects" })).toBeNull();
    expect(screen.queryByRole("link", { name: "My chat" })).toBeNull();

    await user.click(row);
    expect(screen.getByTestId("path").textContent).toBe("/chat");
    expect(screen.getByTestId("state").textContent).toBe('{"conciergeTopic":true}');
  });

  it("shows no title in Agent mode, and not the name the guardian gave their agent", async () => {
    seedChatListMode({ mode: "concierge" });
    serve([mainChat()], { agentName: "Milo" });
    open("/chat/unlisted");
    await screen.findByRole("link", { name: "Main chat" });
    expect(document.querySelector(".text-section")).toBeNull();
    expect(screen.queryByText("Milo")).toBeNull();
  });

  it("shows topic chats a page at a time, the next page as the list scrolls to its end", async () => {
    seedChatListMode({ mode: "concierge" });
    const observed: Array<(entries: Array<{ isIntersecting: boolean }>) => void> = [];
    rs.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) {
          observed.push(callback);
        }
        observe() {}
        disconnect() {}
      },
    );
    concierge.chats = [
      { id: "concierge", name: "Concierge", main: true, unread: 0 },
      ...Array.from({ length: 45 }, (_, i) => ({
        id: `topic-${i}`,
        name: `Topic ${i}`,
        main: false,
        unread: 0,
      })),
    ];
    serve([mainChat()]);
    open("/chat/unlisted");
    await screen.findByRole("link", { name: "Main chat" });
    const topicLinks = () => screen.queryAllByRole("link", { name: /^Topic / });
    expect(topicLinks()).toHaveLength(30);
    expect(screen.queryByRole("button", { name: /more/ })).toBeNull();
    act(() => observed.at(-1)?.([{ isIntersecting: true }]));
    expect(topicLinks()).toHaveLength(45);
    expect(document.querySelector("[data-topic-chats-end]")).toBeNull();
  });

  describe("Tasks", () => {
    it("has no Tasks panel and lists no task chat: the Tasks view is in the Concierge chat's side panel", async () => {
      seedChatListMode({ mode: "concierge" });
      concierge.chats = topics;
      serve([
        mainChat(),
        task("t1", "One", { running: true }),
        task("t2", "Two"),
        chat("mine", "My chat"),
      ]);
      open("/chat/unlisted");
      await screen.findByRole("link", { name: "Main chat" });
      expect(screen.queryByRole("region", { name: /^Tasks/ })).toBeNull();
      expect(screen.queryByRole("button", { name: /^Tasks/ })).toBeNull();
      expect(screen.queryByRole("link", { name: /^One/ })).toBeNull();
      expect(screen.queryByRole("link", { name: /^Two/ })).toBeNull();
      expect(document.querySelector("hr")).toBeNull();
    });
  });
});

describe("the dots on the switch", () => {
  const unreadChats = (main: number, topicUnread: number) => [
    { id: "concierge", name: "Concierge", main: true, unread: main },
    { id: "topic-1", name: "Calendar", main: false, unread: topicUnread },
  ];

  it("puts a red dot on Concierge in Chat mode while a Concierge chat has unread messages", async () => {
    seedChatListMode({ mode: "chat" });
    for (const [main, topicUnread] of [
      [2, 0],
      [0, 3],
    ]) {
      concierge.chats = unreadChats(main, topicUnread);
      serve([chat("mine", "My chat")]);
      const view = open("/chat/mine");
      await screen.findByRole("link", { name: "My chat" });
      const dot = within(radio("Agent")).getByRole("img", {
        name: "Unread Agent messages or a task waiting for you",
      });
      expect(dot.className).toContain("bg-destructive");
      view.unmount();
    }
  });

  it("leaves the dot off for unread messages in a chat on a connection", async () => {
    seedChatListMode({ mode: "chat" });
    concierge.chats = [
      ...unreadChats(0, 0),
      {
        id: "channel:discord_app:301",
        name: "plans",
        main: false,
        unread: 4,
        connection: { platform: "discord", reachable: true },
      },
    ];
    serve([chat("mine", "My chat")]);
    open("/chat/mine");
    await screen.findByRole("link", { name: "My chat" });
    expect(
      within(radio("Agent")).queryByRole("img", {
        name: "Unread Agent messages or a task waiting for you",
      }),
    ).toBeNull();
  });

  it("puts the red dot on Concierge in Chat mode while a task chat waits for the guardian", async () => {
    seedChatListMode({ mode: "chat" });
    concierge.chats = unreadChats(0, 0);
    serve([task("t1", "Book flights", { awaitingGuardian: true }), chat("mine", "My chat")]);
    open("/chat/mine");
    await screen.findByRole("link", { name: "My chat" });
    const dot = await within(radio("Agent")).findByRole("img", {
      name: /Unread Agent messages or a task waiting for you/,
    });
    expect(dot.className).toContain("bg-destructive");
  });

  it("ignores a task chat that failed, finished with new replies or is running", async () => {
    seedChatListMode({ mode: "chat" });
    concierge.chats = unreadChats(0, 0);
    serve([
      task("t1", "Failed one", { lastTurnFailed: true }),
      task("t2", "Done one", { unread: true }),
      task("t3", "Running one", { running: true }),
      chat("mine", "My chat"),
    ]);
    open("/chat/mine");
    await screen.findByRole("link", { name: "My chat" });
    await act(async () => {});
    expect(screen.queryByRole("img", { name: /Unread Agent/ })).toBeNull();
  });

  it("clears the red dot when a read in Chat mode says the unread messages were read", async () => {
    seedChatListMode({ mode: "chat" });
    concierge.fromServer = true;
    concierge.chats = unreadChats(1, 0);
    serve([chat("mine", "My chat")]);
    open("/chat/mine");
    await within(radio("Agent")).findByRole("img", { name: /Unread Agent messages/ });

    // The server counts them read, and the open chat says so.
    concierge.chats = unreadChats(0, 0);
    act(() => emitSessionsChanged());

    await waitFor(() =>
      expect(within(radio("Agent")).queryByRole("img", { name: /Unread Agent/ })).toBeNull(),
    );
  });

  it("shows no dot when nothing is unread, nor on the Chat segment", async () => {
    seedChatListMode({ mode: "chat" });
    concierge.chats = unreadChats(0, 0);
    serve([chat("mine", "My chat", { running: true })]);
    open("/chat/mine");
    await screen.findByRole("link", { name: "My chat" });
    expect(screen.queryAllByRole("img", { name: /Unread Agent|replying/ })).toEqual([]);
  });

  it("puts a primary dot on Chat in Concierge mode while an ordinary chat is replying", async () => {
    seedChatListMode({ mode: "concierge" });
    concierge.chats = unreadChats(0, 0);
    serve([mainChat(), chat("mine", "My chat", { running: true })]);
    open("/chat/unlisted");
    await screen.findByRole("link", { name: "Main chat" });
    const dot = await within(radio("Chat")).findByRole("img", { name: "A chat is replying" });
    expect(dot.className).toContain("bg-primary");
    // Concierge's own unread dot belongs to the other mode.
    expect(screen.queryByRole("img", { name: /Unread Agent messages/ })).toBeNull();
  });

  it("ignores a task chat or a topic chat that is replying", async () => {
    seedChatListMode({ mode: "concierge" });
    concierge.chats = unreadChats(0, 0);
    serve([
      mainChat(),
      { ...topic("topic-1", "Calendar"), running: true },
      task("t1", "Find flights", { running: true }),
      chat("mine", "My chat"),
    ]);
    open("/chat/unlisted");
    await screen.findByRole("link", { name: "Main chat" });
    await act(async () => {});
    expect(screen.queryByRole("img", { name: "A chat is replying" })).toBeNull();
  });
});

describe("the Agent-only prompt", () => {
  const card = () => screen.queryByText("Meet your proactive agent");
  const upgradeOnCard = () =>
    within(card()?.parentElement as HTMLElement).getByRole("button", { name: "Upgrade" });

  beforeEach(() => {
    rs.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(min-width: 48rem)",
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
  });

  it("asks to confirm, then stores Agent only and the version and opens the main chat", async () => {
    seedChatListMode({ mode: "chat", lastChat: "mine" });
    serve([mainChat(), chat("mine", "My chat")]);
    open("/chat/mine");
    await screen.findByRole("link", { name: "My chat" });
    await userEvent.click(upgradeOnCard());
    const dialog = await screen.findByRole("dialog", { name: "Switch to proactive agent?" });
    expect(within(dialog).getByText(/It follows up on its own/)).toBeTruthy();
    expect(settingsPuts).toEqual([]);
    await userEvent.click(within(dialog).getByRole("button", { name: "Upgrade" }));
    await waitFor(() => expect(screen.getByTestId("path").textContent).toBe("/message"));
    expect(settingsPuts).toEqual([{ chatListLayout: "agent_only", agentOnlyPromptVersion: 1 }]);
    expect(screen.queryByRole("radiogroup")).toBeNull();
    expect(screen.getByRole("link", { name: /^New topic/ })).toBeTruthy();
    expect(card()).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("stores only the version on Not now, and keeps both modes", async () => {
    serve([mainChat(), chat("mine", "My chat")]);
    open("/chat/mine");
    await screen.findByRole("link", { name: "My chat" });
    await userEvent.click(upgradeOnCard());
    await userEvent.click(await screen.findByRole("button", { name: "Not now" }));
    await waitFor(() => expect(card()).toBeNull());
    expect(settingsPuts).toEqual([{ agentOnlyPromptVersion: 1 }]);
    expect(screen.getByRole("radiogroup", { name: "Chat list mode" })).toBeTruthy();
    expect(screen.getByTestId("path").textContent).toBe("/chat/mine");
  });

  it("counts closing the confirm with Escape as Not now", async () => {
    serve([mainChat(), chat("mine", "My chat")]);
    open("/chat/mine");
    await screen.findByRole("link", { name: "My chat" });
    await userEvent.click(upgradeOnCard());
    await screen.findByRole("dialog");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(card()).toBeNull());
    expect(settingsPuts).toEqual([{ agentOnlyPromptVersion: 1 }]);
  });

  it("shows again when the Not now save fails", async () => {
    serve([mainChat(), chat("mine", "My chat")]);
    open("/chat/mine");
    await screen.findByRole("link", { name: "My chat" });
    settingsSaveFails = true;
    await userEvent.click(upgradeOnCard());
    await userEvent.click(await screen.findByRole("button", { name: "Not now" }));
    await waitFor(() => expect(settingsPuts).toHaveLength(1));
    expect(await screen.findByText("Meet your proactive agent")).toBeTruthy();
  });

  it("shows while the version answered is older than the current one", async () => {
    serve([mainChat(), chat("mine", "My chat")], { agentOnlyPromptVersion: 0 });
    open("/chat/mine");
    await screen.findByRole("link", { name: "My chat" });
    expect(card()).toBeTruthy();
  });

  it("is absent once the current version is answered, on Agent only and without a Concierge", async () => {
    for (const [settings, chatId] of [
      [{ agentOnlyPromptVersion: 1 }, "concierge"],
      [{ chatListLayout: "agent_only" }, "concierge"],
      [{}, null],
    ] as const) {
      concierge.chatId = chatId;
      serve([mainChat(), chat("mine", "My chat")], settings);
      open("/chat/mine");
      await screen.findAllByRole("link", { name: /^(Main chat|My chat)$/ });
      expect(card()).toBeNull();
      cleanup();
    }
  });
});

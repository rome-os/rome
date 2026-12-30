// @rstest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import type { ConciergeChatDto } from "@rome/api-types/concierge";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import i18n from "@/i18n";
import * as conciergeModule from "@/hooks/use-concierge" with { rstest: "importActual" };
import { TooltipProvider } from "@/components/ui/tooltip";
import { ownerHues } from "./chat-owner";
import { ConciergeChats } from "./ConciergeEntry";
import { queueSave } from "@/components/concierge/chat-settings-saves";

// The topic chats as the server lists them, in its order.
const state = rs.hoisted(() => ({
  onMainMessage: () => {},
  chats: [] as ConciergeChatDto[],
  refresh: rs.fn(),
}));
rs.mock("@/hooks/use-apps", () => ({
  useAppsList: () => ({
    apps: [
      {
        id: "weather",
        displayName: "Weather",
        iconUrl: "/api/apps/weather/icon.png",
        hasFrontend: true,
        href: "/apps/weather",
      },
      {
        id: "design",
        displayName: "Design",
        iconUrl: "/api/apps/design/icon",
        markUrl: "/api/apps/design/icon?mark=1",
        hasFrontend: true,
        href: "/apps/design",
      },
      { id: "notes", displayName: "Notes", iconUrl: null, hasFrontend: true, href: "/apps/notes" },
    ],
  }),
}));
rs.mock("@/hooks/use-dashboard-identity", () => ({
  useDashboardIdentity: () => ({
    data: { kind: "guardian", userId: "g", displayName: "Eric", avatarUrl: null },
  }),
}));
rs.mock("@/hooks/use-concierge", () => ({
  ...conciergeModule,
  useTopicChats: () => state.chats,
  useConciergeUnread: () => 0,
  useConciergeName: () => "Rome",
  useRefreshTopicChats: () => state.refresh,
  CONCIERGE_SESSION_QUERY_KEY: ["concierge-session"],
  CONCIERGE_UNREAD_CAP: 100,
}));
rs.mock("@/hooks/use-live-events", () => ({
  chatSessionTopic: (id: string) => id,
  useLiveEvents: (_topic: string, handlers: { message_insert: { fn: () => void } }) => {
    state.onMainMessage = handlers.message_insert.fn;
  },
}));

const OPEN_KEY = "rome-older-topic-chats-open";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  rs.restoreAllMocks();
  rs.unstubAllGlobals();
  state.chats = [];
});

/** Lists a topic chat after those listed before it, as the server would. */
function topic(id: string, extra: Partial<ConciergeChatDto> = {}): void {
  state.chats.push({ id, name: id, main: false, unread: 0, pinnedAt: null, ...extra });
}

function mount(
  active: string | null = null,
  status: "all" | "active" | "archived" = "active",
  scope: "mine" | "all" = "mine",
  activeChats?: ConciergeChatDto[],
) {
  const queryClient = new QueryClient();
  if (activeChats) {
    queryClient.setQueryData(conciergeModule.conciergeChatsQueryKey("active", scope), {
      chats: activeChats,
    });
  }
  let open = active;
  const tree = () => (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <TooltipProvider>
          <ConciergeChats
            mainChatId="main"
            activeSessionId={open}
            statusFilter={status}
            scope={scope}
          />
        </TooltipProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
  const result = render(tree());
  return {
    ...result,
    update: () => result.rerender(tree()),
    /** Opens another chat, as a click on its row or a link would. */
    openChat: (id: string | null) => {
      open = id;
      result.rerender(tree());
    },
  };
}

const ids = (root: ParentNode = document) =>
  [...root.querySelectorAll("[data-concierge-topic]")].map((row) =>
    row.getAttribute("data-concierge-topic"),
  );

describe("Topic chats", () => {
  it("show in the server's order, which the dashboard does not change", () => {
    topic("pinned", {
      pinnedAt: "2026-11-01T00:00:00.000Z",
      activityAt: "2026-01-01T00:00:00.000Z",
    });
    topic("recent", { activityAt: "2026-11-20T00:00:00.000Z" });
    topic("quiet", { activityAt: "2026-11-21T00:00:00.000Z" });
    mount();
    expect(ids()).toEqual(["pinned", "recent", "quiet"]);
  });
});

describe("Older topic chats", () => {
  it("puts the chats the server marks older in a collapsed group at the end, and counts them", async () => {
    const user = userEvent.setup();
    topic("recent");
    topic("boundary", { older: true });
    topic("oldest", { older: true });
    mount();
    const toggle = screen.getByRole("button", { name: "Older · 2" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(ids()).toEqual(["recent"]);
    await user.click(toggle);
    expect(ids()).toEqual(["recent", "boundary", "oldest"]);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById(toggle.getAttribute("aria-controls")!)).toBeTruthy();
  });

  it("remembers both expanded and collapsed states across remounts", async () => {
    const user = userEvent.setup();
    topic("old", { older: true });
    const first = mount();
    await user.click(screen.getByRole("button", { name: "Older · 1" }));
    expect(localStorage.getItem(OPEN_KEY)).toBe("true");
    first.unmount();
    const second = mount();
    expect(screen.getByRole("link", { name: "old" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Older · 1" }));
    expect(localStorage.getItem(OPEN_KEY)).toBe("false");
    second.unmount();
    mount();
    expect(screen.queryByRole("link", { name: "old" })).toBeNull();
  });

  it("keeps an older chat opened from a link in the group, and opens the group", () => {
    topic("recent");
    topic("old", { older: true });
    topic("open", { older: true });
    mount("open");
    expect(ids()).toEqual(["recent", "old", "open"]);
    expect(screen.getByRole("button", { name: "Older · 2" }).getAttribute("aria-expanded")).toBe(
      "true",
    );
  });

  it("keeps a chat that was outside the group when it opened outside while it is open", () => {
    topic("recent");
    topic("unread", { unread: 2 });
    topic("old", { older: true });
    const view = mount("unread");
    expect(ids()).toEqual(["recent", "unread"]);
    // Reading it makes the server mark it older.
    state.chats[1] = { ...state.chats[1]!, unread: 0, older: true };
    view.update();
    expect(ids()).toEqual(["recent", "unread"]);
    expect(screen.getByRole("button", { name: "Older · 1" })).toBeTruthy();
    // Once another chat opens, it goes where the server puts it.
    view.openChat(null);
    expect(ids()).toEqual(["recent"]);
    expect(screen.getByRole("button", { name: "Older · 2" })).toBeTruthy();
  });

  it("still toggles when browser storage is blocked", async () => {
    rs.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    rs.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    topic("old", { older: true });
    mount();
    const user = userEvent.setup();
    const toggle = screen.getByRole("button", { name: "Older · 1" });
    await user.click(toggle);
    expect(ids()).toEqual(["old"]);
    await user.click(toggle);
    expect(ids()).toEqual([]);
  });

  it("labels the group in Chinese and supports the keyboard", async () => {
    await i18n.changeLanguage("zh-CN");
    try {
      topic("old", { older: true });
      mount();
      const toggle = screen.getByRole("button", { name: "更早 · 1" });
      toggle.focus();
      const user = userEvent.setup();
      await user.keyboard("{Enter}");
      expect(ids()).toEqual(["old"]);
      await user.keyboard(" ");
      expect(ids()).toEqual([]);
    } finally {
      await i18n.changeLanguage("en");
    }
  });

  it("pages recent and older rows independently without revealing intervening rows for the open chat", async () => {
    const observers: Array<{
      target?: Element;
      notify: (entries: Array<{ isIntersecting: boolean }>) => void;
    }> = [];
    rs.stubGlobal(
      "IntersectionObserver",
      class {
        item: (typeof observers)[number];
        constructor(notify: (entries: Array<{ isIntersecting: boolean }>) => void) {
          this.item = { notify };
          observers.push(this.item);
        }
        observe(target: Element) {
          this.item.target = target;
        }
        disconnect() {
          this.item.target = undefined;
        }
      },
    );
    const user = userEvent.setup();
    for (let n = 0; n < 65; n++) topic(`recent-${n}`);
    for (let n = 0; n < 65; n++) topic(`old-${n}`, { older: true });
    mount("old-64");
    // The open chat opens its group and shows past the group's page.
    expect(ids()).toHaveLength(61);
    expect(ids()).toContain("old-64");
    expect(ids()).not.toContain("recent-30");
    expect(ids()).not.toContain("old-30");
    expect(screen.getByRole("button", { name: "Older · 65" })).toBeTruthy();
    const reach = (selector: string) =>
      act(() => {
        const observer = observers.find((item) => item.target?.matches(selector));
        expect(observer).toBeTruthy();
        observer!.notify([{ isIntersecting: true }]);
      });
    reach("[data-topic-chats-end]");
    expect(ids()).toHaveLength(91);
    reach("[data-topic-chats-end]");
    expect(ids()).toHaveLength(96);
    const toggle = screen.getByRole("button", { name: "Older · 65" });
    const group = document.getElementById(toggle.getAttribute("aria-controls")!)!;
    expect(ids(group)).toHaveLength(31);
    reach("[data-older-topic-chats-end]");
    expect(ids(group)).toHaveLength(61);
    reach("[data-older-topic-chats-end]");
    expect(ids(group)).toHaveLength(65);
    expect(ids()).toHaveLength(130);
    // Closing the group keeps it closed while the chat stays open.
    await user.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(ids()).toHaveLength(65);
    expect(document.querySelector("[data-older-topic-chats-end]")).toBeNull();
    // 130 rows take seconds to draw on a busy machine.
  }, 15_000);

  it("puts archived chats under all in a collapsed Archived group after Older, remembered apart from it", async () => {
    const user = userEvent.setup();
    topic("recent");
    topic("old", { older: true });
    topic("archived", { archived: true });
    const first = mount(null, "all");
    expect(ids()).toEqual(["recent"]);
    const older = screen.getByRole("button", { name: "Older · 1" });
    const toggle = screen.getByRole("button", { name: "Archived · 1" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(older.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await user.click(toggle);
    expect(ids()).toEqual(["recent", "archived"]);
    first.unmount();
    mount(null, "all");
    expect(ids()).toEqual(["recent", "archived"]);
  });

  it("opens the Archived group for an archived chat opened from a link, and keeps the chat outside once it is unarchived", () => {
    topic("recent");
    topic("archived", { archived: true });
    const list = mount("archived", "all");
    const toggle = screen.getByRole("button", { name: "Archived · 1" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    state.chats[1] = { ...state.chats[1]!, archived: undefined, older: true };
    list.update();
    expect(screen.queryByRole("button", { name: /Archived|Older/ })).toBeNull();
    expect(ids()).toEqual(["recent", "archived"]);
  });

  it("shows archived chats with no main chat and no pin", async () => {
    const user = userEvent.setup();
    topic("archived", { archived: true });
    mount(null, "archived");
    expect(screen.queryByRole("link", { name: "Main chat" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Older|Archived ·/ })).toBeNull();
    expect(ids()).toEqual(["archived"]);
    await user.click(screen.getByRole("button", { name: "Actions for archived" }));
    expect(within(screen.getByRole("menu")).queryByRole("menuitem", { name: "Pin" })).toBeNull();
  });
});

describe("Chats on connections", () => {
  const on = { platform: "discord", reachable: true } as const;

  it("go in a collapsed Channels group before Older, counted, with no running state on it, and the old ones in Older", async () => {
    const user = userEvent.setup();
    topic("pinned-channel", { connection: on, pinnedAt: "2026-12-01T00:00:00.000Z" });
    topic("recent");
    topic("busy-channel", {
      connection: on,
      channels: true,
      activity: { kind: "working" },
    });
    topic("quiet-channel", { connection: on, channels: true });
    topic("old", { older: true });
    // An old one is in the one Older group, with the topic chats.
    topic("stale-channel", { connection: on, older: true });
    mount();
    // A pinned one stays on top, as any pinned topic chat.
    expect(ids()).toEqual(["pinned-channel", "recent"]);
    const toggle = screen.getByRole("button", { name: "Channels · 2" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toBe("Channels · 2");
    expect(toggle.querySelector("[data-concierge-unread]")).toBeNull();
    const older = screen.getByRole("button", { name: "Older · 2" });
    expect(toggle.compareDocumentPosition(older) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await user.click(toggle);
    expect(ids()).toEqual(["pinned-channel", "recent", "busy-channel", "quiet-channel"]);
    await user.click(older);
    expect(ids()).toEqual([
      "pinned-channel",
      "recent",
      "busy-channel",
      "quiet-channel",
      "old",
      "stale-channel",
    ]);
    expect(screen.getAllByRole("button", { name: /Older/ })).toHaveLength(1);
  });

  it("show their platform's logo in the color of a topic chat's #", async () => {
    const user = userEvent.setup();
    topic("plain");
    topic("marked", {
      connection: { ...on, iconUrl: "/brand.png", markUrl: "/mark.png" },
      channels: true,
    });
    topic("tile-only", { connection: { ...on, iconUrl: "/brand.png" }, channels: true });
    mount();
    await user.click(screen.getByRole("button", { name: "Channels · 2" }));
    const row = (id: string) =>
      document.querySelector(`[data-concierge-topic="${id}"]`) as HTMLElement;
    const mark = row("marked").querySelector("[data-topic-connection-mark]") as HTMLElement;
    expect(mark).toBeTruthy();
    // In the same icon slot as a topic chat's `#`, whose color it takes.
    expect(mark.closest(".rome-sidebar-icon")?.className).toBe(
      row("plain").querySelector(".rome-sidebar-icon")?.className,
    );
    expect(row("marked").querySelector("img")).toBeNull();
    // A platform with no logo of its own keeps its tile.
    expect(row("tile-only").querySelector("img")?.getAttribute("src")).toBe("/brand.png");
  });

  it("remember the group's state apart from Older's", async () => {
    const user = userEvent.setup();
    topic("channel", { connection: on, channels: true });
    topic("old", { older: true });
    const first = mount();
    await user.click(screen.getByRole("button", { name: "Channels · 1" }));
    expect(localStorage.getItem("rome-channel-chats-open")).toBe("true");
    expect(localStorage.getItem(OPEN_KEY)).toBe("false");
    first.unmount();
    mount();
    expect(ids()).toEqual(["channel"]);
  });

  it("keep the one opened from its row in its place in the group", async () => {
    const user = userEvent.setup();
    topic("recent");
    topic("first", { connection: on, channels: true });
    topic("open", { connection: on, channels: true });
    const view = mount();
    await user.click(screen.getByRole("button", { name: "Channels · 2" }));
    expect(ids()).toEqual(["recent", "first", "open"]);
    view.openChat("open");
    expect(ids()).toEqual(["recent", "first", "open"]);
    expect(screen.getByRole("button", { name: "Channels · 2" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "open" }).getAttribute("aria-current")).toBe("page");
  });

  it("keep an open one in Channels when it turns a week old", () => {
    topic("recent");
    topic("open", { connection: on, channels: true });
    topic("old", { older: true });
    const view = mount("open");
    expect(ids()).toEqual(["recent", "open"]);
    // A week after its last message the server marks it older, not channels.
    state.chats[1] = {
      id: "open",
      name: "open",
      main: false,
      unread: 0,
      pinnedAt: null,
      connection: on,
      older: true,
    };
    view.update();
    expect(ids()).toEqual(["recent", "open"]);
    expect(screen.getByRole("button", { name: "Channels · 1" })).toBeTruthy();
    const older = screen.getByRole("button", { name: "Older · 1" });
    expect(older.getAttribute("aria-expanded")).toBe("false");
    // Once another chat opens, it goes where the server puts it.
    view.openChat(null);
    expect(screen.queryByRole("button", { name: /Channels/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Older · 2" })).toBeTruthy();
  });

  it("open the group for one opened from a link while it is closed", () => {
    topic("recent");
    topic("open", { connection: on, channels: true });
    topic("other", { connection: on, channels: true });
    mount("open");
    expect(ids()).toEqual(["recent", "open", "other"]);
    expect(screen.getByRole("button", { name: "Channels · 2" }).getAttribute("aria-expanded")).toBe(
      "true",
    );
  });

  it("label the group in Chinese", async () => {
    await i18n.changeLanguage("zh-CN");
    try {
      topic("channel", { connection: on, channels: true });
      mount();
      expect(screen.getByRole("button", { name: "频道 · 1" })).toBeTruthy();
    } finally {
      await i18n.changeLanguage("en");
    }
  });
});

describe("App chats", () => {
  it("are rows of the one list, with their app's icon", () => {
    topic("plain");
    topic("rain", { appId: "weather" });
    topic("todo", { appId: "notes" });
    topic("snow", { appId: "weather", older: true });
    mount();
    expect(ids()).toEqual(["plain", "rain", "todo"]);
    // An older app chat is in Older like any topic chat.
    expect(screen.getByRole("button", { name: "Older · 1" })).toBeTruthy();
    const row = (id: string) =>
      document.querySelector(`[data-concierge-topic="${id}"]`) as HTMLElement;
    expect(row("rain").querySelector("img[data-topic-app-icon]")?.getAttribute("src")).toBe(
      "/api/apps/weather/icon.png",
    );
    // An app with no icon shows a plain app glyph.
    expect(row("todo").querySelector("svg[data-topic-app-icon]")).toBeTruthy();
    expect(row("plain").querySelector("[data-topic-app-icon]")).toBeNull();
    expect(document.querySelector("[data-app-chat-group]")).toBeNull();
  });

  it("show their app's own icon, not its glyph in one color", () => {
    topic("board", { appId: "design", pinnedAt: "2026-11-22T12:00:00.000Z" });
    mount();
    const row = (id: string) =>
      document.querySelector(`[data-concierge-topic="${id}"]`) as HTMLElement;
    const icon = row("board").querySelector("img[data-topic-app-icon]");
    expect(icon?.getAttribute("src")).toBe("/api/apps/design/icon");
    expect(icon?.className).not.toContain("grayscale");
    expect(row("board").querySelector("span[data-topic-app-icon]")).toBeNull();
    expect(row("board").querySelector("[data-topic-pinned]")).toBeTruthy();
  });

  it("keep their app's icon when pinned, with a pin on its corner", () => {
    const pinnedAt = "2026-11-22T12:00:00.000Z";
    topic("rain", { appId: "weather", pinnedAt });
    topic("plain", { pinnedAt });
    mount();
    const row = (id: string) =>
      document.querySelector(`[data-concierge-topic="${id}"]`) as HTMLElement;
    expect(row("rain").querySelector("img[data-topic-app-icon]")).toBeTruthy();
    expect(row("rain").querySelector("[data-topic-pinned]")).toBeTruthy();
    expect(row("plain").querySelector("[data-topic-pinned]")).toBeTruthy();
  });

  it("name an app main chat after its app as it is now, and offer archive but no delete", async () => {
    topic("concierge-app-1", { appId: "weather", appMain: true, name: "Old name" });
    mount();
    const row = document.querySelector('[data-concierge-topic="concierge-app-1"]') as HTMLElement;
    expect(within(row).getByRole("link").textContent).toContain("Weather");
    await userEvent.setup().click(within(row).getByRole("button", { name: "Actions for Weather" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: "Pin" })).toBeTruthy();
    expect(within(menu).getByRole("menuitem", { name: "Archive" })).toBeTruthy();
    expect(within(menu).queryByRole("menuitem", { name: "Delete" })).toBeNull();
  });

  it("offer only Unarchive on an archived app main chat", async () => {
    topic("concierge-app-1", { appId: "weather", appMain: true, archived: true });
    mount(null, "archived");
    await userEvent.setup().click(screen.getByRole("button", { name: "Actions for Weather" }));
    const menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["Unarchive chat"]);
  });
});

describe("Whose chat a row is", () => {
  const connection = { platform: "slack", reachable: true } as ConciergeChatDto["connection"];
  const avatar = (id: string) =>
    document.querySelector(`[data-concierge-topic="${id}"] [data-chat-owner]`);

  it("shows an avatar on every topic chat under All chats, the viewer's own too", () => {
    topic("Mine");
    topic("Release notes", { owner: "ada@example.com" });
    topic("Direct message", { owner: "ada@example.com", connection });
    mount(null, "active", "all");
    expect(avatar("Mine")?.textContent).toBe("E");
    expect(avatar("Release notes")?.textContent).toBe("A");
    // Nobody started a chat on a connection here, and the main chat is always the viewer's.
    expect(avatar("Direct message")).toBeNull();
    expect(document.querySelectorAll("[data-chat-owner]")).toHaveLength(2);
    expect(screen.getByText("Release notes")).toBeTruthy();
    expect(screen.queryByText(/ada@example.com/)).toBeNull();
  });

  it("tells a screen reader two people's chats of one name apart", () => {
    topic("a", { name: "Notes", owner: "ada@example.com" });
    topic("b", { name: "Notes", owner: "bo@example.com" });
    mount(null, "active", "all");
    for (const owner of ["ada@example.com", "bo@example.com"]) {
      expect(screen.getByRole("link", { name: `Notes · ${owner}` })).toBeTruthy();
      expect(screen.getByRole("button", { name: `Actions for Notes · ${owner}` })).toBeTruthy();
    }
  });

  it("spends no tint on an owner whose avatar does not show", () => {
    for (let i = 0; i < 8; i++) topic(`chat-${i}`, { owner: `z${i + 1}@example.com` });
    state.chats[0].connection = connection;
    topic("chat-8", { owner: "z0@example.com" });
    mount(null, "active", "all");
    const hues = [...document.querySelectorAll<HTMLElement>("[data-chat-owner]")].map((el) =>
      el.style.getPropertyValue("--owner-hue"),
    );
    expect(hues).toHaveLength(8);
    expect(new Set(hues).size).toBe(8);
  });

  it("shows none under My chats", () => {
    topic("Mine");
    topic("Theirs", { owner: "ada@example.com" });
    mount();
    expect(document.querySelector("[data-chat-owner]")).toBeNull();
  });

  it("shows none under All chats while every chat is the viewer's own", async () => {
    topic("Mine");
    topic("Old", { archived: true });
    const view = mount(null, "all", "all");
    expect(document.querySelector("[data-chat-owner]")).toBeNull();
    await userEvent.setup().hover(screen.getByText("Mine"));
    expect(screen.queryByRole("tooltip")).toBeNull();
    // Someone else's first chat brings every row its avatar.
    state.chats = [...state.chats, { ...state.chats[0], id: "Theirs", owner: "ada@example.com" }];
    view.update();
    expect(avatar("Mine")).toBeTruthy();
    expect(avatar("Theirs")).toBeTruthy();
  });

  it("keeps the avatars under Archived when only the active chats have another owner", () => {
    topic("Old", { archived: true });
    mount(null, "archived", "all", [
      { id: "Theirs", name: "Theirs", main: false, unread: 0, owner: "ada@example.com" },
    ] as ConciergeChatDto[]);
    expect(avatar("Old")).toBeTruthy();
  });

  it("counts another owner's chat inside a closed group", () => {
    topic("Mine");
    topic("Theirs", { owner: "ada@example.com", older: true });
    mount(null, "active", "all");
    expect(avatar("Theirs")).toBeNull();
    expect(avatar("Mine")).toBeTruthy();
  });

  it.each([
    ["Mine", {}, "Started by you"],
    ["Notes", { owner: "ada@example.com" }, "Started by ada@example.com"],
    ["Ana", { owner: "ada@example.com", connection }, "Owner: ada@example.com"],
  ])("says it in the tooltip of %s", async (id, extra, line) => {
    topic(id, extra);
    topic("Theirs", { owner: "bo@example.com" });
    mount(null, "active", "all");
    await userEvent.setup().hover(screen.getByText(id));
    expect((await screen.findByRole("tooltip")).textContent).toContain(`${id}${line}`);
  });

  it("gives people different tints, the same ones in any order", () => {
    const names = ["zoe", "zack", "zed", "zara", "zia", "zane", "zuri", "zev"];
    const hues = ownerHues(names);
    expect(new Set(hues.values()).size).toBe(8);
    expect(ownerHues([...names].reverse())).toEqual(hues);
    expect(ownerHues([...names, "a ninth"]).size).toBe(9);
  });

  it("offers no Pin on another owner's topic", async () => {
    topic("Release notes", { owner: "ada@example.com" });
    mount(null, "active", "all");
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Actions for Release notes · ada@example.com" }));
    expect(screen.queryByRole("menuitem", { name: "Pin", exact: true })).toBeNull();
    expect(screen.getByRole("menuitem", { name: "Archive", exact: true })).toBeTruthy();
  });
});

it("gives another owner's chat on a connection no menu, which would hold nothing", () => {
  topic("dm", {
    connection: { platform: "slack", reachable: true } as ConciergeChatDto["connection"],
    owner: "ada@example.com",
  });
  mount();
  const row = document.querySelector('[data-concierge-topic="dm"]') as HTMLElement;
  expect(within(row).queryByRole("button")).toBeNull();
});

describe("A topic chat's row menu", () => {
  const openMenu = async (id: string) => {
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: `Actions for ${id}` }));
    return { user, menu: await screen.findByRole("menu") };
  };
  const items = (menu: HTMLElement) =>
    within(menu)
      .getAllByRole("menuitem")
      .map((item) => item.textContent);
  const fetched = (ok = true) => {
    const fetchMock = rs.fn(async (_url: string, _init?: RequestInit) =>
      ok ? Response.json({}) : Response.json({ error: "no" }, { status: 500 }),
    );
    rs.stubGlobal("fetch", fetchMock);
    /** What was sent to change something, as [address, body]. */
    return () =>
      fetchMock.mock.calls.flatMap(([url, init]) => (init?.body ? [[url, init.body]] : []));
  };

  it("offers Move up and Move down on a pinned chat only, each off at its end", async () => {
    topic("first", { pinnedAt: "2026-12-02T00:00:00.000Z" });
    topic("last", { pinnedAt: "2026-12-01T00:00:00.000Z" });
    topic("plain");
    mount();
    const { user, menu } = await openMenu("first");
    expect(items(menu)).toEqual(["Unpin", "Move up", "Move down", "Rename", "Archive", "Delete"]);
    const off = (name: string) =>
      screen.getByRole("menuitem", { name }).getAttribute("aria-disabled") === "true";
    expect([off("Move up"), off("Move down")]).toEqual([true, false]);
    await user.keyboard("{Escape}");
    await openMenu("last");
    expect([off("Move up"), off("Move down")]).toEqual([false, true]);
    await user.keyboard("{Escape}");
    expect(items((await openMenu("plain")).menu)).toEqual(["Pin", "Rename", "Archive", "Delete"]);
  });

  it("moves the chat on the server and reads the list again", async () => {
    const sent = fetched();
    topic("first", { pinnedAt: "2026-12-02T00:00:00.000Z" });
    topic("last", { pinnedAt: "2026-12-01T00:00:00.000Z" });
    mount();
    state.refresh.mockClear();
    const { user } = await openMenu("last");
    await user.click(screen.getByRole("menuitem", { name: "Move up" }));
    expect(sent()).toEqual([["/api/concierge/chats/last/move-pin", '{"direction":"up"}']]);
    await waitFor(() => expect(state.refresh).toHaveBeenCalledTimes(1));
  });

  it("renames in the row, and shows the new name before the list is read again", async () => {
    const sent = fetched();
    topic("Trips");
    mount();
    const { user } = await openMenu("Trips");
    await user.click(screen.getByRole("menuitem", { name: "Rename" }));
    const field = await screen.findByRole("textbox", { name: "Chat name" });
    expect(document.activeElement).toBe(field);
    await user.clear(field);
    await user.type(field, "Holidays{Enter}");
    await waitFor(() =>
      expect(sent()).toEqual([["/api/concierge/chats/Trips/settings", '{"name":"Holidays"}']]),
    );
    expect(screen.getByRole("link", { name: "Holidays" })).toBeTruthy();
  });

  it("renames only after a name the quick bar is still saving", async () => {
    const sent = fetched();
    topic("Trips");
    mount();
    let release = () => {};
    queueSave(
      "Trips",
      "name",
      () => new Promise<boolean>((resolve) => (release = () => resolve(true))),
    );
    const { user } = await openMenu("Trips");
    await user.click(screen.getByRole("menuitem", { name: "Rename" }));
    const field = await screen.findByRole("textbox", { name: "Chat name" });
    await user.clear(field);
    await user.type(field, "Porto{Enter}");
    expect(sent()).toEqual([]);
    release();
    await waitFor(() =>
      expect(sent()).toEqual([["/api/concierge/chats/Trips/settings", '{"name":"Porto"}']]),
    );
  });

  it("goes back to the old name when the rename fails", async () => {
    fetched(false);
    topic("Trips");
    mount();
    const { user } = await openMenu("Trips");
    await user.click(screen.getByRole("menuitem", { name: "Rename" }));
    await user.type(await screen.findByRole("textbox", { name: "Chat name" }), "Holidays{Enter}");
    expect(await screen.findByRole("link", { name: "Trips" })).toBeTruthy();
  });

  it("offers no Rename where Rome keeps the name", async () => {
    topic("app", { appId: "notes", appMain: true });
    topic("archived", { archived: true });
    topic("channel", {
      connection: { platform: "discord", reachable: true },
      pinnedAt: "2026-12-01T00:00:00.000Z",
    });
    mount(null, "all");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Archived · 1" }));
    for (const id of ["Notes", "archived", "channel"]) {
      await openMenu(id);
      expect(screen.queryByRole("menuitem", { name: "Rename" })).toBeNull();
      await user.keyboard("{Escape}");
    }
  });
});

it("tells the time since a chat last moved as of when its row is pointed at", async () => {
  const start = Date.parse("2026-12-22T20:00:00.000Z");
  const clock = rs.spyOn(Date, "now").mockReturnValue(start);
  topic("quiet", { activityAt: new Date(start - 2 * 60_000).toISOString() });
  topic("timeless");
  mount();
  const row = document.querySelector('[data-concierge-topic="quiet"]') as HTMLElement;
  const time = row.querySelector("time") as HTMLElement;
  expect(time.textContent).toBe("2m");

  clock.mockReturnValue(start + 3 * 60_000);
  await userEvent.hover(row);
  expect(time.textContent).toBe("5m");
  // The time stays out of the link's name.
  expect(screen.getByRole("link", { name: "quiet" })).toBeTruthy();
  expect(document.querySelector('[data-concierge-topic="timeless"] time')).toBeNull();
});

it("reads the main chat's time again when a message arrives in it", () => {
  const invalidate = rs.spyOn(QueryClient.prototype, "invalidateQueries");
  mount();
  act(() => state.onMainMessage());
  expect(invalidate).toHaveBeenCalledWith({ queryKey: conciergeModule.CONCIERGE_CHATS_QUERY_KEY });
});

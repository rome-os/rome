// @rstest-environment jsdom
import { act, fireEvent, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { useLocation, MemoryRouter } from "react-router-dom";
import type { InstalledAppCard } from "@rome/api-types/apps";
import type { ChatListLayout } from "@rome/api-types/chat-list-layout";
import type { TaskLinkDto } from "@rome/api-types/task-list";
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import { toast } from "sonner";
import i18n from "@/i18n";
import type { AgentCatalogGroup, ChatSearchMessageMatch, ChatSession } from "@/lib/chat-types";
import * as timestampModule from "@/lib/message-timestamp" with { rstest: "importActual" };
import { formatMessageTimestamp } from "@/lib/message-timestamp";
import { isReloadHeld } from "@/lib/reload-holds";
import { chatSearchShortcutForPlatform, isChatSearchShortcut } from "@/lib/chat-search-shortcut";
import { withChatListLayout } from "@/test/chat-list-mode";
import { agentMentionQuery, ChatSearchDialog, matchRanges, plainSnippet } from "./ChatSearchDialog";

// Counts timestamp formatting, which every drawn chat row does.
const formatted = rs.hoisted(() => ({ count: 0 }));
rs.mock("@/lib/message-timestamp", () => ({
  formatMessageTimestamp: (...args: Parameters<typeof timestampModule.formatMessageTimestamp>) => {
    formatted.count += 1;
    return timestampModule.formatMessageTimestamp(...args);
  },
}));

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
});

function chatSession(
  id: string,
  name: string,
  projectPath: string,
  overrides: Partial<ChatSession> = {},
): ChatSession {
  return {
    id,
    name,
    projectName: projectPath.split("/").at(-1) ?? projectPath,
    projectPath,
    kind: "common",
    archivedAt: null,
    createdAt: "2026-07-14T08:00:00.000Z",
    activityAt: "2026-07-14T10:00:00.000Z",
    lastSeenActivityAt: null,
    unread: false,
    messageCount: 1,
    ...overrides,
  };
}

function installedApp(
  id: string,
  displayName: string,
  overrides: Partial<InstalledAppCard> = {},
): InstalledAppCard {
  return {
    id,
    version: "1.0.0",
    description: "",
    displayName,
    status: "active",
    phase: "installed",
    hasFrontend: true,
    href: `/apps/${encodeURIComponent(id)}`,
    fullHref: `/full/apps/${encodeURIComponent(id)}`,
    capabilities: [],
    capabilityDetails: { agents: [], actions: [], skills: [], hooks: [] },
    isEnabled: true,
    canToggle: true,
    canUninstall: true,
    canPublish: false,
    accessMode: "private",
    isPublic: false,
    cloudAllowedEmails: [],
    canManagePublicAccess: true,
    isInLauncher: true,
    canRemix: false,
    canPin: true,
    source: { mode: "bundle", path: `/tmp/${id}.tar.gz` },
    projectPath: null,
    origin: "local",
    iconUrl: null,
    ...overrides,
  };
}

function mockSessionSearch(
  sessions: ChatSession[],
  contentMatches: ChatSearchMessageMatch[] = [],
  apps: InstalledAppCard[] = [],
  taskLinks: TaskLinkDto[] = [],
) {
  return rs.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/chat/sessions?status=all") {
      return Response.json(sessions);
    }
    if (url.startsWith("/api/chat/sessions/search?q=")) {
      return Response.json(contentMatches);
    }
    if (url.startsWith("/api/chats/main/task-links?ids=")) {
      const ids = decodeURIComponent(url.split("ids=")[1]).split(",");
      return Response.json({ tasks: taskLinks.filter((task) => ids.includes(task.id)) });
    }
    if (url === "/api/apps") return Response.json({ apps });
    return Response.json({}, { status: 404 });
  }) as typeof fetch);
}

function SearchHarness({ initialOpen = false }: { initialOpen?: boolean }) {
  const [open, setOpen] = useState(initialOpen);
  const location = useLocation();
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open search
      </button>
      <ChatSearchDialog open={open} onOpenChange={setOpen} />
      <output data-testid="location">{`${location.pathname}${location.search}`}</output>
      <output data-testid="location-state">{JSON.stringify(location.state)}</output>
    </>
  );
}

function renderSearch(
  initialEntry = "/chat",
  initialOpen = false,
  layout: ChatListLayout = "chat_and_agent",
  { mainChatId }: { mainChatId?: string } = {},
) {
  const queryClient = withChatListLayout(
    layout,
    new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } }),
  );
  // The sidebar loads the main chat; the dialog reads what it loaded.
  if (mainChatId) {
    queryClient.setQueryDefaults(["concierge-session"], { gcTime: Number.POSITIVE_INFINITY });
    queryClient.setQueryData(["concierge-session"], { id: mainChatId, unread: 0 });
  }
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <SearchHarness initialOpen={initialOpen} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("chat search shortcut", () => {
  it("uses the platform-appropriate command key", () => {
    expect(chatSearchShortcutForPlatform("MacIntel")).toBe("⌘K");
    expect(chatSearchShortcutForPlatform("Win32")).toBe("Ctrl K");
    expect(
      isChatSearchShortcut(
        { key: "k", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false },
        "MacIntel",
      ),
    ).toBe(true);
    expect(
      isChatSearchShortcut(
        { key: "K", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
        "Win32",
      ),
    ).toBe(true);
    expect(
      isChatSearchShortcut(
        { key: "k", metaKey: false, ctrlKey: true, altKey: false, shiftKey: true },
        "Win32",
      ),
    ).toBe(false);
  });

  it("opens and closes the dialog with Ctrl+K", async () => {
    const fetchSpy = mockSessionSearch([]);
    renderSearch();
    expect(fetchSpy).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const input = await screen.findByRole("combobox", { name: "Search pages, apps, and chats" });
    expect(screen.getByRole("dialog", { name: "Search pages, apps, and chats" })).toBeTruthy();
    expect(document.activeElement).toBe(input);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy).toHaveBeenCalledWith("/api/apps", expect.any(Object));

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    await waitFor(() =>
      expect(screen.queryByRole("combobox", { name: "Search pages, apps, and chats" })).toBeNull(),
    );
  });
});

describe("matchRanges", () => {
  it("maps accent-folded matches back to original string offsets", () => {
    expect(matchRanges("Launch résumé", ["resume"])).toEqual([{ start: 7, end: 13 }]);
    expect(matchRanges("Roadmap review", ["road"])).toEqual([{ start: 0, end: 4 }]);
    expect(matchRanges("Roadmap review", ["missing"])).toEqual([]);
    expect(matchRanges("", ["road"])).toEqual([]);
    expect(matchRanges("Roadmap", [])).toEqual([]);
  });

  it("merges overlapping and adjacent term ranges", () => {
    expect(matchRanges("alpha beta", ["alpha", "pha be"])).toEqual([{ start: 0, end: 8 }]);
    expect(matchRanges("one two one", ["one"])).toEqual([
      { start: 0, end: 3 },
      { start: 8, end: 11 },
    ]);
  });
});

describe("ChatSearchDialog", () => {
  it("names the loading status while chats are fetched", () => {
    rs.spyOn(globalThis, "fetch").mockImplementation(() => new Promise(() => {}));

    renderSearch("/chat", true);

    expect(screen.getByRole("status", { name: "Loading chats…" })).toBeTruthy();
  });

  it("exposes one live status while message results are loading", async () => {
    const titled = chatSession("titled", "Roadmap review", "work/rome");
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/chat/sessions?status=all") return Response.json([titled]);
      if (url.startsWith("/api/chat/sessions/search?q=")) return new Promise(() => {});
      if (url === "/api/apps") return Response.json({ apps: [] });
      return Response.json({}, { status: 404 });
    }) as typeof fetch);
    const user = userEvent.setup();
    renderSearch("/chat", true);

    await user.type(
      await screen.findByRole("combobox", { name: "Search pages, apps, and chats" }),
      "roadmap",
    );
    expect(
      await screen.findByRole("status", { name: "Searching pages, apps, and chats…" }),
    ).toBeTruthy();
    expect(screen.getAllByRole("status")).toHaveLength(1);
  });

  it("searches titles and project paths across active and archived chats", async () => {
    const fetchSpy = mockSessionSearch([
      chatSession("current", "Roadmap review", "work/rome", {
        activityAt: "2026-07-15T10:00:00.000Z",
      }),
      chatSession("archived", "Launch résumé", "clients/acme", {
        archivedAt: "2026-07-15T09:00:00.000Z",
      }),
    ]);
    const user = userEvent.setup();

    renderSearch("/chat/current", true);

    const input = await screen.findByRole("combobox", { name: "Search pages, apps, and chats" });
    expect(fetchSpy).toHaveBeenCalledWith(
      "/api/chat/sessions?status=all",
      expect.objectContaining({ credentials: "include" }),
    );
    expect(await screen.findByText("Current")).toBeTruthy();

    await user.type(input, "clients acme");

    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(1);
    expect(within(options[0]).getByText("Launch résumé")).toBeTruthy();
    expect(within(options[0]).getByText("Archived")).toBeTruthy();
    expect(screen.getByText("1 result")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Clear search" }));
    expect(screen.getByText("Recent chats")).toBeTruthy();
    expect(screen.getAllByRole("option")).toHaveLength(2);

    await user.type(input, "resume");
    expect(screen.getAllByRole("option")).toHaveLength(1);
    const option = screen.getAllByRole("option")[0];
    expect(option.textContent).toContain("Launch résumé");
    const marks = Array.from(option.querySelectorAll("mark")).map((mark) => mark.textContent);
    expect(marks).toEqual(["résumé"]);
  });

  it("highlights every matched term and shows the chat's activity time", async () => {
    mockSessionSearch([
      chatSession("archived", "Launch résumé", "clients/acme", {
        activityAt: "2026-07-15T09:00:00.000Z",
      }),
      chatSession("other", "Other chat", "work/rome", {
        activityAt: "2026-07-14T09:00:00.000Z",
      }),
    ]);
    const user = userEvent.setup();
    renderSearch("/chat", true);

    const input = await screen.findByRole("combobox", { name: "Search pages, apps, and chats" });
    const option = (await screen.findAllByRole("option"))[0];
    expect(
      within(option).getByText(formatMessageTimestamp("2026-07-15T09:00:00.000Z")),
    ).toBeTruthy();
    expect(option.querySelector("mark")).toBeNull();

    await user.type(input, "clients acme");
    const marks = Array.from(
      screen.getAllByRole("option")[0].querySelectorAll("mark"),
      (mark) => mark.textContent,
    );
    expect(marks).toEqual(["clients", "acme"]);
  });

  it("moves through results with arrows and opens the selected chat", async () => {
    mockSessionSearch([
      chatSession("first", "First chat", "alpha", {
        activityAt: "2026-07-15T11:00:00.000Z",
      }),
      chatSession("second", "Second chat", "beta", {
        activityAt: "2026-07-15T10:00:00.000Z",
      }),
    ]);
    renderSearch("/settings?hideSidebar=1", true);

    const input = await screen.findByRole("combobox", { name: "Search pages, apps, and chats" });
    const options = await screen.findAllByRole("option");
    expect(options[0].getAttribute("aria-selected")).toBe("true");

    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(options[1].getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() =>
      expect(screen.getByTestId("location").textContent).toBe("/chat/second?hideSidebar=1"),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows a focused no-results state with the listbox its combobox points at still mounted", async () => {
    mockSessionSearch([chatSession("one", "Planning", "rome")]);
    const user = userEvent.setup();
    renderSearch("/chat", true);

    const input = await screen.findByRole("combobox", { name: "Search pages, apps, and chats" });
    await user.type(input, "missing");

    // The no-results state waits for the debounced message search to settle.
    expect(await screen.findByText("No pages, apps, or chats found")).toBeTruthy();
    expect(
      screen.getByText(
        "Try another page or app name, app id, chat title, project, or message text.",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("option")).toBeNull();

    // cmdk's input emits aria-controls unconditionally, so rendering the empty
    // state instead of the list would leave the combobox pointing at nothing.
    const controls = input.getAttribute("aria-controls");
    expect(controls).toBeTruthy();
    expect(document.getElementById(controls as string)).not.toBeNull();
  });

  it("surfaces message-content matches with role-labelled snippets", async () => {
    const titled = chatSession("titled", "Roadmap review", "work/rome");
    const contentOnly = chatSession("content-only", "Random notes", "work/rome");
    mockSessionSearch(
      [titled, contentOnly],
      [
        {
          session: contentOnly,
          message: {
            id: "m1",
            role: "assistant",
            snippet: "…the roadmap milestones are locked…",
            createdAt: "2026-07-14T10:00:00.000Z",
          },
        },
      ],
    );
    const user = userEvent.setup();
    renderSearch("/chat", true);

    const input = await screen.findByRole("combobox", { name: "Search pages, apps, and chats" });
    await user.type(input, "roadmap");

    // Title match shows immediately; the content match lands after the debounce.
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(2));
    expect(screen.getByText("2 results")).toBeTruthy();

    const options = screen.getAllByRole("option");
    expect(options[0].textContent).toContain("Roadmap review");
    expect(options[1].textContent).toContain("Random notes");
    expect(options[1].textContent).toContain("Assistant:");
    const snippetMarks = Array.from(
      options[1].querySelectorAll("mark"),
      (mark) => mark.textContent,
    );
    expect(snippetMarks).toContain("roadmap");
  });

  it("says what kind of chat each row is, and whether a task is done", async () => {
    mockSessionSearch(
      [
        chatSession("main", "Rome", "default", { agentName: "core:concierge", kind: "main" }),
        chatSession("topic", "Trip planning", "default", {
          agentName: "core:concierge",
          kind: "topic",
        }),
        chatSession("app-chat", "Plan the week", "default", {
          agentName: "core:concierge",
          kind: "topic",
          appId: "calendar",
        }),
        chatSession("task-done", "Book flights", "default", {
          triggerKind: "concierge",
          kind: "task",
        }),
        chatSession("task-active", "Find a hotel", "default", {
          triggerKind: "concierge",
          kind: "task",
        }),
        chatSession("common", "Notes", "default"),
      ],
      [],
      [installedApp("calendar", "Calendar")],
      [
        { id: "task-done", name: "Book flights", status: "ended", endReason: "done" },
        { id: "task-active", name: "Find a hotel", status: "active", endReason: null },
      ],
    );
    renderSearch("/chat", true, "chat_and_agent", { mainChatId: "main" });

    const row = async (name: string) =>
      (await screen.findAllByRole("option")).find((option) =>
        option.textContent?.includes(name),
      ) as HTMLElement;
    expect((await row("Rome")).textContent).toContain("Main chat");
    expect((await row("Trip planning")).textContent).toContain("Topic");
    await waitFor(async () =>
      expect((await row("Plan the week")).textContent).toContain("Calendar chat"),
    );
    await waitFor(async () => {
      expect((await row("Book flights")).textContent).toContain("TaskDone");
      expect((await row("Find a hotel")).textContent).toContain("TaskActive");
    });
    // A common chat has no kind to name, and one project is not worth a line.
    const notes = await row("Notes");
    expect(notes.querySelector("[data-chat-kind]")).toBeNull();
    for (const option of screen.getAllByRole("option")) {
      expect(option.textContent).not.toContain("default");
    }
  });

  it("shows each chat's project when chats are in more than one", async () => {
    mockSessionSearch([
      chatSession("first", "First chat", "alpha"),
      chatSession("second", "Second chat", "beta"),
    ]);
    renderSearch("/chat", true);

    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual([
      expect.stringContaining("alpha"),
      expect.stringContaining("beta"),
    ]);
  });

  it("opens a message match on the message it matched", async () => {
    const titled = chatSession("titled", "Roadmap review", "work/rome");
    const contentOnly = chatSession("content-only", "Random notes", "work/rome");
    mockSessionSearch(
      [titled, contentOnly],
      [
        {
          session: contentOnly,
          message: {
            id: "m1",
            role: "user",
            snippet: "the **roadmap** is set",
            createdAt: "2026-07-14T10:00:00.000Z",
          },
        },
      ],
    );
    const user = userEvent.setup();
    renderSearch("/chat", true);

    const input = await screen.findByRole("combobox", { name: "Search pages, apps, and chats" });
    await user.type(input, "roadmap");
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(2));
    const match = screen.getAllByRole("option")[1];
    expect(match.textContent).toContain("You: the roadmap is set");

    await user.click(match);
    expect(screen.getByTestId("location").textContent).toBe("/chat/content-only");
    expect(JSON.parse(screen.getByTestId("location-state").textContent ?? "null")).toEqual({
      searchJump: { sessionId: "content-only", messageId: "m1" },
    });
  });

  it("opens a chat only its name matched as the chat, not on its latest message", async () => {
    const chat = chatSession("named", "Roadmap review", "work/rome");
    mockSessionSearch(
      [chat],
      [
        {
          session: chat,
          message: {
            id: "latest",
            role: "assistant",
            snippet: "the dates are set",
            createdAt: "2026-07-14T10:00:00.000Z",
            matched: "name",
          },
        },
      ],
    );
    const user = userEvent.setup();
    renderSearch("/chat", true);

    const input = await screen.findByRole("combobox", { name: "Search pages, apps, and chats" });
    await user.type(input, "roadmap");
    await waitFor(() => expect(screen.getAllByRole("option")[0].textContent).toContain("dates"));
    await user.click(screen.getAllByRole("option")[0]);

    expect(screen.getByTestId("location").textContent).toBe("/chat/named");
    expect(screen.getByTestId("location-state").textContent).toBe("null");
  });

  it("opens a notification match as the chat, which has no place in the transcript to land on", async () => {
    const chat = chatSession("noticed", "Random notes", "work/rome");
    mockSessionSearch(
      [chat],
      [
        {
          session: chat,
          message: {
            id: "n1",
            role: "notification",
            snippet: "the roadmap moved",
            createdAt: "2026-07-14T10:00:00.000Z",
          },
        },
      ],
    );
    const user = userEvent.setup();
    renderSearch("/chat", true);

    const input = await screen.findByRole("combobox", { name: "Search pages, apps, and chats" });
    await user.type(input, "roadmap");
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1));
    await user.click(screen.getAllByRole("option")[0]);

    expect(screen.getByTestId("location").textContent).toBe("/chat/noticed");
    expect(screen.getByTestId("location-state").textContent).toBe("null");
  });

  it("keeps apps out of the blank state, then groups them before matching chats", async () => {
    mockSessionSearch(
      [chatSession("road-chat", "Roadmap review", "work/rome")],
      [],
      [installedApp("road-app", "Roadmap")],
    );
    const user = userEvent.setup();
    renderSearch("/settings", true);

    const input = await screen.findByRole("combobox", { name: "Search pages, apps, and chats" });
    const recentOptions = await screen.findAllByRole("option");
    expect(recentOptions).toHaveLength(1);
    expect(recentOptions[0].textContent).toContain("Roadmap review");
    expect(screen.queryByRole("option", { name: "Roadmap" })).toBeNull();

    await user.type(input, "road");
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(2);
    expect(options[0].getAttribute("aria-label")).toBe("Roadmap");
    expect(options[1].textContent).toContain("Roadmap review");
    expect(screen.getByRole("group", { name: "Apps" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "Chats" })).toBeTruthy();

    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/apps/road-app"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("uses the page search icon treatment only for the two first-party apps", async () => {
    const ids = ["showcases", "skills"];
    mockSessionSearch(
      [],
      [],
      [
        ...ids.map((id) =>
          installedApp(id, `Icon ${id}`, { origin: "builtin", iconUrl: `/${id}.svg` }),
        ),
        installedApp("other-builtin", "Icon Other", {
          origin: "builtin",
          iconUrl: "/other.svg",
        }),
        installedApp("my-briefing", "Icon Custom", { iconUrl: "/custom.svg" }),
      ],
    );
    renderSearch("/chat", true);
    const input = await screen.findByRole("combobox");
    const user = userEvent.setup();
    await user.type(input, "memory");
    const pageIcon = (
      await screen.findByRole("option", { name: "Memory", exact: true })
    ).querySelector("svg")?.parentElement;
    expect(pageIcon).toBeTruthy();
    await user.clear(input);
    await user.type(input, "icon");
    for (const id of ids) {
      const row = await screen.findByRole("option", { name: `Icon ${id}`, exact: true });
      expect(row.querySelector("svg")?.parentElement?.className).toBe(pageIcon?.className);
      expect(row.querySelector("svg")?.getAttribute("class")).toContain("size-4");
      expect(row.querySelector("img")).toBeNull();
    }
    for (const [name, src] of [
      ["Icon Other", "/other.svg"],
      ["Icon Custom", "/custom.svg"],
    ]) {
      expect(
        (await screen.findByRole("option", { name, exact: true }))
          .querySelector("img")
          ?.getAttribute("src"),
      ).toBe(src);
    }
  });

  it("ranks openable app matches and excludes apps that cannot be opened", async () => {
    mockSessionSearch(
      [],
      [],
      [
        installedApp("exact", "Notes", { origin: "builtin", iconUrl: "/notes.svg" }),
        installedApp("prefix", "Notes Hub", { origin: "appstore" }),
        installedApp("contains", "My Notes"),
        installedApp("notes-tool", "Writer"),
        installedApp("disabled", "Notes Disabled", {
          status: "disabled",
          isEnabled: false,
        }),
        installedApp("failed", "Notes Failed", { status: "failed" }),
        installedApp("installing", "Notes Installing", { phase: "installing" }),
        installedApp("backend", "Notes Backend", {
          hasFrontend: false,
          href: null,
          fullHref: null,
        }),
        // An app off the launcher opens fine but is not a destination.
        installedApp("notes-hidden", "Notes Hidden", { isInLauncher: false }),
      ],
    );
    const user = userEvent.setup();
    renderSearch("/chat", true);

    await user.type(
      await screen.findByRole("combobox", { name: "Search pages, apps, and chats" }),
      "notes",
    );
    const options = screen.getAllByRole("option");
    expect(options.map((option) => option.getAttribute("aria-label"))).toEqual([
      "Notes",
      "Notes Hub",
      "My Notes",
      "Writer",
    ]);
    const icon = options[0].querySelector("img");
    expect(icon?.getAttribute("src")).toBe("/notes.svg");
    expect(icon?.getAttribute("alt")).toBe("");
    expect(options[1].textContent).toContain("N");
  });

  it("preserves hidden-sidebar mode alongside an app's existing query string", async () => {
    mockSessionSearch(
      [],
      [],
      [installedApp("road", "Roadmap", { href: "/apps/road?view=compact" })],
    );
    const user = userEvent.setup();
    renderSearch("/settings?hideSidebar=1", true);

    await user.type(
      await screen.findByRole("combobox", { name: "Search pages, apps, and chats" }),
      "road",
    );
    await user.click(await screen.findByRole("option", { name: "Roadmap" }));

    expect(screen.getByTestId("location").textContent).toBe(
      "/apps/road?view=compact&hideSidebar=1",
    );
  });

  it("finds Rome's own pages by label, id, or alias, and opens them", async () => {
    mockSessionSearch([chatSession("browse-chat", "Browser research", "rome")], [], []);
    const user = userEvent.setup();
    renderSearch("/chat", true);

    const input = await screen.findByRole("combobox", { name: "Search pages, apps, and chats" });
    // The blank state stays recent chats only.
    await screen.findByRole("option", { name: /Browser research/ });
    expect(screen.queryByRole("option", { name: "Browser" })).toBeNull();

    for (const query of ["projects", "sessions", "desktop"]) {
      await user.clear(input);
      await user.type(input, query);
      expect(await screen.findByText("Pages")).toBeTruthy();
    }
    expect(screen.getByRole("option", { name: "Browser" })).toBeTruthy();

    await user.clear(input);
    await user.type(input, "browser");
    const options = await screen.findAllByRole("option");
    expect(options[0].getAttribute("aria-label")).toBe("Browser");
    expect(screen.getByText("Pages")).toBeTruthy();
    expect(screen.getByRole("group", { name: "Chats" })).toBeTruthy();

    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/desktop"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("offers New chat once the query names it, and opens a blank chat", async () => {
    mockSessionSearch([chatSession("news-chat", "News digest", "rome")], [], []);
    const user = userEvent.setup();
    renderSearch("/message", true);

    const input = await screen.findByRole("combobox", { name: "Search pages, apps, and chats" });
    await screen.findByRole("option", { name: /News digest/ });
    // The blank state stays recent chats only.
    expect(screen.queryByRole("option", { name: "New chat" })).toBeNull();

    await user.type(input, "new");
    const options = await screen.findAllByRole("option");
    expect(options[0].getAttribute("aria-label")).toBe("New chat");
    expect(screen.getByText("Pages")).toBeTruthy();

    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/chat"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("offers no New chat on a Rome with Agent only", async () => {
    mockSessionSearch([chatSession("news-chat", "News digest", "rome")], [], []);
    const user = userEvent.setup();
    renderSearch("/message", true, "agent_only");

    const input = await screen.findByRole("combobox", { name: "Search pages, apps, and chats" });
    await screen.findByRole("option", { name: /News digest/ });
    await user.type(input, "new");
    await waitFor(() => expect(input.getAttribute("value") ?? "").toBe("new"));
    await screen.findByRole("option", { name: /News digest/ });
    expect(screen.queryByRole("option", { name: "New chat" })).toBeNull();
  });

  it("lists pages before apps and moves between them with the keyboard", async () => {
    mockSessionSearch([], [], [installedApp("settings-sync", "Settings Sync")]);
    const user = userEvent.setup();
    renderSearch("/chat", true);

    const input = await screen.findByRole("combobox", { name: "Search pages, apps, and chats" });
    await user.type(input, "settings");
    await screen.findByRole("option", { name: "Settings Sync" });
    expect(
      screen.getAllByRole("option").map((option) => option.getAttribute("aria-label")),
    ).toEqual(["Settings", "Settings Sync"]);

    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(screen.getByTestId("location").textContent).toBe("/apps/settings-sync"),
    );
  });

  it("matches translated page labels and keeps the English alias", async () => {
    await i18n.changeLanguage("zh-CN");
    try {
      mockSessionSearch([], [], []);
      const user = userEvent.setup();
      renderSearch("/chat", true);

      const input = await screen.findByRole("combobox", { name: "搜索页面、应用和对话" });
      await user.type(input, "浏览器");
      expect(await screen.findByRole("option", { name: "浏览器" })).toBeTruthy();
      expect(screen.getByText("页面")).toBeTruthy();

      await user.clear(input);
      await user.type(input, "browser");
      expect(await screen.findByRole("option", { name: "浏览器" })).toBeTruthy();
    } finally {
      await i18n.changeLanguage("en");
    }
  });

  it("keeps hidden-sidebar mode when opening a page", async () => {
    mockSessionSearch([], [], []);
    const user = userEvent.setup();
    renderSearch("/settings?hideSidebar=1", true);

    await user.type(
      await screen.findByRole("combobox", { name: "Search pages, apps, and chats" }),
      "projects",
    );
    await user.click(await screen.findByRole("option", { name: "Projects" }));
    expect(screen.getByTestId("location").textContent).toBe("/projects?hideSidebar=1");
  });

  it("keeps app matches usable when chats fail", async () => {
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/chat/sessions?status=all") throw new Error("chat offline");
      if (url.startsWith("/api/chat/sessions/search?q=")) return Response.json([]);
      if (url === "/api/apps") return Response.json({ apps: [installedApp("road", "Roadmap")] });
      return Response.json({}, { status: 404 });
    }) as typeof fetch);
    const user = userEvent.setup();
    renderSearch("/chat", true);

    expect(await screen.findByText("Chats couldn't be loaded")).toBeTruthy();
    const input = screen.getByRole("combobox", { name: "Search pages, apps, and chats" });
    await user.type(input, "road");
    expect(await screen.findByRole("option", { name: "Roadmap" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry loading chats" })).toBeTruthy();
  });

  it("keeps chat matches usable while apps load", async () => {
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/chat/sessions?status=all") {
        return Response.json([chatSession("road", "Roadmap review", "work/rome")]);
      }
      if (url.startsWith("/api/chat/sessions/search?q=")) return Response.json([]);
      if (url === "/api/apps") return new Promise(() => {});
      return Response.json({}, { status: 404 });
    }) as typeof fetch);
    const user = userEvent.setup();
    renderSearch("/chat", true);

    await user.type(
      await screen.findByRole("combobox", { name: "Search pages, apps, and chats" }),
      "road",
    );
    expect((await screen.findAllByRole("option"))[0].textContent).toContain("Roadmap review");
    expect(screen.getByRole("status", { name: "Searching pages, apps, and chats…" })).toBeTruthy();
    expect(screen.queryByText("No pages, apps, or chats found")).toBeNull();
  });

  it("retries an app failure without clearing the query or hiding chat matches", async () => {
    let appCalls = 0;
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/chat/sessions?status=all") {
        return Response.json([chatSession("beta-chat", "Beta plan", "work")]);
      }
      if (url.startsWith("/api/chat/sessions/search?q=")) return Response.json([]);
      if (url === "/api/apps") {
        appCalls += 1;
        if (appCalls === 1) throw new Error("app offline");
        return Response.json({ apps: [installedApp("beta-app", "Beta App")] });
      }
      return Response.json({}, { status: 404 });
    }) as typeof fetch);
    const user = userEvent.setup();
    renderSearch("/chat", true);

    const input = await screen.findByRole("combobox", { name: "Search pages, apps, and chats" });
    await user.type(input, "beta");
    expect((await screen.findAllByRole("option"))[0].textContent).toContain("Beta plan");
    await user.click(await screen.findByRole("button", { name: "Retry loading apps" }));

    expect(await screen.findByRole("option", { name: "Beta App" })).toBeTruthy();
    expect((input as HTMLInputElement).value).toBe("beta");
    expect(appCalls).toBe(2);
  });

  it("lists task chats apart from the chats, and a tab shows one kind", async () => {
    const task = (index: number) =>
      chatSession(`task-${index}`, `Concierge task ${index}`, "default", {
        triggerKind: "concierge",
        kind: "task",
        activityAt: `2026-07-14T1${index}:00:00.000Z`,
      });
    mockSessionSearch(
      [task(1), task(2), task(3), task(4), task(5)],
      [
        {
          // Only its words match, so it is listed after the title matches.
          session: chatSession("topic", "Speed", "default", {
            agentName: "core:concierge",
            kind: "topic",
          }),
          message: {
            id: "m-1",
            role: "assistant",
            snippet: "The concierge reads the whole history",
            createdAt: "2026-07-14T09:00:00.000Z",
            matched: "line",
          },
        },
      ],
      [installedApp("concierge-notes", "Concierge Notes")],
    );
    const user = userEvent.setup();
    renderSearch("/chat", true);

    const input = await screen.findByRole("combobox", { name: "Search pages, apps, and chats" });
    await user.type(input, "concierge");

    const tabs = await screen.findByRole("radiogroup", { name: "Show results of one kind" });
    await waitFor(() =>
      expect(within(tabs).getByRole("radio", { name: "All 7" }).getAttribute("aria-checked")).toBe(
        "true",
      ),
    );
    const chats = screen.getByRole("group", { name: "Chats" });
    expect(within(chats).getByRole("option").textContent).toContain("Speed");
    // All shows the latest few tasks, after the chats, and a way to the rest.
    const tasks = screen.getByRole("group", { name: "Tasks" });
    expect(
      within(tasks)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual([
      expect.stringContaining("Concierge task 5"),
      expect.stringContaining("Concierge task 4"),
      expect.stringContaining("Concierge task 3"),
      "See all 5 tasks",
    ]);

    await user.click(within(tasks).getByRole("option", { name: "See all 5 tasks" }));
    expect(within(tabs).getByRole("radio", { name: "Tasks 5" }).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(
      within(screen.getByRole("group", { name: "Tasks" })).getAllByRole("option"),
    ).toHaveLength(5);
    expect(screen.queryByRole("group", { name: "Chats" })).toBeNull();
    expect(screen.queryByRole("group", { name: "Apps" })).toBeNull();

    await user.click(within(tabs).getByRole("radio", { name: "Apps 1" }));
    expect(screen.getByRole("option", { name: "Concierge Notes" })).toBeTruthy();
    expect(screen.queryByRole("group", { name: "Tasks" })).toBeNull();
    // A mouse pick hands the keys back to the field.
    expect(document.activeElement).toBe(input);

    // The tab stays as the query changes, and says when only others have results.
    await user.clear(input);
    await user.type(input, "concierge task");
    expect(await screen.findByText("Nothing of this kind found")).toBeTruthy();

    // A new opening starts on All.
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Open search" }));
    await user.type(
      await screen.findByRole("combobox", { name: "Search pages, apps, and chats" }),
      "concierge",
    );
    const reopened = await screen.findByRole("radiogroup", { name: "Show results of one kind" });
    expect(within(reopened).getByRole("radio", { name: /^All/ }).getAttribute("aria-checked")).toBe(
      "true",
    );
  });

  it("shows the latest message the server gives a chat only its title matched", async () => {
    const ferry = chatSession("ferry", "Ferry plans", "default");
    mockSessionSearch(
      [ferry],
      [
        {
          session: ferry,
          message: {
            id: "m-9",
            role: "assistant",
            snippet: "Booked the 9am crossing",
            createdAt: "2026-07-14T09:00:00.000Z",
            matched: "name",
          },
        },
      ],
    );
    const user = userEvent.setup();
    renderSearch("/chat", true);

    await user.type(
      await screen.findByRole("combobox", { name: "Search pages, apps, and chats" }),
      "ferry",
    );

    await waitFor(() =>
      expect(screen.getByRole("option", { name: /Ferry plans/ }).textContent).toContain(
        "Booked the 9am crossing",
      ),
    );
    expect(screen.getAllByRole("option")).toHaveLength(1);
  });

  it("retries a failed request without clearing the query", async () => {
    let sessionListCalls = 0;
    const fetchSpy = rs.spyOn(globalThis, "fetch").mockImplementation((async (
      input: RequestInfo | URL,
    ) => {
      const url = String(input);
      if (url === "/api/chat/sessions?status=all") {
        sessionListCalls += 1;
        if (sessionListCalls === 1) throw new Error("offline");
        return Response.json([chatSession("beta", "Beta plan", "work")]);
      }
      if (url.startsWith("/api/chat/sessions/search?q=")) {
        return Response.json([]);
      }
      if (url === "/api/apps") return Response.json({ apps: [] });
      return Response.json({}, { status: 404 });
    }) as typeof fetch);
    const user = userEvent.setup();
    renderSearch("/chat", true);

    expect(await screen.findByText("Chats couldn't be loaded")).toBeTruthy();
    const input = screen.getByRole("combobox", { name: "Search pages, apps, and chats" });
    await user.type(input, "beta");
    await user.click(screen.getByRole("button", { name: "Retry loading chats" }));

    const [retried] = await screen.findAllByRole("option");
    expect(retried.textContent).toContain("Beta plan");
    expect((input as HTMLInputElement).value).toBe("beta");
    expect(fetchSpy).toHaveBeenCalled();
    expect(sessionListCalls).toBe(2);
  });

  it("retries from the keyboard when Try again has focus", async () => {
    // The retry button sits inside <Command>, whose root cancels Enter's
    // native action to drive list selection. Enter must still reach the
    // button rather than being swallowed by the command root.
    let sessionListCalls = 0;
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/chat/sessions?status=all") {
        sessionListCalls += 1;
        if (sessionListCalls === 1) throw new Error("offline");
        return Response.json([chatSession("beta", "Beta plan", "work")]);
      }
      if (url.startsWith("/api/chat/sessions/search?q=")) {
        return Response.json([]);
      }
      if (url === "/api/apps") return Response.json({ apps: [] });
      return Response.json({}, { status: 404 });
    }) as typeof fetch);
    const user = userEvent.setup();
    renderSearch("/chat", true);

    expect(await screen.findByText("Chats couldn't be loaded")).toBeTruthy();
    screen.getByRole("button", { name: "Try again" }).focus();
    await user.keyboard("{Enter}");

    const [retried] = await screen.findAllByRole("option");
    expect(retried.textContent).toContain("Beta plan");
    expect(sessionListCalls).toBe(2);
  });
});

const AGENT_CATALOG: AgentCatalogGroup[] = [
  {
    ownerId: "core",
    ownerType: "core",
    label: "Rome",
    description: "",
    iconUrl: null,
    agents: [{ name: "main", localName: "main", description: "The main agent" }],
  },
  {
    ownerId: "research",
    ownerType: "app",
    label: "Research",
    description: "",
    iconUrl: null,
    agents: [
      { name: "research:explorer", localName: "explorer", description: "Explores sources" },
      { name: "research:writer", localName: "writer", description: "Writes reports" },
    ],
  },
];

interface AgentFetchOptions {
  turnResponses?: Array<Response | Promise<Response>>;
  agentResponses?: Response[];
}

function mockAgentMessaging({ turnResponses = [], agentResponses = [] }: AgentFetchOptions = {}) {
  const pendingTurns = [...turnResponses];
  const pendingAgents = [...agentResponses];
  const requests: Array<{ url: string; method: string; body: unknown }> = [];
  const spy = rs.spyOn(globalThis, "fetch").mockImplementation((async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (method === "POST") {
      const body =
        init?.body instanceof FormData
          ? Object.fromEntries(init.body.entries())
          : JSON.parse(String(init?.body ?? "{}"));
      requests.push({ url, method, body });
    }
    if (url === "/api/chat/sessions?status=all") return Response.json([]);
    if (url.startsWith("/api/chat/sessions/search?q=")) return Response.json([]);
    if (url === "/api/apps") return Response.json({ apps: [] });
    if (url === "/api/chat/agents") return pendingAgents.shift() ?? Response.json(AGENT_CATALOG);
    if (url === "/api/chat/sessions" && method === "POST") {
      return Response.json(chatSession("new-chat", "New Chat", "default"));
    }
    if (url === "/api/chat/sessions/new-chat/turns" && method === "POST") {
      return pendingTurns.shift() ?? Response.json({ turnId: "turn-1", status: "running" });
    }
    return Response.json({}, { status: 404 });
  }) as typeof fetch);
  return { spy, requests };
}

describe("plainSnippet", () => {
  it("takes out the Markdown marks a bubble draws as formatting", () => {
    expect(plainSnippet("the **roadmap** is `locked` and ~~late~~")).toBe(
      "the roadmap is locked and late",
    );
    expect(plainSnippet("see [the plan](https://example.com/plan) and *this*")).toBe(
      "see the plan and this",
    );
    expect(plainSnippet("…## Next steps\n- ship it\n> quoted\n2. then rest")).toBe(
      "…Next steps ship it quoted then rest",
    );
  });

  it("drops a bold mark whose pair the snippet cut off", () => {
    expect(plainSnippet("…roadmap** is set")).toBe("…roadmap is set");
    expect(plainSnippet("the plan is **almost…")).toBe("the plan is almost…");
  });

  it("takes out bold set right against Chinese, Japanese or Korean text", () => {
    expect(plainSnippet("中文**粗体**中文")).toBe("中文粗体中文");
    expect(plainSnippet("这是**重要**的。")).toBe("这是重要的。");
    expect(plainSnippet("日本語の**太字**です")).toBe("日本語の太字です");
    expect(plainSnippet("한국어**굵게**입니다")).toBe("한국어굵게입니다");
    expect(plainSnippet("中文*斜体*中文")).toBe("中文斜体中文");
  });

  it("takes out a pair of marks whole or leaves it whole", () => {
    expect(plainSnippet("word**bold**")).toBe("word**bold**");
  });

  it("keeps marks that are not formatting, and inline code as written", () => {
    expect(plainSnippet("call read_chat_messages now")).toBe("call read_chat_messages now");
    expect(plainSnippet("2 * 3 = 6")).toBe("2 * 3 = 6");
    expect(plainSnippet("x = 2**10")).toBe("x = 2**10");
    expect(plainSnippet("match src/**/*.ts")).toBe("match src/**/*.ts");
    expect(plainSnippet("edit `__init__.py` and **`pr#12`**")).toBe("edit __init__.py and pr#12");
    expect(plainSnippet("**粗体**，然后 ***both*** and **bold _italic_**")).toBe(
      "粗体，然后 both and bold italic",
    );
  });
});

describe("agentMentionQuery", () => {
  it("reads a lone leading @ token as an agent filter", () => {
    expect(agentMentionQuery("@")).toBe("");
    expect(agentMentionQuery("@expl")).toBe("expl");
    expect(agentMentionQuery("  @research/writer")).toBe("research/writer");
  });

  it("leaves any other query to search", () => {
    expect(agentMentionQuery("")).toBeNull();
    expect(agentMentionQuery("@expl hello")).toBeNull();
    expect(agentMentionQuery("mail me@example.com")).toBeNull();
  });
});

describe("ChatSearchDialog agent messaging", () => {
  it("offers matching agents after @ without searching chats", async () => {
    const { spy } = mockAgentMessaging();
    const user = userEvent.setup();
    renderSearch("/chat", true);

    await user.type(
      await screen.findByRole("combobox", { name: "Search pages, apps, and chats" }),
      "@expl",
    );

    const list = await screen.findByRole("listbox", { name: "Agents" });
    await waitFor(() =>
      expect(
        within(list)
          .getAllByRole("option")
          .map((option) => option.textContent),
      ).toEqual(["ExplorerExplores sources"]),
    );
    expect(spy.mock.calls.some(([input]) => String(input).includes("/sessions/search"))).toBe(
      false,
    );
  });

  it("offers no agents after @ on a Rome with Agent only, and searches for the text", async () => {
    const { spy } = mockAgentMessaging();
    const user = userEvent.setup();
    renderSearch("/message", true, "agent_only");

    await user.type(
      await screen.findByRole("combobox", { name: "Search pages, apps, and chats" }),
      "@expl",
    );

    await waitFor(() =>
      expect(spy.mock.calls.some(([input]) => String(input).includes("/sessions/search"))).toBe(
        true,
      ),
    );
    expect(screen.queryByRole("listbox", { name: "Agents" })).toBeNull();
  });

  it("pins the picked agent, then starts a new chat with the typed message on Enter", async () => {
    const { requests } = mockAgentMessaging();
    const user = userEvent.setup();
    renderSearch("/chat?hideSidebar=1", true);

    await user.type(
      await screen.findByRole("combobox", { name: "Search pages, apps, and chats" }),
      "@writ",
    );
    await screen.findByRole("option", { name: "Writer" });
    await user.keyboard("{Enter}");

    const input = await screen.findByRole("combobox", { name: "Message Writer" });
    expect((input as HTMLInputElement).value).toBe("");
    expect(screen.getByText("Writer", { selector: "span" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove Writer" })).toBeTruthy();

    await user.type(input, "Draft the Q3 summary");
    expect(
      await screen.findByRole("option", { name: /Start a new chat with Writer/ }),
    ).toBeTruthy();
    await user.keyboard("{Enter}");

    await waitFor(() =>
      expect(screen.getByTestId("location").textContent).toBe("/chat/new-chat?hideSidebar=1"),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({
      url: "/api/chat/sessions",
      body: { name: "New chat", projectPath: "default", agentName: "research:writer" },
    });
    expect(requests[1]).toMatchObject({
      url: "/api/chat/sessions/new-chat/turns",
      body: { text: "Draft the Q3 summary" },
    });
  });

  it("sends nothing until the pinned agent has a message", async () => {
    const { requests } = mockAgentMessaging();
    const user = userEvent.setup();
    renderSearch("/chat", true);

    await user.type(
      await screen.findByRole("combobox", { name: "Search pages, apps, and chats" }),
      "@",
    );
    await user.click(await screen.findByRole("option", { name: "Main" }));
    const input = await screen.findByRole("combobox", { name: "Message Main" });
    expect(
      screen.getByText("Type a message, then press Enter to start a new chat with Main."),
    ).toBeTruthy();

    await user.type(input, "   {Enter}");
    expect(requests).toHaveLength(0);
    expect(screen.getByTestId("location").textContent).toBe("/chat");
  });

  it("unpins the agent on Backspace in an empty field", async () => {
    mockAgentMessaging();
    const user = userEvent.setup();
    renderSearch("/chat", true);

    await user.type(
      await screen.findByRole("combobox", { name: "Search pages, apps, and chats" }),
      "@expl",
    );
    await user.click(await screen.findByRole("option", { name: "Explorer" }));
    const input = await screen.findByRole("combobox", { name: "Message Explorer" });

    await user.type(input, "{Backspace}");

    expect(await screen.findByRole("combobox", { name: "Search pages, apps, and chats" })).toBe(
      input,
    );
    expect(screen.queryByRole("button", { name: "Remove Explorer" })).toBeNull();
  });

  it("keeps the draft after a failed send and retries into the same chat", async () => {
    const { requests } = mockAgentMessaging({
      turnResponses: [Response.json({ error: "Agent is busy" }, { status: 503 })],
    });
    const user = userEvent.setup();
    renderSearch("/chat", true);

    await user.type(
      await screen.findByRole("combobox", { name: "Search pages, apps, and chats" }),
      "@expl",
    );
    await user.click(await screen.findByRole("option", { name: "Explorer" }));
    const input = await screen.findByRole("combobox", { name: "Message Explorer" });
    await user.type(input, "Find sources{Enter}");

    expect((await screen.findByRole("alert")).textContent).toContain("Agent is busy");
    expect((input as HTMLInputElement).value).toBe("Find sources");
    expect(screen.getByTestId("location").textContent).toBe("/chat");

    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/chat/new-chat"));

    const sessionCreates = requests.filter((request) => request.url === "/api/chat/sessions");
    const turns = requests.filter((request) => request.url.endsWith("/turns"));
    expect(sessionCreates).toHaveLength(1);
    expect(turns).toHaveLength(2);
    // Same inputId, so a turn the server had accepted is not recorded twice.
    expect((turns[0].body as { inputId: string }).inputId).toBe(
      (turns[1].body as { inputId: string }).inputId,
    );
  });
});

describe("ChatSearchDialog agent message controls", () => {
  it("clears a failed send's error along with the text", async () => {
    mockAgentMessaging({
      turnResponses: [Response.json({ error: "Agent is busy" }, { status: 503 })],
    });
    const user = userEvent.setup();
    renderSearch("/chat", true);

    await user.type(
      await screen.findByRole("combobox", { name: "Search pages, apps, and chats" }),
      "@expl",
    );
    await user.click(await screen.findByRole("option", { name: "Explorer" }));
    await user.type(
      await screen.findByRole("combobox", { name: "Message Explorer" }),
      "Find sources{Enter}",
    );
    expect((await screen.findByRole("alert")).textContent).toContain("Agent is busy");

    await user.click(screen.getByRole("button", { name: "Clear search" }));

    expect(screen.queryByRole("alert")).toBeNull();
    expect(
      (screen.getByRole("combobox", { name: "Message Explorer" }) as HTMLInputElement).value,
    ).toBe("");
  });

  it("offers no chip remove control while a send is in flight", async () => {
    let finishTurn: (response: Response) => void = () => {};
    mockAgentMessaging({
      turnResponses: [
        new Promise<Response>((resolve) => {
          finishTurn = resolve;
        }),
      ],
    });
    const user = userEvent.setup();
    renderSearch("/chat", true);

    await user.type(
      await screen.findByRole("combobox", { name: "Search pages, apps, and chats" }),
      "@expl",
    );
    await user.click(await screen.findByRole("option", { name: "Explorer" }));
    await user.type(
      await screen.findByRole("combobox", { name: "Message Explorer" }),
      "Find sources{Enter}",
    );

    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Remove Explorer" })).toBeNull(),
    );

    finishTurn(Response.json({ error: "Agent is busy" }, { status: 503 }));
    expect(await screen.findByRole("button", { name: "Remove Explorer" })).toBeTruthy();
  });
});

describe("ChatSearchDialog agent messaging across openings", () => {
  it("offers Retry when the agent catalog fails with a server error", async () => {
    mockAgentMessaging({
      agentResponses: [Response.json({ error: "boom" }, { status: 500 })],
    });
    const user = userEvent.setup();
    renderSearch("/chat", true);

    await user.type(
      await screen.findByRole("combobox", { name: "Search pages, apps, and chats" }),
      "@",
    );

    expect((await screen.findByRole("alert")).textContent).toContain("Agents couldn't be loaded");
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("option", { name: "Explorer" })).toBeTruthy();
  });

  it("confirms a send that succeeds after the dialog closed, with a way to open the chat", async () => {
    let finishTurn: (response: Response) => void = () => {};
    const { requests } = mockAgentMessaging({
      turnResponses: [
        new Promise<Response>((resolve) => {
          finishTurn = resolve;
        }),
      ],
    });
    const toastSuccess = rs.spyOn(toast, "success").mockImplementation(() => "toast-id");
    const user = userEvent.setup();
    renderSearch("/chat", true);

    await user.type(
      await screen.findByRole("combobox", { name: "Search pages, apps, and chats" }),
      "@expl",
    );
    await user.click(await screen.findByRole("option", { name: "Explorer" }));
    await user.type(
      await screen.findByRole("combobox", { name: "Message Explorer" }),
      "Find sources{Enter}",
    );
    await waitFor(() => expect(requests.some((r) => r.url.endsWith("/turns"))).toBe(true));

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // The send outlives the dialog, and holds a newer Rome's reload off until it ends.
    expect(isReloadHeld()).toBe(true);
    finishTurn(Response.json({ turnId: "turn-1", status: "running" }));

    await waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(1));
    expect(isReloadHeld()).toBe(false);
    const [title, options] = toastSuccess.mock.calls[0] as [
      string,
      { description: string; action: { label: string; onClick: () => void } },
    ];
    expect(title).toBe("Message sent to Explorer");
    expect(options.description).toBe("Find sources");
    expect(options.action.label).toBe("Open");
    // Closing the dialog is not a request to navigate; only the action opens it.
    expect(screen.getByTestId("location").textContent).toBe("/chat");

    act(() => options.action.onClick());
    expect(screen.getByTestId("location").textContent).toBe("/chat/new-chat");
  });

  it("reports a send that fails after the dialog closed, and leaves the next opening unblocked", async () => {
    let failTurn: (response: Response) => void = () => {};
    const { requests } = mockAgentMessaging({
      turnResponses: [
        new Promise<Response>((resolve) => {
          failTurn = resolve;
        }),
      ],
    });
    const toastError = rs.spyOn(toast, "error").mockImplementation(() => "toast-id");
    const user = userEvent.setup();
    renderSearch("/chat", true);

    await user.type(
      await screen.findByRole("combobox", { name: "Search pages, apps, and chats" }),
      "@expl",
    );
    await user.click(await screen.findByRole("option", { name: "Explorer" }));
    await user.type(
      await screen.findByRole("combobox", { name: "Message Explorer" }),
      "Find sources{Enter}",
    );
    await waitFor(() => expect(requests.some((r) => r.url.endsWith("/turns"))).toBe(true));

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    failTurn(Response.json({ error: "Agent is busy" }, { status: 503 }));

    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(
        "Your message to Explorer wasn't sent: Agent is busy",
        {
          description: "Find sources",
        },
      ),
    );
    expect(screen.getByTestId("location").textContent).toBe("/chat");

    // The next opening sends a fresh chat instead of inheriting the stale
    // send's in-flight guard or its session.
    await user.click(screen.getByRole("button", { name: "Open search" }));
    await user.type(
      await screen.findByRole("combobox", { name: "Search pages, apps, and chats" }),
      "@writ",
    );
    await user.click(await screen.findByRole("option", { name: "Writer" }));
    await user.type(
      await screen.findByRole("combobox", { name: "Message Writer" }),
      "Draft it{Enter}",
    );
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/chat/new-chat"));
    expect(requests.filter((r) => r.url === "/api/chat/sessions")).toHaveLength(2);
    expect(toastError).toHaveBeenCalledTimes(1);
  });
});

describe("ChatSearchDialog agent catalog errors", () => {
  // Records all text React writes into the document, including text a later
  // render in the same act() replaces before an assertion could see it. React
  // reuses the panel's nodes across states, so an old error shows up as
  // rewritten text rather than as a new `role="alert"` element.
  function writtenText(): { stop: () => string[] } {
    const seen: string[] = [];
    const collect = (records: MutationRecord[]) => {
      for (const record of records) {
        if (record.type === "characterData") seen.push(record.target.textContent ?? "");
        for (const node of record.addedNodes) seen.push(node.textContent ?? "");
      }
    };
    const observer = new MutationObserver(collect);
    observer.observe(document.body, { childList: true, characterData: true, subtree: true });
    return {
      stop: () => {
        collect(observer.takeRecords());
        observer.disconnect();
        return seen;
      },
    };
  }

  it("does not render an old load error when @ is deleted and typed again", async () => {
    mockAgentMessaging({
      agentResponses: [Response.json({ error: "boom" }, { status: 500 })],
    });
    const user = userEvent.setup();
    renderSearch("/chat", true);

    const input = await screen.findByRole("combobox", { name: "Search pages, apps, and chats" });
    await user.type(input, "@");
    expect((await screen.findByRole("alert")).textContent).toContain("Agents couldn't be loaded");

    const watch = writtenText();
    await user.type(input, "{Backspace}@");

    expect(await screen.findByRole("option", { name: "Explorer" })).toBeTruthy();
    const written = watch.stop();
    expect(written.filter((text) => text.includes("Agents couldn't be loaded"))).toEqual([]);
    expect(written.some((text) => text.includes("Loading agents…"))).toBe(true);
  });
});

describe("ChatSearchDialog with many chats", () => {
  // Newest first: "Deploy report 0" is the most recent, "Deploy report 299" the oldest.
  const many = Array.from({ length: 300 }, (_, index) =>
    chatSession(`chat-${index}`, `Deploy report ${index}`, "work/rome", {
      activityAt: new Date(Date.UTC(2026, 6, 14, 10) - index * 60_000).toISOString(),
    }),
  );

  it("draws a capped list however many chats match, and narrowing still finds an old one", async () => {
    mockSessionSearch(many);
    const user = userEvent.setup();
    renderSearch("/chat", true);
    const input = await screen.findByRole("combobox", { name: "Search pages, apps, and chats" });

    await user.type(input, "deploy");
    expect(screen.getAllByRole("option")).toHaveLength(50);
    expect(
      screen
        .getAllByRole("option")
        .some((option) => option.textContent?.includes("Deploy report 299")),
    ).toBe(false);

    await user.clear(input);
    await user.type(input, "report 299");
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(1);
    expect(options[0].textContent).toContain("Deploy report 299");
  });

  it("does not format the timestamps of rows a keystroke leaves as they were", async () => {
    mockSessionSearch(many);
    const user = userEvent.setup();
    renderSearch("/chat", true);
    const input = await screen.findByRole("combobox", { name: "Search pages, apps, and chats" });
    await user.type(input, "deploy");
    expect(screen.getAllByRole("option")).toHaveLength(50);

    // Every chat still matches and ranks as before, so the same rows stay.
    formatted.count = 0;
    await user.type(input, " r");
    expect(screen.getAllByRole("option")).toHaveLength(50);
    expect(formatted.count).toBe(0);
  });

  it("keeps the list across closing and opening, refetching behind it", async () => {
    const fetchSpy = mockSessionSearch(many);
    const user = userEvent.setup();
    renderSearch("/chat", false);
    await user.click(screen.getByRole("button", { name: "Open search" }));
    await screen.findByRole("combobox", { name: "Search pages, apps, and chats" });
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(10));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("combobox")).toBeNull());

    await user.click(screen.getByRole("button", { name: "Open search" }));
    // The cached chats show at once, with no loading state in between.
    expect(screen.getAllByRole("option")).toHaveLength(10);
    await waitFor(() =>
      expect(
        fetchSpy.mock.calls.filter(([url]) => String(url) === "/api/chat/sessions?status=all"),
      ).toHaveLength(2),
    );
  });
});

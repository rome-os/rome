// @rstest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useEffect } from "react";
import { MemoryRouter } from "react-router-dom";
import type { ChatOutputDto } from "@rome/api-types/chat-outputs";
import { chatSessionTopicName, chatTasksTopicName } from "@rome/api-types/live-events";
import { TASK_LIST_CHANGED_EVENT } from "@rome/api-types/task-list";
import i18n from "@/i18n";
import { LiveEventsClientContext } from "@/hooks/use-live-events";
import { acceptLatestSocket, fakeSocketLiveEventsClient } from "@/test/fake-websocket";
import { ThemeProvider } from "@/hooks/use-theme";
import { LARGE_TEXT_FILE_BYTES, getProjectsAutoSavePolicy } from "@/lib/projects-autosave";
import {
  filterOf,
  OutputsPanel,
  outputTitle,
  pageHrefOf,
  outputTypeOf,
  fileKindOf,
  readPrefix,
} from "./OutputsPanel";
import { indexingRefetchOf, outputOfLink } from "./chat-outputs";
import { projectPathOf } from "./OutputEditor";
import { copyPathOf } from "./OutputActions";

const toast = rs.hoisted(() => ({ success: rs.fn(), error: rs.fn(), info: rs.fn() }));
rs.mock("sonner", () => ({ toast }));
// jsdom serves the page on localhost, which share links treat as unshareable.
const origin = rs.hoisted(() => ({ value: "https://rome.example" as string | null }));
rs.mock("@/lib/shareable-origin", () => ({ shareableOrigin: () => origin.value }));

// The editor is the Projects page's own browser; here it shows what it was
// asked to select and how, saves by itself or not, and holds the panel's exits
// until `canLeave` says they may go on.
const browser = { canLeave: true, mounts: 0, guardCalls: 0 };
rs.mock("@/components/file-browser-page", () => ({
  FileBrowserPage: ({
    apiBasePath,
    externalSelection,
    autoSave,
    leaveGuard,
    singleFile,
    embedded,
    logicalRootPath,
    fileHeader,
  }: {
    apiBasePath: string;
    externalSelection: { path: string; type: string } | null;
    autoSave?: unknown;
    leaveGuard?: { current: (() => Promise<boolean>) | null };
    singleFile?: boolean;
    embedded?: boolean;
    logicalRootPath: string;
    fileHeader?: (parts: { controls: ReactNode; actions: [] }) => ReactNode;
  }) => {
    // Mounts, not renders: a remount is what would drop the editor.
    useEffect(() => {
      browser.mounts += 1;
    }, []);
    // As the real browser does: filled while it is mounted, empty after.
    useEffect(() => {
      if (!leaveGuard) return;
      leaveGuard.current = async () => {
        browser.guardCalls += 1;
        return browser.canLeave;
      };
      return () => {
        leaveGuard.current = null;
      };
    }, [leaveGuard]);
    return (
      <>
        {/* The host's header, with the editor's own parts. */}
        {fileHeader?.({ controls: <button type="button">Save</button>, actions: [] })}
        <div
          data-testid="project-browser"
          data-api={apiBasePath}
          data-root={logicalRootPath}
          data-type={externalSelection?.type}
          data-autosave={autoSave === getProjectsAutoSavePolicy ? "projects" : "other"}
          data-single={singleFile ? "yes" : "no"}
          data-embedded={embedded ? "yes" : "no"}
        >
          {externalSelection?.path}
        </div>
      </>
    );
  },
}));

const HOUR = 3_600_000;
/** A moment earlier today, whatever the time the suite runs at: halfway since midnight. */
function earlierToday(): string {
  const now = Date.now();
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  return new Date(midnight + (now - midnight) / 2).toISOString();
}
let outputs: ChatOutputDto[];
let files: Record<string, string>;
let indexing: boolean;
let pushesChanges: boolean | undefined;
/** Set, the next list read answers what the list was as it was asked, once this settles. */
let holdNextList: Promise<void> | null;
/** What `/api/projects/resolve` answers for a logical path; anything else is missing. */
let resolved: Record<string, { editable?: boolean; size?: number; kind?: string }>;
/** The share requests sent, by output URL and body. */
let shareRequests: { url: string; body: unknown }[];
/** The share links revoked, by URL. */
let revoked: string[];

function output(id: string, extra: Partial<ChatOutputDto>): ChatOutputDto {
  return {
    id,
    kind: "written",
    name: `${id}.txt`,
    path: `/projects/demo/${extra.name ?? `${id}.txt`}`,
    link: `/projects/demo/${id}.txt`,
    mimeType: "text/plain",
    at: earlierToday(),
    turnId: null,
    messageId: null,
    missing: false,
    from: null,
    contentUrl: `/api/chat/sessions/chat-1/outputs/${id}/content`,
    ...extra,
  };
}

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

beforeEach(() => {
  files = {};
  outputs = [];
  indexing = false;
  pushesChanges = undefined;
  holdNextList = null;
  resolved = {};
  shareRequests = [];
  revoked = [];
  origin.value = "https://rome.example";
  browser.canLeave = true;
  browser.mounts = 0;
  browser.guardCalls = 0;
  rs.stubGlobal(
    "fetch",
    rs.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST" && url.endsWith("/share")) {
        const body = JSON.parse(String(init.body)) as { update: boolean };
        shareRequests.push({ url, body });
        return new Response(
          JSON.stringify({ id: "tok", url: "/share/tok", title: "x", updated: body.update }),
          { status: body.update ? 200 : 201, headers: { "content-type": "application/json" } },
        );
      }
      if (init?.method === "DELETE" && url.startsWith("/api/chat/shares/")) {
        revoked.push(url);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url === "/api/chat/sessions/chat-1/outputs") {
        const body = JSON.stringify({ outputs, indexing, pushesChanges });
        const hold = holdNextList;
        holdNextList = null;
        if (hold) await hold;
        return new Response(body, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.startsWith("/api/projects/resolve?path=")) {
        const path = decodeURIComponent(url.slice("/api/projects/resolve?path=".length));
        const found = resolved[path];
        return new Response(
          JSON.stringify(
            found
              ? {
                  type: "file",
                  path,
                  kind: "text",
                  mimeType: "text/plain",
                  editable: true,
                  size: 5,
                  assetUrl: null,
                  ...found,
                }
              : { type: "missing", path },
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const body = files[url];
      return body === undefined
        ? new Response("missing", { status: 404 })
        : new Response(body, { status: 200 });
    }),
  );
});

afterEach(() => {
  cleanup();
  rs.unstubAllGlobals();
});

/** The open file's header menu, opened. */
async function openHeaderMenu(user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> {
  await user.click(await screen.findByRole("button", { name: /^Actions for / }));
  return screen.findByRole("menu");
}

/** The names in the open menu, in order. */
function menuItems(menu: HTMLElement): string[] {
  return within(menu)
    .getAllByRole("menuitem")
    .map((item) => item.textContent ?? "");
}

function renderPanel(
  props: {
    selectedId?: string;
    taskChats?: boolean;
    onOpenTaskChat?: (id: string) => void;
    onNavigate?: () => void;
  } = {},
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  const view = render(
    <QueryClientProvider client={client}>
      <LiveEventsClientContext.Provider value={fakeSocketLiveEventsClient()}>
        <ThemeProvider>
          <MemoryRouter>
            <OutputsPanel chatId="chat-1" {...props} />
          </MemoryRouter>
        </ThemeProvider>
      </LiveEventsClientContext.Provider>
    </QueryClientProvider>,
  );
  return Object.assign(view, { client });
}

describe("OutputsPanel", () => {
  it("lists outputs as cards under Today and Earlier, with their total, type and source", async () => {
    outputs = [
      output("notes", { name: "trip-notes.md", mimeType: "text/markdown" }),
      output("budget", {
        name: "trip_budget.csv",
        mimeType: "text/csv",
        from: { chatId: "task-1", name: "Draft the report" },
      }),
      output("old", {
        name: "old-page.html",
        mimeType: "text/html",
        at: new Date(Date.now() - 3 * 24 * HOUR).toISOString(),
      }),
    ];
    renderPanel();
    const today = await screen.findByRole("list", { name: "Today" });
    // The tab or the sheet around the list names it: it has no heading of its own.
    expect(screen.queryByRole("heading", { name: /Outputs/ })).toBeNull();
    const rows = within(today).getAllByRole("listitem");
    // Each row opens its file, and its "…" holds what else it offers.
    expect(rows.map((row) => within(row).getAllByRole("button")[0].textContent)).toEqual([
      "Trip notes.md",
      "Trip budget.csv",
    ]);
    expect(rows[0].textContent).toContain("Document·Written");
    const chip = within(rows[1]).getByRole("link", { name: "from Draft the report" });
    expect(chip.getAttribute("href")).toBe("/chat/task-1");
    const earlier = screen.getByRole("list", { name: "Earlier" });
    expect(earlier.textContent).toContain("Page·Written");
  });

  it("aligns Today, Earlier, and indexing status to the 12px row inset in muted aux type", async () => {
    indexing = true;
    outputs = [
      output("notes", { name: "trip-notes.md", mimeType: "text/markdown" }),
      output("old", {
        name: "old-page.html",
        mimeType: "text/html",
        at: new Date(Date.now() - 3 * 24 * HOUR).toISOString(),
      }),
    ];
    renderPanel();
    await screen.findByRole("list", { name: "Today" });
    for (const label of ["Today", "Earlier"]) {
      const heading = screen.getByRole("heading", { level: 3, name: label });
      expect(heading.className).toContain("px-3");
      expect(heading.className).toContain("text-aux");
      expect(heading.className).toContain("text-muted-foreground");
      expect(heading.className).not.toContain("px-1");
      expect(heading.className).not.toContain("font-medium");
    }
    const status = screen.getByRole("status");
    expect(status.className).toContain("px-3");
    expect(status.className).not.toContain("px-1");
  });

  it("opens the task chat an output came from beside the chat where the host can", async () => {
    outputs = [
      output("budget", {
        name: "budget.csv",
        from: { chatId: "task-1", name: "Draft the report" },
      }),
    ];
    const onOpenTaskChat = rs.fn();
    const onNavigate = rs.fn();
    renderPanel({ onOpenTaskChat, onNavigate });
    const chip = await screen.findByRole("link", { name: "from Draft the report" });
    expect(chip.getAttribute("href")).toBe("/chat/task-1");
    // A right-click on the link is the link's, not the row's.
    fireEvent.contextMenu(chip);
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(chip);
    expect(onOpenTaskChat).toHaveBeenCalledWith("task-1", "Draft the report");
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("offers All, Files and Media, in that order, once the chat holds more than ten outputs", async () => {
    const user = userEvent.setup();
    outputs = [
      output("pic", { name: "pic.png", mimeType: "image/png", kind: "shown" }),
      output("clip", { name: "clip.mp4", mimeType: "video/mp4", fileKind: "video" }),
      output("song", { name: "song.mp3", mimeType: "audio/mpeg" }),
      output("sheet", { name: "sheet.xlsx", mimeType: null }),
      output("page", { name: "page.html", mimeType: "text/html" }),
      ...Array.from({ length: 6 }, (_, i) => output(`note-${i}`, { name: `note-${i}.md` })),
    ];
    renderPanel();
    await screen.findByRole("list", { name: "Today" });
    expect(screen.getAllByRole("radio").map((chip) => chip.textContent)).toEqual([
      "All",
      "Files",
      "Media",
    ]);
    expect(screen.queryByRole("button", { name: "More" })).toBeNull();
    const names = () =>
      within(screen.getByRole("list", { name: "Today" }))
        .getAllByRole("button")
        .filter((button) => button.dataset.outputId)
        .map((row) => row.textContent);
    await user.click(screen.getByRole("radio", { name: "Media" }));
    expect(names()).toEqual(["Pic.png", "Clip.mp4", "Song.mp3"]);
    await user.click(screen.getByRole("radio", { name: "Files" }));
    expect(names()).toHaveLength(8);
    expect(names()).not.toContain("Pic.png");
    await user.click(screen.getByRole("radio", { name: "All" }));
    expect(names()).toHaveLength(11);
  });

  it("keeps a filter with nothing in it, which says so", async () => {
    const user = userEvent.setup();
    outputs = Array.from({ length: 11 }, (_, i) => output(`note-${i}`, { name: `note-${i}.md` }));
    renderPanel();
    await screen.findByRole("list", { name: "Today" });
    await user.click(screen.getByRole("radio", { name: "Media" }));
    expect(screen.getByText("No pictures, videos or audio yet.")).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Today" })).toBeNull();
  });

  it("shows no filters at ten outputs or fewer, mixed kinds or not", async () => {
    outputs = [
      output("pic", { name: "pic.png", mimeType: "image/png", kind: "shown" }),
      ...Array.from({ length: 9 }, (_, i) => output(`note-${i}`, { name: `note-${i}.md` })),
    ];
    renderPanel();
    await screen.findByRole("list", { name: "Today" });
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.getAllByRole("listitem")).toHaveLength(10);
  });

  it("says a file that moved or went is gone, and offers nothing to open", async () => {
    outputs = [output("gone", { missing: true, contentUrl: null })];
    renderPanel({ selectedId: "gone" });
    expect((await screen.findAllByText("Moved or deleted")).length).toBeGreaterThan(0);
    expect(screen.queryByRole("link", { name: "Download" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Actions for / })).toBeNull();
    await userEvent.setup().click(screen.getByRole("button", { name: "Back to outputs" }));
    await screen.findByRole("list", { name: "Today" });
    expect(screen.queryByRole("button", { name: /^Actions for / })).toBeNull();
  });

  it("previews ordinary Markdown with links and images, sanitizes HTML, and goes back to the list", async () => {
    const user = userEvent.setup();
    outputs = [output("notes", { name: "notes.md", mimeType: "text/markdown" })];
    files[outputs[0].contentUrl!] =
      "# Plan\n\n[Reference](https://example.com/reference)\n\n![Chart](https://example.com/chart.png)\n\n<img src=x onerror=alert(1)>\n\n- one";
    renderPanel({ selectedId: "notes" });
    const markdown = await screen.findByTestId("output-preview");
    await waitFor(() =>
      expect(within(markdown).getByRole("heading", { name: "Plan" })).toBeTruthy(),
    );
    expect(within(markdown).getByRole("link", { name: "Reference" }).getAttribute("href")).toBe(
      "https://example.com/reference",
    );
    expect(within(markdown).getByRole("img", { name: "Chart" }).getAttribute("src")).toBe(
      "https://example.com/chart.png",
    );
    expect(markdown.querySelector("[onerror]")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Back to outputs" }));
    expect(screen.getByRole("list", { name: "Today" })).toBeTruthy();
  });

  it("renders a Mermaid flowchart in a Markdown output preview", async () => {
    const measureText = rs.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    rs.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(private readonly callback: IntersectionObserverCallback) {}
        observe(target: Element) {
          this.callback(
            [{ isIntersecting: true, target } as IntersectionObserverEntry],
            this as unknown as IntersectionObserver,
          );
        }
        unobserve() {}
        disconnect() {}
        takeRecords() {
          return [];
        }
      },
    );
    try {
      outputs = [output("report", { name: "report.md", mimeType: "text/markdown" })];
      files[outputs[0].contentUrl!] =
        "# Architecture\n\n```mermaid\nflowchart TD\n    W[Web React / Vite] --> RPC[认证 WebSocket RPC + HTTP]\n```";
      renderPanel({ selectedId: "report" });

      const markdown = await screen.findByTestId("output-preview");
      await waitFor(() => expect(markdown.querySelector("svg.pele-flowchart")).not.toBeNull());
      expect(markdown.querySelector("svg.pele-flowchart")?.textContent).toContain(
        "Web React / Vite",
      );
      expect(markdown.querySelector('[data-streamdown="code-block"]')).toBeNull();
    } finally {
      measureText.mockRestore();
    }
  });

  it("opens a row's preview: text as text, a picture inline, anything else as a download", async () => {
    const user = userEvent.setup();
    outputs = [
      output("log", { name: "run.log", mimeType: "text/plain" }),
      output("pic", { name: "pic.png", mimeType: "image/png", kind: "shown" }),
      output("zip", { name: "bundle.zip", mimeType: "application/zip" }),
    ];
    files[outputs[0].contentUrl!] = "line one\nline two";
    renderPanel();
    await user.click(await screen.findByRole("button", { name: "Run.log" }));
    expect(await screen.findByText(/line one/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Back to outputs" }));

    await user.click(screen.getByRole("button", { name: "Pic.png" }));
    expect(screen.getByRole("img", { name: "pic.png" }).getAttribute("src")).toBe(
      outputs[1].contentUrl,
    );
    await user.click(screen.getByRole("button", { name: "Back to outputs" }));

    await user.click(screen.getByRole("button", { name: "Bundle.zip" }));
    expect(screen.getByText("This file has no preview.")).toBeTruthy();
    const menu = await openHeaderMenu(user);
    const download = within(menu).getByRole("menuitem", { name: "Download" });
    expect(download.getAttribute("href")).toBe(outputs[2].contentUrl);
    expect(download.getAttribute("download")).toBe("bundle.zip");
  });

  it("draws a page with nothing in it running, and opens it in a new tab to run", async () => {
    const user = userEvent.setup();
    outputs = [
      output("map", {
        name: "trip-map.html",
        mimeType: "text/html",
        link: "/projects/demo/trip-map.html",
      }),
      output("copy", {
        name: "copy.html",
        mimeType: "text/html",
        kind: "shown",
        link: "/api/assets/0f3c2a9d7b1e4c6a8d5f2b7e9a1c3d4e.html",
        links: ["/api/assets/0f3c2a9d7b1e4c6a8d5f2b7e9a1c3d4e.html"],
      }),
    ];
    files[outputs[0].contentUrl!] = "<h1>Trip</h1><script>alert(1)</script>";
    files[outputs[1].contentUrl!] = "<p>Copy</p>";
    renderPanel();
    await user.click(await screen.findByRole("button", { name: "Trip map.html" }));
    const frame = await screen.findByTitle("trip-map.html");
    expect(frame.getAttribute("sandbox")).toBe("");
    expect(frame.getAttribute("srcdoc")).toBe("<h1>Trip</h1><script>alert(1)</script>");
    expect(frame.getAttribute("src")).toBeNull();
    const open = within(await openHeaderMenu(user)).getByRole("menuitem", {
      name: "Open in new tab",
    });
    expect(open.getAttribute("href")).toBe("/projects/demo/trip-map.html");
    expect(open.getAttribute("target")).toBe("_blank");
    expect(open.getAttribute("rel")).toBe("noopener noreferrer");
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Back to outputs" }));

    // A copy of a file outside both folders only downloads, so it has nowhere to open.
    await user.click(screen.getByRole("button", { name: "Copy.html" }));
    expect((await screen.findByTitle("copy.html")).getAttribute("sandbox")).toBe("");
    expect(menuItems(await openHeaderMenu(user))).toEqual(["Download"]);
  });

  it("previews video, audio, PDF and SVG as the projects viewer does", async () => {
    const user = userEvent.setup();
    outputs = [
      output("clip", { name: "clip.mp4", mimeType: "video/mp4", fileKind: "video" }),
      output("song", { name: "song.mp3", mimeType: "audio/mpeg", fileKind: "audio" }),
      output("paper", { name: "paper.pdf", mimeType: "application/pdf", fileKind: "pdf" }),
      // An older server names no kind: the MIME type says it.
      output("logo", { name: "logo.svg", mimeType: "image/svg+xml" }),
    ];
    const { container } = renderPanel();
    await user.click(await screen.findByRole("button", { name: "Clip.mp4" }));
    expect(container.querySelector("video source")?.getAttribute("src")).toBe(
      outputs[0].contentUrl,
    );
    await user.click(screen.getByRole("button", { name: "Back to outputs" }));
    await user.click(screen.getByRole("button", { name: "Song.mp3" }));
    expect(container.querySelector("audio source")?.getAttribute("src")).toBe(
      outputs[1].contentUrl,
    );
    await user.click(screen.getByRole("button", { name: "Back to outputs" }));
    await user.click(screen.getByRole("button", { name: "Paper.pdf" }));
    expect(container.querySelector("object")?.getAttribute("data")).toBe(outputs[2].contentUrl);
    await user.click(screen.getByRole("button", { name: "Back to outputs" }));
    await user.click(screen.getByRole("button", { name: "Logo.svg" }));
    expect(screen.getByRole("img", { name: "logo.svg" }).getAttribute("src")).toBe(
      outputs[3].contentUrl,
    );
  });

  it("says quietly while earlier outputs are still being read back", async () => {
    indexing = true;
    renderPanel();
    expect(await screen.findByText("Still finding earlier files.")).toBeTruthy();
    expect(screen.queryByText("No outputs yet")).toBeNull();
  });

  it("reads again when a Concierge chat's task list changes, as a task chat's turn ends", async () => {
    outputs = [output("notes", { name: "notes.md", mimeType: "text/markdown" })];
    renderPanel({ taskChats: true });
    await screen.findByRole("list", { name: "Today" });
    outputs = [
      output("report", { name: "report.md", from: { chatId: "task-1", name: "Report" } }),
      ...outputs,
    ];
    acceptLatestSocket().receive({
      type: "event",
      topic: chatTasksTopicName("chat-1"),
      event: TASK_LIST_CHANGED_EVENT,
      data: { chatId: "chat-1" },
    });
    expect(await screen.findByRole("button", { name: "Report.md" })).toBeTruthy();
  });

  it("reads again when the server says the chat's outputs changed", async () => {
    pushesChanges = true;
    outputs = [output("notes", { name: "notes.md", mimeType: "text/markdown" })];
    renderPanel({ taskChats: true });
    await screen.findByRole("list", { name: "Today" });
    const socket = acceptLatestSocket();
    const reads = () =>
      (fetch as unknown as ReturnType<typeof rs.fn>).mock.calls.filter(
        ([url]) => String(url) === "/api/chat/sessions/chat-1/outputs",
      ).length;
    await waitFor(() => expect(reads()).toBe(2));
    outputs = [output("report", { name: "report.md" }), ...outputs];
    socket.receive({
      type: "event",
      topic: chatSessionTopicName("chat-1"),
      event: "outputs_changed",
      data: { chatId: "chat-1" },
    });
    expect(await screen.findByRole("button", { name: "Report.md" })).toBeTruthy();
  });

  it("reads again once its topic is first subscribed, which a change before then never reached", async () => {
    pushesChanges = true;
    indexing = true;
    renderPanel();
    expect(await screen.findByText("Still finding earlier files.")).toBeTruthy();
    // Reading back ends before the server holds the subscription: no event comes.
    indexing = false;
    outputs = [output("old", { name: "old.md" })];
    acceptLatestSocket();
    expect(await screen.findByRole("button", { name: "Old.md" })).toBeTruthy();
    expect(screen.queryByText("Still finding earlier files.")).toBeNull();
  });

  it("reads again after a first read still under way when its topic is subscribed", async () => {
    pushesChanges = true;
    indexing = true;
    let answer!: () => void;
    holdNextList = new Promise<void>((resolve) => {
      answer = resolve;
    });
    renderPanel();
    // Reading back ends while the first read is out, before the server holds the topic.
    indexing = false;
    outputs = [output("old", { name: "old.md" })];
    acceptLatestSocket();
    answer();
    expect(await screen.findByRole("button", { name: "Old.md" })).toBeTruthy();
    expect(screen.queryByText("Still finding earlier files.")).toBeNull();
  });

  it("reads again when opened anew on a list it kept, which a change may have passed by", async () => {
    pushesChanges = true;
    indexing = true;
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 10_000 } },
    });
    const first = renderPanel({}, client);
    expect(await screen.findByText("Still finding earlier files.")).toBeTruthy();
    first.unmount();
    // Reading back ends while nothing shows the list.
    indexing = false;
    outputs = [output("old", { name: "old.md" })];
    renderPanel({}, client);
    expect(await screen.findByRole("button", { name: "Old.md" })).toBeTruthy();
  });

  it("shows a picture's thumbnail at its row's width, and its icon when the thumbnail fails", async () => {
    outputs = [
      output("shot", {
        name: "shot.png",
        mimeType: "image/png",
        fileKind: "image",
        thumbnailUrl: "/api/chat/sessions/chat-1/outputs/shot/thumbnail",
      }),
      output("plan", { name: "plan.png", mimeType: "image/png", fileKind: "image" }),
    ];
    const view = renderPanel();
    await screen.findByRole("list", { name: "Today" });
    const thumbnails = view.container.querySelectorAll<HTMLImageElement>(
      "[data-testid=output-thumbnail]",
    );
    // Only the picture the server can shrink has one; the other shows its icon.
    expect(thumbnails).toHaveLength(1);
    expect(thumbnails[0].getAttribute("src")).toBe(
      "/api/chat/sessions/chat-1/outputs/shot/thumbnail?w=160",
    );
    expect(thumbnails[0].getAttribute("loading")).toBe("lazy");
    fireEvent.error(thumbnails[0]);
    await waitFor(() =>
      expect(view.container.querySelector("[data-testid=output-thumbnail]")).toBeNull(),
    );
  });

  it("says so when the chat has no outputs", async () => {
    renderPanel();
    expect(await screen.findByText("No outputs yet")).toBeTruthy();
  });

  it("opens a file in the list's place under a header row: back, its full name and kind, Download", async () => {
    const user = userEvent.setup();
    outputs = [
      output("clip", { name: "sunset.mp4", mimeType: "video/mp4", kind: "shown" }),
      output("plan", { name: "Trip plan.md", mimeType: "text/markdown" }),
    ];
    files[outputs[1].contentUrl!] = "# Plan";
    renderPanel();
    await user.click(await screen.findByRole("button", { name: "Sunset.mp4" }));
    // The list gives way to the file; its header names it with its extension.
    expect(screen.queryByRole("list", { name: "Today" })).toBeNull();
    expect(screen.getByText("Sunset.mp4")).toBeTruthy();
    expect(screen.getByText("Video")).toBeTruthy();
    expect(screen.getByText("Shown")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Back to outputs" })).toBeTruthy();
    // One "…" holds what the header offers.
    const menu = await openHeaderMenu(user);
    expect(menuItems(menu)).toEqual(["Copy path", "Download"]);
    expect(within(menu).getByRole("menuitem", { name: "Download" }).getAttribute("href")).toBe(
      outputs[0].contentUrl,
    );
  });

  it("offers a row's actions from its \u2026 and on a right-click: Copy path, Download, a page's tab", async () => {
    const user = userEvent.setup();
    outputs = [
      output("plan", {
        name: "trip-plan.md",
        mimeType: "text/markdown",
        link: "/projects/demo/trip-plan.md",
      }),
      output("map", {
        name: "trip-map.html",
        mimeType: "text/html",
        link: "/projects/demo/trip-map.html",
      }),
    ];
    resolved["projects/demo/trip-plan.md"] = {};
    renderPanel();
    await user.click(await screen.findByRole("button", { name: "Actions for Trip plan.md" }));
    // No Edit on a row: the file's header offers it.
    expect(menuItems(await screen.findByRole("menu"))).toEqual(["Copy path", "Download"]);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    fireEvent.contextMenu(screen.getByRole("button", { name: "Trip map.html" }));
    const menu = await screen.findByRole("menu");
    expect(menuItems(menu)).toEqual(["Copy path", "Download", "Open in new tab"]);
    expect(
      within(menu).getByRole("menuitem", { name: "Open in new tab" }).getAttribute("href"),
    ).toBe("/projects/demo/trip-map.html");
    // The list stays: neither menu opens the file.
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(screen.getByRole("list", { name: "Today" })).toBeTruthy();
  });

  it("copies the file's project path as the agent's links name it, and says so", async () => {
    const user = userEvent.setup();
    toast.success.mockClear();
    toast.error.mockClear();
    const name = "行程 计划.md";
    outputs = [
      output("plan", {
        name,
        mimeType: "text/markdown",
        path: `/home/rome/.rome/default/projects/旅行/2026/12/16/${name}`,
        link: `/projects/旅行/2026/12/16/${name}`,
      }),
    ];
    renderPanel();
    await user.click(
      await screen.findByRole("button", { name: `Actions for ${outputTitle(name)}` }),
    );
    await user.click(await screen.findByRole("menuitem", { name: "Copy path" }));
    const path = `/projects/旅行/2026/12/16/${name}`;
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Path copied", { description: path }),
    );
    expect(await navigator.clipboard.readText()).toBe(path);

    // A clipboard that refuses says so.
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: rs.fn().mockRejectedValue(new Error("denied")) },
    });
    try {
      await user.click(screen.getByRole("button", { name: `Actions for ${outputTitle(name)}` }));
      await user.click(await screen.findByRole("menuitem", { name: "Copy path" }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Couldn't copy the path"));
    } finally {
      if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
    }
  });

  it("shares a file only after asking, then copies its link as it is", async () => {
    const user = userEvent.setup();
    toast.success.mockClear();
    outputs = [
      output("plan", { name: "trip-plan.md", mimeType: "text/markdown", shareable: true }),
    ];
    renderPanel();
    await user.click(await screen.findByRole("button", { name: "Actions for Trip plan.md" }));
    expect(menuItems(await screen.findByRole("menu"))).toEqual(["Copy path", "Download", "Share"]);
    await user.click(screen.getByRole("menuitem", { name: "Share" }));
    const ask = await screen.findByRole("dialog", { name: "Share trip-plan.md?" });
    expect(shareRequests).toEqual([]);
    // As the server lists it once it has a link.
    outputs = [{ ...outputs[0], share: { id: "tok", url: "/share/tok", stale: false } }];
    await user.click(within(ask).getByRole("button", { name: "Share and copy link" }));
    await waitFor(() =>
      expect(shareRequests).toEqual([
        { url: "/api/chat/sessions/chat-1/outputs/plan/share", body: { update: false } },
      ]),
    );
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Link copied", {
        description: expect.stringMatching(/\/share\/tok$/),
      }),
    );
    expect(await navigator.clipboard.readText()).toMatch(/\/share\/tok$/);

    // Once it has a link, Copy share link copies it without asking or posting.
    await navigator.clipboard.writeText("");
    await user.click(await screen.findByRole("button", { name: "Actions for Trip plan.md" }));
    expect(menuItems(await screen.findByRole("menu"))).toEqual([
      "Copy path",
      "Download",
      "Copy share link",
      "Stop sharing",
    ]);
    await user.click(screen.getByRole("menuitem", { name: "Copy share link" }));
    await waitFor(async () =>
      expect(await navigator.clipboard.readText()).toMatch(/\/share\/tok$/),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(shareRequests).toHaveLength(1);
  });

  it("offers Share latest version once the file changed, and asks first", async () => {
    const user = userEvent.setup();
    outputs = [
      output("plan", {
        name: "trip-plan.md",
        mimeType: "text/markdown",
        shareable: true,
        share: { id: "tok", url: "/share/tok", stale: true },
      }),
    ];
    renderPanel({ selectedId: "plan" });
    // The open file's header menu offers the same as its row's.
    expect(menuItems(await openHeaderMenu(user))).toEqual([
      "Copy path",
      "Download",
      "Copy share link",
      "Share latest version",
      "Stop sharing",
    ]);
    await user.click(screen.getByRole("menuitem", { name: "Share latest version" }));
    const update = await screen.findByRole("dialog", {
      name: "Share the latest version of trip-plan.md?",
    });
    expect(update.textContent).toContain("still see the version shared earlier");
    expect(update.textContent).toContain("at the same link");
    expect(shareRequests).toEqual([]);
    await user.click(within(update).getByRole("button", { name: "Share latest version" }));
    await waitFor(() =>
      expect(shareRequests).toEqual([
        { url: "/api/chat/sessions/chat-1/outputs/plan/share", body: { update: true } },
      ]),
    );
  });

  it("stops sharing after asking", async () => {
    const user = userEvent.setup();
    outputs = [
      output("plan", {
        name: "trip-plan.md",
        shareable: true,
        share: { id: "tok", url: "/share/tok", stale: false },
      }),
    ];
    renderPanel();
    await user.click(await screen.findByRole("button", { name: "Actions for Trip plan.md" }));
    await user.click(await screen.findByRole("menuitem", { name: "Stop sharing" }));
    const ask = await screen.findByRole("dialog", { name: "Stop sharing trip-plan.md?" });
    expect(revoked).toEqual([]);
    await user.click(within(ask).getByRole("button", { name: "Stop sharing" }));
    await waitFor(() => expect(revoked).toEqual(["/api/chat/shares/tok"]));
  });

  it("keeps Copy share link and Stop sharing for a file that went, with no Update", async () => {
    const user = userEvent.setup();
    outputs = [
      output("plan", {
        name: "trip-plan.md",
        missing: true,
        contentUrl: null,
        shareable: false,
        share: { id: "tok", url: "/share/tok", stale: false },
      }),
    ];
    renderPanel();
    await user.click(await screen.findByRole("button", { name: "Actions for Trip plan.md" }));
    expect(menuItems(await screen.findByRole("menu"))).toEqual(["Copy share link", "Stop sharing"]);
  });

  it("offers no link to copy on a loopback host, only Stop sharing", async () => {
    const user = userEvent.setup();
    origin.value = null;
    outputs = [
      output("plan", { name: "trip-plan.md", shareable: true }),
      output("list", {
        name: "list.txt",
        shareable: true,
        share: { id: "tok", url: "/share/tok", stale: true },
      }),
    ];
    renderPanel();
    await user.click(await screen.findByRole("button", { name: "Actions for Trip plan.md" }));
    expect(menuItems(await screen.findByRole("menu"))).toEqual(["Copy path", "Download"]);
    await user.keyboard("{Escape}");
    await user.click(await screen.findByRole("button", { name: "Actions for List.txt" }));
    expect(menuItems(await screen.findByRole("menu"))).toEqual([
      "Copy path",
      "Download",
      "Stop sharing",
    ]);
  });

  it("offers no share link for a file that cannot get one", async () => {
    const user = userEvent.setup();
    outputs = [output("note", { name: "note.md", shareable: false })];
    renderPanel();
    await user.click(await screen.findByRole("button", { name: "Actions for Note.md" }));
    expect(menuItems(await screen.findByRole("menu"))).toEqual(["Copy path", "Download"]);
  });

  it("keeps a file open when the agent writes it again under a new record, and shows the new text", async () => {
    outputs = [
      output("one", { name: "notes.txt", link: "/projects/demo/notes.txt" }),
      output("other", { name: "other.txt" }),
    ];
    files[outputs[0].contentUrl!] = "first take";
    renderPanel({ selectedId: "one", taskChats: true });
    expect(await screen.findByText("first take")).toBeTruthy();

    const rewrite = (records: ChatOutputDto[]) => {
      outputs = records;
      acceptLatestSocket().receive({
        type: "event",
        topic: chatTasksTopicName("chat-1"),
        event: TASK_LIST_CHANGED_EVENT,
        data: { chatId: "chat-1" },
      });
    };
    // The same file again: a new record, so the old one's id is gone.
    files["/api/chat/sessions/chat-1/outputs/two/content"] = "second take";
    rewrite([
      output("two", { name: "notes.txt", link: "/projects/demo/notes.txt" }),
      output("other", { name: "other.txt" }),
    ]);
    expect(await screen.findByText("second take")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Back to outputs" })).toBeTruthy();
    // And again: it keeps following the file.
    files["/api/chat/sessions/chat-1/outputs/three/content"] = "third take";
    rewrite([
      output("three", { name: "notes.txt", link: "/projects/demo/notes.txt" }),
      output("other", { name: "other.txt" }),
    ]);
    expect(await screen.findByText("third take")).toBeTruthy();

    // Gone from the list altogether: back to the list.
    rewrite([output("other", { name: "other.txt" })]);
    expect(await screen.findByRole("list", { name: "Today" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Back to outputs" })).toBeNull();
  });

  it("comes back from a file to the list as it was: its filter, its scroll and the file marked", async () => {
    const user = userEvent.setup();
    // jsdom lays nothing out, so each element keeps the scroll it is given.
    const scrolls = new WeakMap<Element, number>();
    const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
    Object.defineProperty(Element.prototype, "scrollTop", {
      configurable: true,
      get() {
        return scrolls.get(this) ?? 0;
      },
      set(value: number) {
        scrolls.set(this, value);
      },
    });
    try {
      outputs = [
        output("notes", { name: "notes.md", mimeType: "text/markdown" }),
        output("plan", { name: "plan.md", mimeType: "text/markdown" }),
        output("pic", { name: "pic.png", mimeType: "image/png", kind: "shown" }),
        ...Array.from({ length: 8 }, (_, i) => output(`log-${i}`, { name: `log-${i}.txt` })),
      ];
      files[outputs[1].contentUrl!] = "# Plan";
      renderPanel();
      await screen.findByRole("list", { name: "Today" });
      await user.click(screen.getByRole("radio", { name: "Files" }));
      const list = screen.getByTestId("chat-outputs");
      list.scrollTop = 240;
      fireEvent.scroll(list);

      await user.click(screen.getByRole("button", { name: "Plan.md" }));
      const back = await screen.findByRole("button", { name: "Back to outputs" });
      // The file opens at its top, not at the list's scroll.
      const file = screen.getByTestId("chat-outputs");
      expect(file).not.toBe(list);
      expect(file.scrollTop).toBe(0);
      await user.click(back);

      const again = screen.getByTestId("chat-outputs");
      expect(again).not.toBe(list);
      expect(again.scrollTop).toBe(240);
      expect(screen.getByRole("radio", { name: "Files" }).getAttribute("aria-checked")).toBe(
        "true",
      );
      expect(screen.queryByRole("button", { name: "Pic.png" })).toBeNull();
      const row = screen.getByRole("button", { name: "Plan.md" });
      expect(document.activeElement).toBe(row);
      expect(row.closest("li")?.className).toContain("bg-surface-muted");
      expect(
        screen.getByRole("button", { name: "Notes.md" }).closest("li")?.className,
      ).not.toContain("bg-surface-muted");
    } finally {
      if (descriptor) Object.defineProperty(Element.prototype, "scrollTop", descriptor);
    }
  });
});

describe("stepping through the list's pictures", () => {
  const YESTERDAY = new Date(Date.now() - 30 * HOUR).toISOString();
  /** The list as the server gives it, newest first: pictures among other files. */
  function mixed() {
    outputs = [
      output("bay", { name: "bay.png", mimeType: "image/png", kind: "shown" }),
      output("notes", { name: "notes.md", mimeType: "text/markdown" }),
      output("logo", { name: "logo.svg", mimeType: "image/svg+xml", kind: "shown" }),
      output("gone", { name: "gone.png", mimeType: "image/png", missing: true, contentUrl: null }),
      output("hotel", { name: "hotel.jpg", mimeType: "image/jpeg", kind: "shown" }),
      output("lake", { name: "lake.webp", mimeType: "image/webp", at: YESTERDAY }),
    ];
  }
  const shown = () => screen.getByTestId("output-preview").querySelector("img")?.alt;
  const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;

  it("steps by the arrow keys in the list's order, past other files, and stops at the ends", async () => {
    mixed();
    renderPanel({ selectedId: "hotel" });
    await waitFor(() => expect(shown()).toBe("hotel.jpg"));

    fireEvent.keyDown(document.body, { key: "ArrowRight" });
    await waitFor(() => expect(shown()).toBe("lake.webp"));
    // The last picture is the end: no wrapping round to the first.
    fireEvent.keyDown(document.body, { key: "ArrowRight" });
    expect(shown()).toBe("lake.webp");

    fireEvent.keyDown(document.body, { key: "ArrowLeft" });
    await waitFor(() => expect(shown()).toBe("hotel.jpg"));
    // Past the missing picture to the SVG, a picture like any other.
    fireEvent.keyDown(document.body, { key: "ArrowLeft" });
    await waitFor(() => expect(shown()).toBe("logo.svg"));
    // Past the note.
    fireEvent.keyDown(document.body, { key: "ArrowLeft" });
    await waitFor(() => expect(shown()).toBe("bay.png"));
    expect(screen.getByTitle(outputs[0].path).textContent).toBe("Bay.png");
  });

  it("offers buttons to tap, turned off at the first and the last picture", async () => {
    const user = userEvent.setup();
    mixed();
    renderPanel();
    await user.click(await screen.findByRole("button", { name: "Bay.png" }));
    expect(button("Previous picture").disabled).toBe(true);
    await user.click(button("Next picture"));
    await waitFor(() => expect(shown()).toBe("logo.svg"));
    await user.click(button("Next picture"));
    await waitFor(() => expect(shown()).toBe("hotel.jpg"));
    await user.click(button("Next picture"));
    await waitFor(() => expect(shown()).toBe("lake.webp"));
    expect(button("Next picture").disabled).toBe(true);
    expect(button("Previous picture").disabled).toBe(false);
  });

  it("leaves a key aimed at another pane alone", async () => {
    mixed();
    renderPanel({ selectedId: "bay" });
    await screen.findByRole("button", { name: "Next picture" });
    // Another pane beside the panel, such as the chat itself.
    const elsewhere = document.createElement("button");
    document.body.append(elsewhere);
    const kept = fireEvent.keyDown(elsewhere, { key: "ArrowRight" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(shown()).toBe("bay.png");
    expect(kept).toBe(true);
    elsewhere.remove();
    // The header's back button sits in the panel, so a key there steps.
    fireEvent.keyDown(button("Back to outputs"), { key: "ArrowRight" });
    await waitFor(() => expect(shown()).toBe("logo.svg"));
  });

  it("takes no keys while its tab is hidden, as the side pane keeps it mounted", async () => {
    mixed();
    const view = renderPanel({ selectedId: "bay" });
    await screen.findByRole("button", { name: "Next picture" });
    // The side pane marks a tab it hides inert, and keeps it.
    view.container.setAttribute("inert", "");
    const kept = fireEvent.keyDown(document.body, { key: "ArrowRight" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(shown()).toBe("bay.png");
    expect(kept).toBe(true);
    view.container.removeAttribute("inert");
    fireEvent.keyDown(document.body, { key: "ArrowRight" });
    await waitFor(() => expect(shown()).toBe("logo.svg"));
  });

  it("comes back to the list with the picture last stepped to marked", async () => {
    const user = userEvent.setup();
    mixed();
    renderPanel();
    await user.click(await screen.findByRole("button", { name: "Bay.png" }));
    await user.click(button("Next picture"));
    await waitFor(() => expect(shown()).toBe("logo.svg"));
    await user.click(button("Back to outputs"));
    const row = await screen.findByRole("button", { name: "Logo.svg" });
    expect(document.activeElement).toBe(row);
    expect(row.closest("li")?.className).toContain("bg-surface-muted");
  });

  it("shows no arrows on a picture alone or any other file", async () => {
    const user = userEvent.setup();
    outputs = [
      output("logo", { name: "logo.svg", mimeType: "image/svg+xml", kind: "shown" }),
      output("notes", { name: "notes.md", mimeType: "text/markdown" }),
    ];
    files[outputs[1].contentUrl!] = "# Notes";
    renderPanel();
    for (const name of ["Logo.svg", "Notes.md"]) {
      await user.click(await screen.findByRole("button", { name }));
      await screen.findByRole("button", { name: "Back to outputs" });
      expect(screen.queryByRole("button", { name: "Next picture" })).toBeNull();
      await user.click(button("Back to outputs"));
    }
  });
});

describe("editing an output in the projects folder", () => {
  /** Whether the header's menu offers Edit now, read by opening it and closing it again. */
  async function editOffered(): Promise<boolean> {
    if (!screen.queryByRole("button", { name: /^Actions for / })) return false;
    const user = userEvent.setup();
    const menu = await openHeaderMenu(user);
    const offered = within(menu).queryByRole("menuitem", { name: "Edit" }) !== null;
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    return offered;
  }

  /** Waits for the header's menu to offer Edit, and chooses it when `choose` says so. */
  async function findEdit(user = userEvent.setup(), choose = true) {
    const menu = await openHeaderMenu(user);
    const edit = await within(menu).findByRole("menuitem", { name: "Edit" });
    // Edit heads the menu, then Copy path and Download, as in every file's menu.
    expect(menuItems(menu).slice(0, 3)).toEqual(["Edit", "Copy path", "Download"]);
    if (choose) await user.click(edit);
    else {
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    }
  }

  /** Opens `output` after the projects folder has answered for `path`. */
  async function open(
    extra: Partial<ChatOutputDto>,
    answer: (typeof resolved)[string] | null = {},
    path = `projects/demo/${extra.name ?? "x.txt"}`,
    body = "hello",
  ) {
    const name = extra.name ?? "x.txt";
    outputs = [
      output("one", { path: `/projects/demo/${name}`, link: `/projects/demo/${name}`, ...extra }),
    ];
    files[outputs[0].contentUrl!] = body;
    if (answer) resolved[path] = answer;
    renderPanel({ selectedId: "one" });
  }

  it("offers Edit on a written text file, an empty one and a Markdown one", async () => {
    await open({ name: "notes.txt" });
    await findEdit(undefined, false);
    cleanup();

    await open({ name: "empty.txt" }, {}, "projects/demo/empty.txt", "");
    await findEdit(undefined, false);
    cleanup();

    await open({ name: "plan.md", mimeType: "text/markdown" });
    await findEdit(undefined, false);
    cleanup();

    await open({ name: "plan.md", mimeType: "text/markdown" }, { size: LARGE_TEXT_FILE_BYTES });
    await findEdit(undefined, false);
  });

  it("offers nothing to edit for any other output", async () => {
    const cases: [string, Partial<ChatOutputDto>, ((typeof resolved)[string] | null)?, string?][] =
      [
        [
          "a memory file",
          { name: "me.md", mimeType: "text/markdown", link: null, path: "/home/p/memory/me.md" },
        ],
        [
          "a shown copy",
          {
            name: "a.txt",
            kind: "shown",
            link: "/api/assets/abc.txt",
            path: "/api/assets/abc.txt",
          },
        ],
        ["a path outside the projects", { name: "a.txt", link: "/home/p/elsewhere/a.txt" }],
        ["a page", { name: "a.html", mimeType: "text/html" }],
        ["a picture", { name: "a.png", mimeType: "image/png" }],
        ["a PDF", { name: "a.pdf", mimeType: "application/pdf" }],
        ["a file that is gone", { name: "a.txt", missing: true, contentUrl: null }],
        ["a file the folder says is not editable", { name: "a.txt" }, { editable: false }],
        ["a file the folder has not got", { name: "a.txt" }, null],
        ["a binary file", { name: "a.txt" }, { kind: "binary" }],
        ["a file over 1 MB", { name: "big.txt" }, { size: LARGE_TEXT_FILE_BYTES + 1 }],
        // Text, but not what the Projects page saves by itself.
        ["a JSON file", { name: "a.json", mimeType: "application/json" }],
        ["a CSV file", { name: "a.csv", mimeType: "text/csv" }],
        ["a script", { name: "a.py", mimeType: "text/x-python" }],
        ["a YAML file", { name: "a.yaml", mimeType: "application/yaml" }],
        ["a path that climbs out", { name: "a.txt", link: "/projects/demo/../a.txt" }],
      ];
    for (const [label, extra, answer, path] of cases) {
      cleanup();
      await open(extra, answer, path);
      // The preview has settled and the folder has had its say.
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Back to outputs" })).toBeTruthy(),
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(await editOffered(), label).toBe(false);
    }
  });

  it("opens the Projects editor on the file's own path, Chinese name and all, and nothing else", async () => {
    const user = userEvent.setup();
    const name = "行程 计划 100%.txt";
    outputs = [
      output("one", { name, path: `/projects/旅行/${name}`, link: `/projects/旅行/${name}` }),
    ];
    files[outputs[0].contentUrl!] = "hello";
    resolved[`projects/旅行/${name}`] = {};
    renderPanel({ selectedId: "one" });
    await findEdit(user);
    const editor = await screen.findByTestId("project-browser");
    expect(editor.textContent).toBe(`projects/旅行/${name}`);
    expect(editor.dataset.api).toBe("/api/projects");
    expect(editor.dataset.root).toBe("projects");
    expect(editor.dataset.type).toBe("file");
    expect(editor.dataset.autosave).toBe("projects");
    expect(editor.dataset.single).toBe("yes");
    expect(editor.dataset.embedded).toBe("yes");
    // The preview is not drawn under it, and Done stands beside a menu without Edit.
    expect(screen.queryByText("hello")).toBeNull();
    expect(screen.getByRole("button", { name: "Done" })).toBeTruthy();
    // One header: the editor's Save sits in the output's own, beside Done.
    expect(screen.getByRole("button", { name: "Save" }).parentElement).toBe(
      screen.getByRole("button", { name: "Done" }).parentElement,
    );
    expect(await editOffered()).toBe(false);
  });

  it("settles unsaved edits before Done or Back, and stays when it is told not to leave", async () => {
    const user = userEvent.setup();
    await open({ name: "notes.txt" });
    await findEdit(user);
    await screen.findByTestId("project-browser");

    browser.canLeave = false;
    await user.click(screen.getByRole("button", { name: "Done" }));
    await user.click(screen.getByRole("button", { name: "Back to outputs" }));
    expect(screen.getByTestId("project-browser")).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Today" })).toBeNull();

    browser.canLeave = true;
    await user.click(screen.getByRole("button", { name: "Back to outputs" }));
    expect(await screen.findByRole("list", { name: "Today" })).toBeTruthy();
  });

  it("keeps the editor, and its edits, when the agent writes the same file again", async () => {
    const user = userEvent.setup();
    outputs = [output("one", { name: "notes.txt", link: "/projects/demo/notes.txt", from: null })];
    files[outputs[0].contentUrl!] = "hello";
    resolved["projects/demo/notes.txt"] = {};
    renderPanel({ selectedId: "one", taskChats: true });
    await findEdit(user);
    await screen.findByTestId("project-browser");
    const mounts = browser.mounts;

    // The same file again: a new record, so the old one's id is gone.
    browser.canLeave = false;
    outputs = [output("two", { name: "notes.txt", link: "/projects/demo/notes.txt" })];
    files[outputs[0].contentUrl!] = "hello again";
    acceptLatestSocket().receive({
      type: "event",
      topic: chatTasksTopicName("chat-1"),
      event: TASK_LIST_CHANGED_EVENT,
      data: { chatId: "chat-1" },
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(screen.getByTestId("project-browser")).toBeTruthy();
    expect(browser.guardCalls).toBe(0);
    expect(browser.mounts).toBe(mounts);

    // Done lands on the new record's preview.
    browser.canLeave = true;
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(await screen.findByText("hello again")).toBeTruthy();
  });

  it("keeps the editor when the folder later says the file cannot be edited", async () => {
    const user = userEvent.setup();
    await open({ name: "notes.txt" });
    await findEdit(user);
    await screen.findByTestId("project-browser");

    resolved["projects/demo/notes.txt"] = { editable: false, size: LARGE_TEXT_FILE_BYTES + 1 };
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(screen.getByTestId("project-browser")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Done" })).toBeTruthy();
    expect(browser.guardCalls).toBe(0);
  });

  it("shows the file as it was saved once Done returns to the preview", async () => {
    const user = userEvent.setup();
    await open({ name: "notes.txt" });
    await findEdit(user);
    await screen.findByTestId("project-browser");
    files[outputs[0].contentUrl!] = "hello, edited";
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(await screen.findByText("hello, edited")).toBeTruthy();
    expect(screen.queryByTestId("project-browser")).toBeNull();
    await findEdit(user, false);
  });

  it("reads the list again once Done ends an edit, so a shared file offers Update", async () => {
    const user = userEvent.setup();
    await open({ name: "notes.txt" });
    outputs = [
      { ...outputs[0], shareable: true, share: { id: "tok", url: "/share/tok", stale: false } },
    ];
    await findEdit(user);
    await screen.findByTestId("project-browser");
    // As the server lists it once the saved text differs from the link's copy.
    outputs = [{ ...outputs[0], share: { id: "tok", url: "/share/tok", stale: true } }];
    const reads = () =>
      (fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter(
        ([url]) => String(url) === "/api/chat/sessions/chat-1/outputs",
      ).length;
    const before = reads();
    await user.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    await screen.findByText("hello");
    expect(menuItems(await openHeaderMenu(user))).toContain("Share latest version");
  });

  it("hands its host the guard, which is the editor's while one is open and none after", async () => {
    const user = userEvent.setup();
    const guard: { current: (() => Promise<boolean>) | null } = { current: null };
    outputs = [output("one", { name: "notes.txt", link: "/projects/demo/notes.txt" })];
    files[outputs[0].contentUrl!] = "hello";
    resolved["projects/demo/notes.txt"] = {};
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <LiveEventsClientContext.Provider value={fakeSocketLiveEventsClient()}>
          <ThemeProvider>
            <MemoryRouter>
              <OutputsPanel chatId="chat-1" selectedId="one" leaveGuard={guard} />
            </MemoryRouter>
          </ThemeProvider>
        </LiveEventsClientContext.Provider>
      </QueryClientProvider>,
    );
    expect(guard.current).toBeNull();
    await findEdit(user);
    await screen.findByTestId("project-browser");
    browser.canLeave = false;
    expect(await guard.current?.()).toBe(false);
    browser.canLeave = true;
    await user.click(screen.getByRole("button", { name: "Done" }));
    await findEdit(user, false);
    expect(guard.current).toBeNull();
  });
});

describe("copyPathOf", () => {
  it("copies a project or memory file's route as it is, a shown copy's source, and nothing else", () => {
    expect(copyPathOf({ link: "/projects/demo/a b/行程.md" })).toBe("/projects/demo/a b/行程.md");
    expect(
      copyPathOf({ link: null, links: ["/home/rome/.rome/default/memory/me.md", "/memory/me.md"] }),
    ).toBe("/memory/me.md");
    expect(
      copyPathOf({
        link: "/api/assets/abc.png",
        links: [
          "/api/assets/abc.png",
          "/home/rome/.rome/default/projects/demo/a.png",
          "/projects/demo/a.png",
        ],
      }),
    ).toBe("/projects/demo/a.png");
    expect(
      copyPathOf({ link: "/api/assets/abc.png", links: ["/api/assets/abc.png", "/tmp/a.png"] }),
    ).toBeNull();
    expect(copyPathOf({ link: null })).toBeNull();
  });
});

describe("projectPathOf", () => {
  it("names a project file by the path the file browser uses, and nothing outside the projects", () => {
    expect(projectPathOf({ link: "/projects/demo/a b.txt" })).toBe("projects/demo/a b.txt");
    expect(projectPathOf({ link: "/projects/旅行/100%.txt" })).toBe("projects/旅行/100%.txt");
    expect(projectPathOf({ link: "/projects/a%41.txt" })).toBe("projects/a%41.txt");
    expect(projectPathOf({ link: "/projects/" })).toBeNull();
    expect(projectPathOf({ link: "/projects/a/../b.txt" })).toBeNull();
    expect(projectPathOf({ link: "/projects/a//b.txt" })).toBeNull();
    expect(projectPathOf({ link: "/api/assets/a.txt" })).toBeNull();
    expect(projectPathOf({ link: "/memory/a.md" })).toBeNull();
    expect(projectPathOf({ link: null })).toBeNull();
  });
});

describe("outputTypeOf and outputTitle", () => {
  it("sorts files into the filters' kinds and names them with their extension", () => {
    expect(outputTypeOf({ name: "a.pdf", path: "a.pdf", mimeType: "application/pdf" })).toBe(
      "document",
    );
    expect(outputTypeOf({ name: "a.tsv", path: "a.tsv", mimeType: null })).toBe("spreadsheet");
    expect(outputTypeOf({ name: "a.html", path: "a.html", mimeType: "text/html" })).toBe("page");
    expect(outputTypeOf({ name: "a.png", path: "a.png", mimeType: "image/png" })).toBe("image");
    expect(outputTypeOf({ name: "a.ts", path: "a.ts", mimeType: null })).toBe("code");
    expect(outputTypeOf({ name: "a.pptx", path: "a.pptx", mimeType: null })).toBe("document");
    expect(outputTypeOf({ name: "a.wav", path: "a.wav", mimeType: "audio/wav" })).toBe("audio");
    expect(outputTypeOf({ name: "a.mp4", path: "a.mp4", mimeType: "video/mp4" })).toBe("video");
    expect(outputTypeOf({ name: "a.diff", path: "a.diff", mimeType: null })).toBe("code");
    expect(outputTypeOf({ name: "a.zip", path: "a.zip", mimeType: "application/zip" })).toBe(
      "file",
    );
    expect(outputTitle("weekly-news_digest.md")).toBe("Weekly news digest.md");
    expect(outputTitle("sample.mp4")).toBe("Sample.mp4");
    expect(outputTitle("Rome 发布摘要.md")).toBe("Rome 发布摘要.md");
    expect(outputTitle("README")).toBe("README");
    expect(outputTitle(".env")).toBe(".env");
  });
});

describe("indexingRefetchOf", () => {
  it("reads again on a timer only while indexing, on a server that does not push changes", () => {
    expect(indexingRefetchOf({ outputs: [], indexing: true })).toBe(3000);
    expect(indexingRefetchOf({ outputs: [], indexing: true, pushesChanges: true })).toBe(false);
    expect(indexingRefetchOf({ outputs: [], indexing: false })).toBe(false);
    expect(indexingRefetchOf(undefined)).toBe(false);
  });
});

describe("filterOf", () => {
  it("puts pictures, video and audio under Media by the shared file kinds, and the rest under Files", () => {
    expect(filterOf({ path: "a.png", mimeType: "image/png" })).toBe("media");
    expect(filterOf({ path: "a.svg", mimeType: null })).toBe("media");
    expect(filterOf({ path: "a.mov", mimeType: null })).toBe("media");
    expect(filterOf({ path: "a.wav", mimeType: "audio/wav" })).toBe("media");
    expect(filterOf({ path: "x", mimeType: null, fileKind: "video" })).toBe("media");
    for (const path of ["a.md", "a.pdf", "a.csv", "a.html", "a.ts", "a.zip", "a"]) {
      expect(filterOf({ path, mimeType: null }), path).toBe("files");
    }
  });
});

describe("fileKindOf", () => {
  it("takes the server's kind, else the MIME type's, else the path's", () => {
    expect(fileKindOf({ path: "a.bin", mimeType: null, fileKind: "video" })).toBe("video");
    expect(fileKindOf({ path: "a", mimeType: "application/pdf" })).toBe("pdf");
    expect(fileKindOf({ path: "/api/assets/a.docx", mimeType: null })).toBe("docx");
    expect(fileKindOf({ path: "a.zip", mimeType: "application/zip" })).toBe("binary");
    expect(fileKindOf({ path: "/projects/demo/notes.markdown", mimeType: null })).toBe("text");
  });
});

describe("pageHrefOf", () => {
  const page = { name: "trip map.html", path: "trip map.html", mimeType: "text/html" };

  it("opens a written page in the projects folder on its own page", () => {
    expect(
      pageHrefOf({
        ...page,
        link: "/projects/demo/trip map.html",
        links: ["/home/rome/projects/demo/trip map.html", "/projects/demo/trip map.html"],
      }),
    ).toBe("/projects/demo/trip%20map.html");
  });

  it("opens a written page in the memory folder from its links, as the server gives it", () => {
    expect(
      pageHrefOf({
        ...page,
        link: null,
        links: ["/home/rome/memory/notes/trip map.html", "/memory/notes/trip map.html"],
      }),
    ).toBe("/memory/notes/trip%20map.html");
  });

  it("opens the file a shown copy was made from, when it is in either folder", () => {
    expect(
      pageHrefOf({
        ...page,
        link: "/api/assets/0f3c.html",
        links: [
          "/api/assets/0f3c.html",
          "/home/rome/projects/demo/trip map.html",
          "/projects/demo/trip map.html",
        ],
      }),
    ).toBe("/projects/demo/trip%20map.html");
  });

  it("leaves a copy with no such file, a page outside both folders and any other file alone", () => {
    expect(
      pageHrefOf({ ...page, link: "/api/assets/0f3c.html", links: ["/api/assets/0f3c.html"] }),
    ).toBeNull();
    expect(pageHrefOf({ ...page, link: null, links: ["/tmp/trip map.html"] })).toBeNull();
    expect(
      pageHrefOf({
        name: "bundle.zip",
        path: "bundle.zip",
        mimeType: "application/zip",
        link: "/projects/demo/bundle.zip",
      }),
    ).toBeNull();
  });
});

describe("outputOfLink", () => {
  it("matches a file link to its output and leaves folders and other files alone", () => {
    const list = [output("notes", {}), output("pic", { link: "/api/assets/abc.png" })];
    expect(outputOfLink(list, "/projects/demo/notes.txt")?.id).toBe("notes");
    expect(outputOfLink(list, "/api/assets/abc.png?x=1")?.id).toBe("pic");
    expect(outputOfLink(list, "/projects/demo")).toBeUndefined();
    expect(outputOfLink(list, "/projects/demo/other.txt")).toBeUndefined();
  });

  it("matches a file whose name holds # or ? as it is, before leaving them off", () => {
    const list = [
      output("plain", { link: "/projects/demo/report.md" }),
      output("old", { link: "/projects/demo/report.md#old" }),
    ];
    expect(outputOfLink(list, "/projects/demo/report.md#old")?.id).toBe("old");
    expect(outputOfLink(list, "/projects/demo/report.md#intro")?.id).toBe("plain");
  });

  it("matches an earlier link to the same file, or its absolute path", () => {
    const list = [
      output("chart", {
        kind: "shown",
        link: "/api/assets/new.png",
        links: [
          "/api/assets/new.png",
          "/api/assets/old.png",
          "/projects/demo/chart.png",
          "/home/p/demo/chart.png",
        ],
      }),
    ];
    expect(outputOfLink(list, "/api/assets/old.png")?.id).toBe("chart");
    expect(outputOfLink(list, "/projects/demo/chart.png")?.id).toBe("chart");
    expect(outputOfLink(list, "/home/p/demo/chart.png")?.id).toBe("chart");
  });
});

describe("readPrefix", () => {
  it("reads only the first characters of a large file, then stops reading", async () => {
    let pulled = 0;
    const chunk = new TextEncoder().encode("x".repeat(1000));
    const cancel = rs.fn();
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(chunk);
      },
      cancel,
    });
    rs.stubGlobal(
      "fetch",
      rs.fn(async () => new Response(body, { status: 200 })),
    );
    const prefix = await readPrefix("/big.log", 2500);
    expect(prefix).toEqual({ text: "x".repeat(2500), cut: true });
    expect(pulled).toBeLessThan(10);
    expect(cancel).toHaveBeenCalled();
  });
});

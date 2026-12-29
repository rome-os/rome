// @rstest-environment jsdom
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { ThemeProvider } from "@/hooks/use-theme";
import { ChatLink } from "./ChatLink";
import { OutputLinksContext } from "./outputs/chat-outputs";
import ChatMarkdown from "./ChatMarkdown";
import {
  WorkspaceStoreContext,
  createWorkspaceStore,
  type WorkspaceStore,
} from "@/pages/free/workspace-store";
import {
  WorkspaceEventBusContext,
  createWorkspaceEventBus,
  type WorkspaceEventBus,
} from "@/pages/free/workspace-event-bus";

// The sheet's file browser is the Memory page's own; here it shows what it was
// asked to select, whether it saves by itself, and holds the sheet's close
// until `canLeave` says it may.
const browser = { canLeave: true };
rs.mock("@/components/file-browser-page", () => ({
  FileBrowserPage: ({
    externalSelection,
    autoSave,
    leaveGuard,
  }: {
    externalSelection: { path: string } | null;
    autoSave?: unknown;
    leaveGuard?: { current: (() => Promise<boolean>) | null };
  }) => {
    if (leaveGuard) leaveGuard.current = async () => browser.canLeave;
    return (
      <div data-testid="memory-browser" data-autosave={autoSave ? "on" : "off"}>
        {externalSelection?.path}
      </div>
    );
  },
}));

const autoPlaceApp = rs.fn();
rs.mock("@/pages/free/use-free-cells", () => ({
  autoPlaceApp: (...args: unknown[]) => autoPlaceApp(...args),
}));

afterEach(() => {
  cleanup();
  autoPlaceApp.mockClear();
  rs.unstubAllGlobals();
});

// isInternalHref reads window.location.{origin,href}; pin them so "same origin"
// is deterministic regardless of the jsdom default URL.
function stubOrigin(origin: string) {
  rs.stubGlobal("location", { ...window.location, origin, href: `${origin}/chat` });
}

function renderInWorkspace(
  ui: React.ReactElement,
  { store, bus }: { store: WorkspaceStore; bus: WorkspaceEventBus },
) {
  return render(
    <MemoryRouter>
      <WorkspaceEventBusContext.Provider value={bus}>
        <WorkspaceStoreContext.Provider value={store}>{ui}</WorkspaceStoreContext.Provider>
      </WorkspaceEventBusContext.Provider>
    </MemoryRouter>,
  );
}

describe("ChatLink and the chat's outputs", () => {
  const ASSET = "/api/assets/0123456789abcdef0123456789abcdef.zip";
  function withOutputs(ui: React.ReactElement, outputs: string[]) {
    const opened: string[] = [];
    const store = createWorkspaceStore();
    const bus = createWorkspaceEventBus();
    const followed: unknown[] = [];
    bus.on("projects:opened", (p) => followed.push(p));
    renderInWorkspace(
      <OutputLinksContext.Provider
        value={{
          open: async (path) => {
            if (!outputs.includes(path)) return false;
            opened.push(path);
            return true;
          },
        }}
      >
        {ui}
      </OutputLinksContext.Provider>,
      { store, bus },
    );
    return { opened, followed, store };
  }

  it("opens a file the agent wrote in the Outputs tab, not the Projects panel", async () => {
    const { opened, followed, store } = withOutputs(
      <ChatLink href="/projects/default/notes.md">notes</ChatLink>,
      ["/projects/default/notes.md"],
    );
    fireEvent.click(screen.getByText("notes"));
    await waitFor(() => expect(opened).toEqual(["/projects/default/notes.md"]));
    expect(followed).toEqual([]);
    expect(store.get("followTargetPath")).toBeUndefined();
  });

  it("keeps following a folder or another file in the Projects panel", async () => {
    const { opened, followed } = withOutputs(<ChatLink href="/projects/default">folder</ChatLink>, [
      "/projects/default/notes.md",
    ]);
    fireEvent.click(screen.getByText("folder"));
    await waitFor(() => expect(followed).toEqual([{ paths: ["/projects/default"], force: true }]));
    expect(opened).toEqual([]);
  });

  it("opens a file the reply linked by its absolute path in the Outputs tab", async () => {
    const path = "/home/rome/projects/demo/report.md";
    const { opened } = withOutputs(<ChatLink href={path}>report</ChatLink>, [path]);
    fireEvent.click(screen.getByText("report"));
    await waitFor(() => expect(opened).toEqual([path]));
  });

  it("draws a device link as a chip with its name that opens nothing", () => {
    withOutputs(<ChatLink href="#rome-device=24674d86">@Macbook</ChatLink>, []);
    const chip = screen.getByText("Macbook").closest("[data-device-link]");
    expect(chip?.getAttribute("data-device-link")).toBe("24674d86");
    // The hidden @ is what a copy of the message takes along.
    expect(chip?.textContent).toBe("@Macbook");
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("follows an absolute path that is none of the outputs as before", async () => {
    function Where() {
      return <span data-testid="where">{useLocation().pathname}</span>;
    }
    const { opened } = withOutputs(
      <>
        <ChatLink href="/home/rome/elsewhere/notes.md">notes</ChatLink>
        <Where />
      </>,
      [],
    );
    fireEvent.click(screen.getByText("notes"));
    await waitFor(() =>
      expect(screen.getByTestId("where").textContent).toBe("/home/rome/elsewhere/notes.md"),
    );
    expect(opened).toEqual([]);
  });

  it("opens a memory file the agent wrote in the Outputs tab", async () => {
    const { opened } = withOutputs(<ChatLink href="/memory/voice-terms.md">terms</ChatLink>, [
      "/memory/voice-terms.md",
    ]);
    fireEvent.click(screen.getByText("terms"));
    await waitFor(() => expect(opened).toEqual(["/memory/voice-terms.md"]));
    expect(screen.queryByTestId("memory-browser")).toBeNull();
  });

  it("opens any other memory file in a sheet beside the chat, not the Memory page", async () => {
    function Where() {
      return <span data-testid="where">{useLocation().pathname}</span>;
    }
    const resolved: string[] = [];
    rs.stubGlobal(
      "fetch",
      rs.fn(async (url: string) => {
        resolved.push(url);
        return new Response(JSON.stringify({ type: "file" }), { status: 200 });
      }),
    );
    const { opened } = withOutputs(
      <>
        <ChatLink href="/memory/topics/%E7%AC%94%E8%AE%B0.md">notes</ChatLink>
        <Where />
      </>,
      [],
    );
    const before = screen.getByTestId("where").textContent;
    fireEvent.click(screen.getByText("notes"));
    await waitFor(() =>
      expect(screen.getByTestId("memory-browser").textContent).toBe("memory/topics/笔记.md"),
    );
    expect(resolved).toEqual([
      `/api/memory/resolve?path=${encodeURIComponent("memory/topics/笔记.md")}`,
    ]);
    expect(screen.getByTestId("where").textContent).toBe(before);
    expect(opened).toEqual([]);
  });

  it("saves sheet edits as the Memory page does, and closes only once they are settled", async () => {
    rs.stubGlobal(
      "fetch",
      rs.fn(async () => new Response(JSON.stringify({ type: "file" }), { status: 200 })),
    );
    const outer = rs.fn();
    withOutputs(
      // Stands in for the message bubble, whose tap opens its menu.
      <div onClick={outer}>
        <ChatLink href="/memory/topics/health.md">health</ChatLink>
      </div>,
      [],
    );
    fireEvent.click(screen.getByText("health"));
    outer.mockClear();
    const sheetBrowser = await screen.findByTestId("memory-browser");
    expect(sheetBrowser.dataset.autosave).toBe("on");
    // A tap in the sheet stays out of the message under it.
    fireEvent.click(sheetBrowser);
    expect(outer).not.toHaveBeenCalled();

    // Opening the Memory page in a new tab keeps the sheet and its edits.
    fireEvent.click(screen.getByRole("link", { name: "memoryFile.openPage" }), { metaKey: true });
    fireEvent.click(screen.getByRole("link", { name: "memoryFile.openPage" }), { ctrlKey: true });
    expect(screen.getByTestId("memory-browser")).toBeTruthy();

    browser.canLeave = false;
    fireEvent.click(screen.getByRole("button", { name: "memoryFile.close" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByTestId("memory-browser")).toBeTruthy();

    browser.canLeave = true;
    fireEvent.click(screen.getByRole("button", { name: "memoryFile.close" }));
    await waitFor(() => expect(screen.queryByTestId("memory-browser")).toBeNull());
  });

  it("opens a shown file's chip in the Outputs tab instead of saving it", async () => {
    const { opened } = withOutputs(<ChatLink href={ASSET}>bundle.zip</ChatLink>, [ASSET]);
    const chip = screen.getByRole("link", { name: "bundle.zip" });
    const click = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    chip.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    await waitFor(() => expect(opened).toEqual([ASSET]));
  });
});

describe("ChatLink", () => {
  it("opens the projects panel and follows the file for a /projects link", () => {
    const store = createWorkspaceStore();
    const bus = createWorkspaceEventBus();
    const opened: Array<{ paths: string[]; force?: boolean }> = [];
    bus.on<{ paths: string[]; force?: boolean }>("projects:opened", (p) => opened.push(p));

    renderInWorkspace(<ChatLink href="/projects/default/image-summary-39.png">image</ChatLink>, {
      store,
      bus,
    });
    fireEvent.click(screen.getByText("image"));

    expect(opened).toEqual([{ paths: ["/projects/default/image-summary-39.png"], force: true }]);
    expect(store.get("followTargetPath")).toBe("/projects/default/image-summary-39.png");
  });

  it("opens the linked file from an absolute same-origin projects URL", () => {
    // The deep link points at the instance the user is already on
    // (staging.romeos.cc), so it opens in-workspace rather than a new tab.
    stubOrigin("https://staging.romeos.cc");
    const store = createWorkspaceStore();
    const bus = createWorkspaceEventBus();
    const opened: Array<{ paths: string[]; force?: boolean }> = [];
    bus.on<{ paths: string[]; force?: boolean }>("projects:opened", (p) => opened.push(p));

    renderInWorkspace(
      <ChatLink href="https://staging.romeos.cc/projects/conductor/docs/ui.md">UI docs</ChatLink>,
      { store, bus },
    );
    fireEvent.click(screen.getByText("UI docs"));

    expect(opened).toEqual([{ paths: ["/projects/conductor/docs/ui.md"], force: true }]);
    expect(store.get("followTargetPath")).toBe("/projects/conductor/docs/ui.md");
  });

  it("opens the file for a same-origin absolute URL on any host, not just *.romeos.cc", () => {
    // The internal test is origin-based, so a self-hosted instance on its own
    // domain follows its links in-workspace exactly like a cloud instance.
    stubOrigin("https://rome.example.org");
    const store = createWorkspaceStore();
    const bus = createWorkspaceEventBus();
    const opened: Array<{ paths: string[]; force?: boolean }> = [];
    bus.on<{ paths: string[]; force?: boolean }>("projects:opened", (p) => opened.push(p));

    renderInWorkspace(
      <ChatLink href="https://rome.example.org/projects/conductor/docs/ui.md">docs</ChatLink>,
      { store, bus },
    );
    fireEvent.click(screen.getByText("docs"));

    expect(opened).toEqual([{ paths: ["/projects/conductor/docs/ui.md"], force: true }]);
    expect(store.get("followTargetPath")).toBe("/projects/conductor/docs/ui.md");
  });

  it("strips query and hash from the followed file path but keeps them on the anchor", () => {
    // The follow value locates a file, so ?query/#hash must not leak into it
    // (/resolve would treat `ui.md?foo=bar` as a missing filename). The anchor
    // keeps the full URL so Cmd/middle-click still opens the exact link.
    stubOrigin("https://staging.romeos.cc");
    const store = createWorkspaceStore();
    const bus = createWorkspaceEventBus();
    const opened: Array<{ paths: string[]; force?: boolean }> = [];
    bus.on<{ paths: string[]; force?: boolean }>("projects:opened", (p) => opened.push(p));

    renderInWorkspace(
      <ChatLink href="https://staging.romeos.cc/projects/conductor/docs/ui.md?foo=bar#L10">
        docs
      </ChatLink>,
      { store, bus },
    );
    const link = screen.getByText("docs") as HTMLAnchorElement;
    fireEvent.click(link);

    expect(opened).toEqual([{ paths: ["/projects/conductor/docs/ui.md"], force: true }]);
    expect(store.get("followTargetPath")).toBe("/projects/conductor/docs/ui.md");
    // The affordance still carries the full URL for new-tab / full-page open.
    expect(link.getAttribute("href")).toBe(
      "https://staging.romeos.cc/projects/conductor/docs/ui.md?foo=bar#L10",
    );
  });

  it("keeps an encoded %3F/%23 as filename content, cutting only a literal ?/#", () => {
    // The cut is on the raw string, so a percent-encoded question mark or hash
    // in the filename survives; only the first literal delimiter is dropped.
    stubOrigin("https://staging.romeos.cc");
    const store = createWorkspaceStore();
    const bus = createWorkspaceEventBus();
    const opened: Array<{ paths: string[]; force?: boolean }> = [];
    bus.on<{ paths: string[]; force?: boolean }>("projects:opened", (p) => opened.push(p));

    renderInWorkspace(
      <ChatLink href="https://staging.romeos.cc/projects/default/faq%3F.md?tab=1">faq</ChatLink>,
      { store, bus },
    );
    fireEvent.click(screen.getByText("faq"));

    expect(opened).toEqual([{ paths: ["/projects/default/faq?.md"], force: true }]);
    expect(store.get("followTargetPath")).toBe("/projects/default/faq?.md");
  });

  it("does not follow a projects link to a different *.romeos.cc tenant", () => {
    // Separate Rome instances live at https://<slug>.romeos.cc; a link to
    // another tenant must stay external, never hijacked into this workspace.
    stubOrigin("https://staging.romeos.cc");
    const store = createWorkspaceStore();
    const bus = createWorkspaceEventBus();
    const opened: unknown[] = [];
    bus.on("projects:opened", (p) => opened.push(p));

    renderInWorkspace(
      <ChatLink href="https://other-tenant.romeos.cc/projects/conductor/docs/ui.md">
        other tenant
      </ChatLink>,
      { store, bus },
    );
    const link = screen.getByText("other tenant") as HTMLAnchorElement;
    fireEvent.click(link);

    expect(opened).toEqual([]);
    expect(link.target).toBe("_blank");
    expect(store.get("followTargetPath")).toBeUndefined();
  });

  it("leaves an absolute projects-shaped URL on another host external", () => {
    stubOrigin("https://staging.romeos.cc");
    const store = createWorkspaceStore();
    const bus = createWorkspaceEventBus();

    renderInWorkspace(
      <ChatLink href="https://example.com/projects/conductor/docs/ui.md">external docs</ChatLink>,
      { store, bus },
    );
    const link = screen.getByText("external docs") as HTMLAnchorElement;
    fireEvent.click(link);

    expect(link.target).toBe("_blank");
    expect(store.get("followTargetPath")).toBeUndefined();
  });

  it("leaves a non-projects URL on the Rome Cloud control plane external", () => {
    // romeos.cc (the control plane) is a different origin than this instance's
    // <slug>.romeos.cc, so it is never treated as internal.
    stubOrigin("https://staging.romeos.cc");
    const store = createWorkspaceStore();
    const bus = createWorkspaceEventBus();

    renderInWorkspace(<ChatLink href="https://romeos.cc/blog">blog</ChatLink>, { store, bus });
    const link = screen.getByText("blog") as HTMLAnchorElement;
    fireEvent.click(link);

    expect(link.target).toBe("_blank");
    expect(store.get("followTargetPath")).toBeUndefined();
  });

  it("guards traversal on the raw absolute path before URL canonicalization", () => {
    // new URL() collapses `%2E%2E` dot-segments before any guard runs, so the
    // raw path must be validated directly. A relative href with the same
    // segments is rejected and followed verbatim; the absolute form must match
    // it, never synthesizing a canonicalized (e.g. traversed-out) target.
    stubOrigin("https://staging.romeos.cc");
    const store = createWorkspaceStore();
    const bus = createWorkspaceEventBus();
    const opened: Array<{ paths: string[]; force?: boolean }> = [];
    bus.on<{ paths: string[]; force?: boolean }>("projects:opened", (p) => opened.push(p));

    renderInWorkspace(
      <ChatLink href="https://staging.romeos.cc/projects/a/%2E%2E/%2E%2E/secret.txt">
        traversal
      </ChatLink>,
      { store, bus },
    );
    fireEvent.click(screen.getByText("traversal"));

    // The %2E%2E segments are preserved verbatim (not collapsed to /secret.txt
    // or /projects/secret.txt), exactly as the relative branch would leave them.
    expect(opened).toEqual([{ paths: ["/projects/a/%2E%2E/%2E%2E/secret.txt"], force: true }]);
    expect(store.get("followTargetPath")).toBe("/projects/a/%2E%2E/%2E%2E/secret.txt");
  });

  it("decodes a percent-encoded /projects href into a logical path", () => {
    // The markdown renderer percent-encodes non-ASCII/spaced hrefs; the follow
    // signal must carry the decoded logical path or /resolve misses the file.
    const store = createWorkspaceStore();
    const bus = createWorkspaceEventBus();
    const opened: Array<{ paths: string[]; force?: boolean }> = [];
    bus.on<{ paths: string[]; force?: boolean }>("projects:opened", (p) => opened.push(p));

    renderInWorkspace(
      <ChatLink href="/projects/default/%E7%A0%94%E7%A9%B6%E6%96%B9%E6%A1%88%20v8.docx">
        doc
      </ChatLink>,
      { store, bus },
    );
    fireEvent.click(screen.getByText("doc"));

    expect(opened).toEqual([{ paths: ["/projects/default/研究方案 v8.docx"], force: true }]);
    expect(store.get("followTargetPath")).toBe("/projects/default/研究方案 v8.docx");
  });

  it("keeps a malformed percent sequence verbatim instead of throwing", () => {
    const store = createWorkspaceStore();
    const bus = createWorkspaceEventBus();

    renderInWorkspace(<ChatLink href="/projects/default/100%-done.txt">pct</ChatLink>, {
      store,
      bus,
    });
    fireEvent.click(screen.getByText("pct"));

    expect(store.get("followTargetPath")).toBe("/projects/default/100%-done.txt");
  });

  it("never turns an encoded separator (%2F) into a real path component", () => {
    // Parity with decodeFileBrowserRoutePath: an encoded `/` inside a segment
    // is invalid, so the href passes through verbatim instead of following a
    // synthesized `a/b.txt` path the full-page route would reject.
    const store = createWorkspaceStore();
    const bus = createWorkspaceEventBus();

    renderInWorkspace(<ChatLink href="/projects/default/a%2Fb.txt">slash</ChatLink>, {
      store,
      bus,
    });
    fireEvent.click(screen.getByText("slash"));

    expect(store.get("followTargetPath")).toBe("/projects/default/a%2Fb.txt");
  });

  it("never turns an encoded dot-segment (%2E%2E) into a traversal path", () => {
    const store = createWorkspaceStore();
    const bus = createWorkspaceEventBus();

    renderInWorkspace(<ChatLink href="/projects/default/%2E%2E/secret.txt">dots</ChatLink>, {
      store,
      bus,
    });
    fireEvent.click(screen.getByText("dots"));

    expect(store.get("followTargetPath")).toBe("/projects/default/%2E%2E/secret.txt");
  });

  it("opens the app tile for an /apps link", () => {
    const store = createWorkspaceStore();
    const bus = createWorkspaceEventBus();

    renderInWorkspace(<ChatLink href="/apps/calendar">calendar</ChatLink>, { store, bus });
    fireEvent.click(screen.getByText("calendar"));

    expect(autoPlaceApp).toHaveBeenCalledWith("calendar", undefined, undefined, true);
  });

  it("opens an app tile from a rendered chat message link", () => {
    const store = createWorkspaceStore();
    const bus = createWorkspaceEventBus();

    renderInWorkspace(
      <ThemeProvider>
        <ChatMarkdown>{"Open [Issue Triage](/apps/issue-triage)."}</ChatMarkdown>
      </ThemeProvider>,
      { store, bus },
    );
    fireEvent.click(screen.getByRole("link", { name: "Issue Triage" }));

    expect(autoPlaceApp).toHaveBeenCalledWith("issue-triage", undefined, undefined, true);
  });

  it("opens the app tile for a same-origin absolute app URL", () => {
    stubOrigin("https://staging.romeos.cc");
    const store = createWorkspaceStore();
    const bus = createWorkspaceEventBus();

    renderInWorkspace(
      <ChatLink href="https://staging.romeos.cc/apps/connector/setup?connector=gmail">go</ChatLink>,
      { store, bus },
    );
    fireEvent.click(screen.getByText("go"));

    expect(autoPlaceApp).toHaveBeenCalledWith("connector", "setup", { connector: "gmail" }, true);
  });

  it("leaves an app URL on another instance as an external link", () => {
    stubOrigin("https://staging.romeos.cc");
    const store = createWorkspaceStore();
    const bus = createWorkspaceEventBus();

    renderInWorkspace(
      <ChatLink href="https://other-tenant.romeos.cc/apps/calendar">calendar</ChatLink>,
      { store, bus },
    );
    const link = screen.getByText("calendar").closest("a") as HTMLAnchorElement;
    fireEvent.click(link);

    expect(autoPlaceApp).not.toHaveBeenCalled();
    expect(link.getAttribute("target")).toBe("_blank");
  });

  it("preserves the in-app sub-route for a deep /apps link", () => {
    const store = createWorkspaceStore();
    const bus = createWorkspaceEventBus();

    renderInWorkspace(<ChatLink href="/apps/calendar/week/2024-06">cal</ChatLink>, { store, bus });
    fireEvent.click(screen.getByText("cal"));

    expect(autoPlaceApp).toHaveBeenCalledWith("calendar", "week/2024-06", undefined, true);
  });

  it("preserves query params for an /apps link", () => {
    const store = createWorkspaceStore();
    const bus = createWorkspaceEventBus();

    renderInWorkspace(<ChatLink href="/apps/connector?connector=gmail&status=ok">go</ChatLink>, {
      store,
      bus,
    });
    fireEvent.click(screen.getByText("go"));

    expect(autoPlaceApp).toHaveBeenCalledWith(
      "connector",
      undefined,
      {
        connector: "gmail",
        status: "ok",
      },
      true,
    );
  });

  it("leaves the /apps index page to react-router (no app tile)", () => {
    const store = createWorkspaceStore();
    const bus = createWorkspaceEventBus();

    renderInWorkspace(<ChatLink href="/apps">apps</ChatLink>, { store, bus });
    const link = screen.getByText("apps") as HTMLAnchorElement;
    fireEvent.click(link);

    expect(link.getAttribute("href")).toBe("/apps");
    expect(autoPlaceApp).not.toHaveBeenCalled();
  });

  it("leaves the new-tab intent (cmd-click) to the browser", () => {
    const store = createWorkspaceStore();
    const bus = createWorkspaceEventBus();
    const opened: unknown[] = [];
    bus.on("projects:opened", (p) => opened.push(p));

    renderInWorkspace(<ChatLink href="/projects/default/x.png">x</ChatLink>, { store, bus });
    fireEvent.click(screen.getByText("x"), { metaKey: true });

    expect(opened).toEqual([]);
    expect(store.get("followTargetPath")).toBeUndefined();
  });

  it("falls back to a plain react-router link for non-workspace links", () => {
    const store = createWorkspaceStore();
    const bus = createWorkspaceEventBus();

    renderInWorkspace(<ChatLink href="/settings">settings</ChatLink>, { store, bus });
    const link = screen.getByText("settings") as HTMLAnchorElement;
    fireEvent.click(link);

    expect(link.getAttribute("href")).toBe("/settings");
    expect(store.get("followTargetPath")).toBeUndefined();
    expect(autoPlaceApp).not.toHaveBeenCalled();
  });

  it("degrades to a default link when rendered outside the workspace", () => {
    // No WorkspaceStoreContext provider — must not throw, and a /projects link
    // becomes a plain react-router navigation.
    render(
      <MemoryRouter>
        <ChatLink href="/projects/default/x.png">x</ChatLink>
      </MemoryRouter>,
    );
    const link = screen.getByText("x") as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe("/projects/default/x.png");
  });

  const ID = "0123456789abcdef0123456789abcdef";

  it("renders a link to a stored file as a chip that saves it under its name", () => {
    const store = createWorkspaceStore();
    const bus = createWorkspaceEventBus();
    const href = `/api/assets/${ID}.zip`;

    renderInWorkspace(<ChatLink href={href}>report.zip</ChatLink>, { store, bus });
    const link = screen.getByText("report.zip").closest("a") as HTMLAnchorElement;

    expect(link.getAttribute("href")).toBe(href);
    expect(link.getAttribute("download")).toBe("report.zip");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener");
    expect(link.querySelector("svg")).not.toBeNull();
    // Not intercepted: the browser follows it, and the SPA does not move.
    expect(fireEvent.click(link)).toBe(true);
    expect(store.get("followTargetPath")).toBeUndefined();
  });

  it("saves a pdf like any other file, so the desktop session handles it", () => {
    render(
      <MemoryRouter>
        <ChatLink href={`/api/assets/${ID}.pdf`}>spec.pdf</ChatLink>
      </MemoryRouter>,
    );
    const link = screen.getByText("spec.pdf").closest("a") as HTMLAnchorElement;
    expect(link.getAttribute("download")).toBe("spec.pdf");
  });

  it("plays a linked video or audio file in place", () => {
    const { container } = render(
      <MemoryRouter>
        <ChatLink href={`/api/assets/${ID}.mp4`}>clip.mp4</ChatLink>
        <ChatLink href={`/api/assets/${ID}.mp3`}>song.mp3</ChatLink>
      </MemoryRouter>,
    );
    expect(container.querySelector("video")?.getAttribute("src")).toBe(`/api/assets/${ID}.mp4`);
    expect(container.querySelector("audio")?.getAttribute("src")).toBe(`/api/assets/${ID}.mp3`);
    expect(container.querySelector("a")).toBeNull();
  });

  it("keeps a same-origin absolute stored-file link a chip", () => {
    stubOrigin("https://staging.romeos.cc");
    const href = `https://staging.romeos.cc/api/assets/${ID}.pdf`;

    render(
      <MemoryRouter>
        <ChatLink href={href}>report.pdf</ChatLink>
      </MemoryRouter>,
    );
    expect(screen.getByText("report.pdf").closest("a")?.getAttribute("href")).toBe(href);
  });

  it("opens a malformed asset link outside the app, so the chat stays", () => {
    const href = "/api/assets/report.md";

    render(
      <MemoryRouter>
        <ChatLink href={href}>report.md</ChatLink>
      </MemoryRouter>,
    );
    const link = screen.getByText("report.md").closest("a") as HTMLAnchorElement;

    expect(link.getAttribute("href")).toBe(href);
    expect(link.hasAttribute("download")).toBe(false);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    // The browser follows the server response; the SPA does not move.
    expect(fireEvent.click(link)).toBe(true);
  });

  it("keeps a query on a malformed asset link, and still opens it outside the app", () => {
    const href = "/api/assets/report.md?version=2";

    render(
      <MemoryRouter>
        <ChatLink href={href}>report.md</ChatLink>
      </MemoryRouter>,
    );
    const link = screen.getByText("report.md").closest("a") as HTMLAnchorElement;

    expect(link.getAttribute("href")).toBe(href);
    expect(link.hasAttribute("download")).toBe(false);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(fireEvent.click(link)).toBe(true);
  });

  it("opens a same-origin absolute malformed asset link outside the app", () => {
    stubOrigin("https://staging.romeos.cc");
    const href = "https://staging.romeos.cc/api/assets/report.md";

    render(
      <MemoryRouter>
        <ChatLink href={href}>report.md</ChatLink>
      </MemoryRouter>,
    );
    const link = screen.getByText("report.md").closest("a") as HTMLAnchorElement;

    expect(link.getAttribute("href")).toBe(href);
    expect(link.hasAttribute("download")).toBe(false);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(fireEvent.click(link)).toBe(true);
  });
});

// @rstest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { act, cleanup, renderHook } from "@testing-library/react";

beforeEach(async () => {
  localStorage.clear();
  // Imported per test because a test may reset the module registry.
  const { setActiveSession } = await import("./use-free-cells");
  setActiveSession("reset");
  setActiveSession(null);
  rs.stubGlobal("fetch", rs.fn().mockResolvedValue(new Response(null, { status: 200 })));
});

afterEach(() => {
  cleanup();
  rs.unstubAllGlobals();
  localStorage.clear();
});

describe("tool tabs", () => {
  async function setup() {
    const store = await import("./use-free-cells");
    store.setActiveSession("workspace");
    return { store, ...renderHook(() => store.useFreeCells()) };
  }

  it("opens an empty apps panel and restores it after loading or switching sessions", async () => {
    const { store, result } = await setup();
    act(() => result.current.setToolsCollapsed(false));
    expect(result.current.toolView).toEqual({ activeId: null, collapsed: false, unreadIds: [] });
    rs.mocked(fetch).mockResolvedValueOnce(Response.json({ layout: [] }));
    await act(() => store.loadLayoutForSession("workspace"));
    expect(result.current.toolView.collapsed).toBe(false);
    act(() => store.setActiveSession("other"));
    act(() => store.setActiveSession("workspace"));
    expect(result.current.toolView.collapsed).toBe(false);
    act(() => result.current.setToolsCollapsed(true));
    expect(result.current.toolView.collapsed).toBe(true);
  });

  it("focuses an existing manual tool without replacing its route or id", async () => {
    const { store, result } = await setup();
    act(() => {
      store.autoPlaceApp("notes", "draft", { id: 4 });
    });
    const id = result.current.placements[0].id;
    act(() => result.current.addWidget("app", "notes"));
    expect(result.current.placements).toEqual([
      expect.objectContaining({ id, route: "draft", params: { id: 4 } }),
    ]);
    expect(result.current.toolView).toEqual({ activeId: id, collapsed: false, unreadIds: [] });
    act(() => result.current.addWidget("app", "notes"));
    expect(result.current.placements).toHaveLength(1);
  });

  it("keeps the current view and collapse state when an agent opens a tool", async () => {
    const { store, result } = await setup();
    act(() => result.current.addWidget("projects"));
    const activeId = result.current.toolView.activeId;
    act(() => {
      store.autoPlaceApp("notes");
    });
    expect(result.current.toolView.activeId).toBe(activeId);
    expect(result.current.toolView.unreadIds).toHaveLength(1);
    act(() => result.current.setToolsCollapsed(true));
    act(() => {
      store.autoPlaceApp("calendar");
    });
    expect(result.current.toolView.collapsed).toBe(true);
    expect(result.current.toolView.unreadIds).toHaveLength(2);
  });

  it("navigates an existing app to its root when an explicit root link is opened", async () => {
    const { store, result } = await setup();
    act(() => store.autoPlaceApp("notes", "draft", { id: 4 }, true));
    const previous = result.current.placements[0];
    act(() => result.current.setToolsCollapsed(true));
    act(() => store.autoPlaceApp("notes", undefined, undefined, true));
    const current = result.current.placements[0];
    expect(result.current.placements).toHaveLength(1);
    expect(current).toEqual({
      id: expect.any(String),
      type: "app",
      targetId: "notes",
      order: previous.order,
    });
    expect(current.id).not.toBe(previous.id);
    expect(result.current.toolView).toEqual({
      activeId: current.id,
      collapsed: false,
      unreadIds: [],
    });
  });

  it.each([
    "inactive",
    "collapsed",
  ])("marks repeated passive Projects opens unread while %s without changing the view", async (visibility) => {
    const { store, result } = await setup();
    act(() => store.autoPlaceProjects(true));
    const projects = result.current.placements[0];
    act(() => {
      if (visibility === "inactive") result.current.addWidget("desktop");
      else result.current.setToolsCollapsed(true);
    });
    const before = result.current.toolView;
    act(() => {
      store.autoPlaceProjects();
      store.autoPlaceProjects();
    });
    expect(result.current.placements[0]).toEqual(projects);
    expect(result.current.toolView).toEqual({ ...before, unreadIds: [projects.id] });
    expect(JSON.parse(localStorage.getItem("rome:tool-view:workspace") ?? "null")).toEqual(
      result.current.toolView,
    );
    act(() => store.autoPlaceProjects(true));
    expect(result.current.toolView).toEqual({
      activeId: projects.id,
      collapsed: false,
      unreadIds: [],
    });
  });

  it("keeps an installed app's tab and page, marked unread, and gives a new app a tab", async () => {
    const { store, result } = await setup();
    act(() => {
      store.autoPlaceApp("notes", "draft", { id: 4 });
      result.current.addWidget("desktop");
    });
    const notes = result.current.placements.find((p) => p.targetId === "notes");
    const before = result.current.toolView;
    act(() => store.placeInstalledApp("notes"));
    // Same id, route and params: the frame is not mounted again.
    expect(result.current.placements.find((p) => p.targetId === "notes")).toEqual(notes);
    expect(result.current.toolView).toEqual({ ...before, unreadIds: [notes?.id] });

    act(() => store.placeInstalledApp("tasks"));
    expect(result.current.placements.map((p) => p.targetId)).toContain("tasks");
  });

  it("does not mark visible Projects updates unread", async () => {
    const { store, result } = await setup();
    act(() => store.autoPlaceProjects(true));
    const projects = result.current.placements[0];
    act(() => {
      store.autoPlaceProjects();
      store.updateProjectsSelection(projects.id, "projects/default/report.md");
    });
    expect(result.current.toolView.unreadIds).toEqual([]);
  });

  it("marks a later file update unread after Projects was read and hidden in the same turn", async () => {
    const { store, result } = await setup();
    act(() => store.autoPlaceProjects(true));
    const projects = result.current.placements[0];
    act(() => {
      store.updateProjectsSelection(projects.id, "projects/default/first.md");
      result.current.addWidget("desktop");
    });
    const before = result.current.toolView;
    act(() => store.updateProjectsSelection(projects.id, "projects/default/second.md"));
    expect(result.current.toolView).toEqual({ ...before, unreadIds: [projects.id] });
  });

  it("selects the right neighbor on close, then the left, and preserves selection on background close", async () => {
    const { result } = await setup();
    act(() => {
      result.current.addWidget("desktop");
      result.current.addWidget("projects");
      result.current.addWidget("app", "notes");
    });
    const [browser, projects, notes] = result.current.placements;
    act(() => result.current.selectTool(projects.id));
    act(() => result.current.removeWidget(projects.id));
    expect(result.current.toolView.activeId).toBe(notes.id);
    act(() => result.current.removeWidget(browser.id));
    expect(result.current.toolView.activeId).toBe(notes.id);
    act(() => result.current.removeWidget(notes.id));
    expect(result.current.toolView).toEqual({ activeId: null, collapsed: false, unreadIds: [] });
  });

  it("restores session selection and collapse state while retaining legacy duplicate views", async () => {
    const { store, result } = await setup();
    localStorage.setItem(
      "rome:free-layout:legacy",
      JSON.stringify([
        { id: "a", type: "desktop", order: 0 },
        { id: "b", type: "desktop", order: 1 },
      ]),
    );
    act(() => store.setActiveSession("legacy"));
    expect(result.current.placements).toHaveLength(2);
    act(() => {
      result.current.selectTool("b");
      result.current.setToolsCollapsed(true);
    });
    act(() => store.setActiveSession("other"));
    act(() => store.setActiveSession("legacy"));
    expect(result.current.toolView).toEqual({ activeId: "b", collapsed: true, unreadIds: [] });
    act(() => result.current.addWidget("desktop"));
    expect(result.current.placements).toHaveLength(2);
    expect(result.current.toolView.activeId).toBe("a");
  });

  it("keeps the active app selected when agent navigation changes its mount id", async () => {
    const { store, result } = await setup();
    act(() => result.current.addWidget("app", "notes"));
    const before = result.current.toolView.activeId;
    act(() => {
      store.autoPlaceApp("notes", "another-page");
    });
    expect(result.current.placements).toHaveLength(1);
    expect(result.current.toolView.activeId).not.toBe(before);
    expect(result.current.toolView.activeId).toBe(result.current.placements[0].id);
    expect(result.current.toolView.collapsed).toBe(false);
  });

  it("carries selected tools from a draft into its created session", async () => {
    const { store, result } = await setup();
    act(() => store.setActiveSession(null));
    act(() => result.current.addWidget("desktop"));
    const activeId = result.current.toolView.activeId;
    act(() => store.setActiveSession("created"));
    expect(result.current.toolView.activeId).toBe(activeId);
    expect(result.current.toolView.collapsed).toBe(false);
    expect(JSON.parse(localStorage.getItem("rome:tool-view:created") ?? "null").activeId).toBe(
      activeId,
    );
  });

  it("does not let a delayed layout load erase a newly opened tool", async () => {
    const { store, result } = await setup();
    let respond!: (response: Response) => void;
    rs.mocked(fetch).mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          respond = resolve;
        }),
    );
    const loading = store.loadLayoutForSession("workspace");
    act(() => result.current.addWidget("desktop"));
    await act(async () => {
      respond(Response.json({ layout: [] }));
      await loading;
    });
    expect(result.current.placements).toHaveLength(1);
    expect(result.current.toolView.collapsed).toBe(false);
  });
});

describe("opening chats", () => {
  const layout = [
    { id: "files", type: "projects" as const, order: 0 },
    { id: "notes", type: "app" as const, targetId: "notes", order: 1 },
  ];
  const savedView = { activeId: "notes", collapsed: false, unreadIds: ["files", "notes"] };

  async function open({ width = 390, cached = true, saved = false, empty = false } = {}) {
    rs.stubGlobal("innerWidth", width);
    if (cached)
      localStorage.setItem("rome:free-layout:opening", JSON.stringify(empty ? [] : layout));
    if (saved) localStorage.setItem("rome:tool-view:opening", JSON.stringify(savedView));
    const store = await import("./use-free-cells");
    store.setActiveSession("opening");
    return { store, ...renderHook(() => store.useFreeCells()) };
  }

  it.each([
    false,
    true,
  ])("keeps a narrow cached chat visible with saved view %s without writing it", async (saved) => {
    const { result } = await open({ saved });
    expect(result.current.toolView).toEqual({
      activeId: saved ? "notes" : "files",
      collapsed: true,
      unreadIds: saved ? savedView.unreadIds : [],
    });
    expect(localStorage.getItem("rome:tool-view:opening")).toBe(
      saved ? JSON.stringify(savedView) : null,
    );
  });

  it("keeps the chat visible just below the compact breakpoint", async () => {
    const { result } = await open({ width: 720, saved: true });
    expect(result.current.toolView.collapsed).toBe(true);
  });

  it.each([false, true])("keeps a narrow empty chat visible with saved view %s", async (saved) => {
    const { store, result } = await open({ saved, empty: true });
    expect(result.current.toolView).toEqual({ activeId: null, collapsed: true, unreadIds: [] });
    rs.mocked(fetch).mockResolvedValueOnce(Response.json({ layout: [] }));
    await act(() => store.loadLayoutForSession("opening"));
    expect(result.current.toolView).toEqual({ activeId: null, collapsed: true, unreadIds: [] });
  });

  it.each([
    false,
    true,
  ])("keeps a narrow chat visible after the server loads an uncached layout with saved view %s", async (saved) => {
    const { store, result } = await open({ saved, cached: false });
    expect(result.current.toolView.collapsed).toBe(true);
    rs.mocked(fetch).mockResolvedValueOnce(Response.json({ layout }));
    await act(() => store.loadLayoutForSession("opening"));
    expect(result.current.placements).toEqual(layout);
    expect(result.current.toolView).toEqual({
      activeId: saved ? "notes" : "files",
      collapsed: true,
      unreadIds: saved ? savedView.unreadIds : [],
    });
    expect(localStorage.getItem("rome:tool-view:opening")).toBe(
      saved ? JSON.stringify(savedView) : null,
    );
  });

  it.each([
    "toggle",
    "link",
    "empty toggle",
  ])("preserves a narrow user's %s while the server layout loads", async (action) => {
    const { store, result } = await open({ empty: action === "empty toggle" });
    let respond!: (response: Response) => void;
    rs.mocked(fetch).mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          respond = resolve;
        }),
    );
    const loading = store.loadLayoutForSession("opening");
    act(() => {
      if (action === "link") result.current.selectTool("notes");
      else result.current.setToolsCollapsed(false);
    });
    expect(result.current.toolView.collapsed).toBe(false);
    await act(async () => {
      respond(Response.json({ layout }));
      await loading;
    });
    expect(result.current.toolView.collapsed).toBe(false);
    if (action === "link") expect(result.current.toolView.activeId).toBe("notes");
    act(() => result.current.setToolsCollapsed(true));
    rs.mocked(fetch).mockResolvedValueOnce(Response.json({ layout }));
    await act(() => store.loadLayoutForSession("opening"));
    expect(result.current.toolView.collapsed).toBe(true);
  });

  it("opens the saved tab from the narrow header toggle and lets links and added widgets open the pane", async () => {
    const { result } = await open({ saved: true });
    expect(result.current.toolView.collapsed).toBe(true);
    act(() => result.current.setToolsCollapsed(false));
    expect(result.current.toolView).toEqual({
      activeId: "notes",
      collapsed: false,
      unreadIds: ["files"],
    });
    act(() => result.current.setToolsCollapsed(true));
    act(() => result.current.selectTool("files"));
    expect(result.current.toolView).toEqual({ activeId: "files", collapsed: false, unreadIds: [] });
    act(() => result.current.setToolsCollapsed(true));
    act(() => result.current.addWidget("app", "calendar"));
    expect(result.current.toolView.collapsed).toBe(false);
    expect(
      result.current.placements.find((p) => p.id === result.current.toolView.activeId)?.targetId,
    ).toBe("calendar");
  });

  it("does not reset the pane on a same-session activation but collapses on returning from another chat", async () => {
    const { store, result } = await open();
    act(() => result.current.selectTool("notes"));
    const view = result.current.toolView;
    act(() => store.setActiveSession("opening"));
    expect(result.current.toolView).toBe(view);
    act(() => store.setActiveSession("other"));
    act(() => store.setActiveSession("opening"));
    expect(result.current.toolView).toEqual({ ...view, collapsed: true });
  });

  it("collapses a narrow workspace on mount without saving or changing its selected tab and unread markers", async () => {
    const { store, result } = await open({ saved: true });
    act(() => result.current.selectTool("notes"));
    const view = result.current.toolView;
    const activations = result.current.toolActivations;
    const write = rs.spyOn(Storage.prototype, "setItem");
    try {
      act(() => store.collapseToolsOnMount());
      expect(result.current.toolView).toEqual({ ...view, collapsed: true });
      expect(result.current.toolActivations).toBe(activations);
      expect(write).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
    }
  });

  it.each([
    721, 1280,
  ])("does nothing to the mounted tool view or storage at %s px", async (width) => {
    const { store, result } = await open({ width, saved: true });
    const view = result.current.toolView;
    const write = rs.spyOn(Storage.prototype, "setItem");
    try {
      act(() => store.collapseToolsOnMount());
      expect(result.current.toolView).toBe(view);
      expect(result.current.toolView.collapsed).toBe(false);
      expect(write).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
    }
  });

  it("does not let passive agent placements open a narrow chat's pane", async () => {
    const { store, result } = await open();
    act(() => {
      store.autoPlaceProjects();
      store.applyAgentPlacement("opening-placement", "calendar");
    });
    expect(result.current.toolView.collapsed).toBe(true);
  });

  it.each([
    721, 1280,
  ])("keeps desktop defaults and saved state at %s px, including after the server loads", async (width) => {
    const { store, result } = await open({ width });
    expect(result.current.toolView).toEqual({ activeId: "files", collapsed: false, unreadIds: [] });
    rs.mocked(fetch).mockResolvedValueOnce(Response.json({ layout }));
    await act(() => store.loadLayoutForSession("opening"));
    expect(result.current.toolView.collapsed).toBe(false);
    for (const collapsed of [false, true]) {
      act(() => store.setActiveSession("other"));
      localStorage.setItem("rome:tool-view:opening", JSON.stringify({ ...savedView, collapsed }));
      act(() => store.setActiveSession("opening"));
      expect(result.current.toolView).toEqual({ ...savedView, collapsed });
      rs.mocked(fetch).mockResolvedValueOnce(Response.json({ layout }));
      await act(() => store.loadLayoutForSession("opening"));
      expect(result.current.toolView).toEqual({ ...savedView, collapsed });
    }
  });
});

describe("placeWidgetsIfSessionActive", () => {
  it("does not apply a delayed widget handoff after the active session changes", async () => {
    const { placeWidgetsIfSessionActive, setActiveSession } = await import("./use-free-cells");

    setActiveSession("chat-a");
    setActiveSession("chat-b");

    expect(
      placeWidgetsIfSessionActive("chat-a", [
        { type: "app", appId: "nav-chat-probe", route: "from-chat-a" },
      ]),
    ).toBe(false);

    expect(localStorage.getItem("rome:free-layout:chat-b")).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("applies a widget handoff when the target session is still active", async () => {
    const { placeWidgetsIfSessionActive, setActiveSession } = await import("./use-free-cells");

    setActiveSession("chat-a");

    expect(
      placeWidgetsIfSessionActive("chat-a", [
        { type: "app", appId: "nav-chat-probe", route: "from-chat-a" },
      ]),
    ).toBe(true);

    const layout = JSON.parse(localStorage.getItem("rome:free-layout:chat-a") ?? "[]") as Array<{
      targetId?: string;
      route?: string;
    }>;
    expect(layout).toEqual([
      expect.objectContaining({
        targetId: "nav-chat-probe",
        route: "from-chat-a",
      }),
    ]);
    expect(fetch).toHaveBeenCalledWith(
      "/api/chat/sessions/chat-a/layout",
      expect.objectContaining({ method: "PUT" }),
    );
  });

  it("keeps the panel collapsed with the handed-off tab unread when chat comes first", async () => {
    const store = await import("./use-free-cells");
    store.setActiveSession("chat-a");
    const { result } = renderHook(() => store.useFreeCells());
    act(() => result.current.addWidget("projects"));
    expect(result.current.toolView.collapsed).toBe(false);

    act(() => {
      store.placeWidgetsIfSessionActive("chat-a", [{ type: "app", appId: "nav-chat-probe" }], {
        chatFirst: true,
      });
    });

    const app = result.current.placements.find((p) => p.targetId === "nav-chat-probe");
    expect(result.current.toolView).toEqual({
      activeId: app?.id,
      collapsed: true,
      unreadIds: [app?.id],
    });

    act(() => result.current.setToolsCollapsed(false));
    expect(result.current.toolView).toEqual({
      activeId: app?.id,
      collapsed: false,
      unreadIds: [],
    });
  });

  it("expands the panel on the handed-off tab by default", async () => {
    const store = await import("./use-free-cells");
    store.setActiveSession("chat-a");
    const { result } = renderHook(() => store.useFreeCells());

    act(() => {
      store.placeWidgetsIfSessionActive("chat-a", [{ type: "app", appId: "nav-chat-probe" }]);
    });

    const app = result.current.placements.find((p) => p.targetId === "nav-chat-probe");
    expect(result.current.toolView).toEqual({
      activeId: app?.id,
      collapsed: false,
      unreadIds: [],
    });
  });
});

describe("view-state tabs", () => {
  const readLayout = (sessionId: string) =>
    JSON.parse(localStorage.getItem(`rome:free-layout:${sessionId}`) ?? "[]") as Array<{
      id: string;
      type: string;
      targetId?: string;
    }>;

  async function setup() {
    const store = await import("./use-free-cells");
    store.setActiveSession("tabs");
    return { store, ...renderHook(() => store.useFreeCells()) };
  }
  const row = (placements: Array<{ type: string; targetId?: string; order: number }>) =>
    [...placements]
      .sort((a, b) => a.order - b.order)
      .map((p) => (p.targetId ? `${p.type}:${p.targetId}` : p.type));

  it("puts every tab in one row, in the order the tabs opened", async () => {
    const { store, result } = await setup();
    act(() => {
      store.autoPlaceApp("notes");
      store.openTab("trace");
      store.autoPlaceProjects();
      store.openTab("tasks", "chat-1");
      store.autoPlaceApp("mail");
    });
    expect(row(result.current.placements)).toEqual([
      "app:notes",
      "trace",
      "projects",
      "tasks:chat-1",
      "app:mail",
    ]);
  });

  it("keeps a view-state tab's place when it opens again on something else", async () => {
    const { store, result } = await setup();
    let first = "";
    act(() => {
      first = store.placeChatWidget("fork-1");
      store.autoPlaceApp("notes");
    });
    let second = "";
    act(() => {
      second = store.openTab("chat", "task-2");
    });
    expect(second).toBe(first);
    expect(row(result.current.placements)).toEqual(["chat:task-2", "app:notes"]);
    expect(result.current.toolView.activeId).toBe(first);
  });

  it("never saves a view-state tab, and leaving the chat closes it", async () => {
    const { store, result } = await setup();
    act(() => {
      store.autoPlaceApp("notes");
      store.placeChatWidget("fork-1");
      store.openTab("trace");
      store.openTab("outputs", "tabs");
    });
    expect(readLayout("tabs")).toEqual([expect.objectContaining({ type: "app" })]);
    const sent = rs
      .mocked(fetch)
      .mock.calls.map(([, init]) => JSON.parse(String((init as RequestInit).body)).layout);
    expect(
      sent.every((layout: Array<{ type: string }>) => layout.every((p) => p.type === "app")),
    ).toBe(true);

    act(() => store.setActiveSession("elsewhere"));
    act(() => store.setActiveSession("tabs"));
    expect(row(result.current.placements)).toEqual(["app:notes"]);
  });

  it("chooses a view-state tab without writing the pane's saved state", async () => {
    const { store, result } = await setup();
    act(() => store.openTab("trace"));
    expect(result.current.toolView.activeId).toBe(result.current.placements[0]!.id);
    expect(result.current.toolView.collapsed).toBe(true);
    expect(localStorage.getItem("rome:tool-view:tabs")).toBeNull();
  });

  it("chooses the right neighbour of a closed tab, or the left one at the end", async () => {
    const { store, result } = await setup();
    act(() => {
      store.autoPlaceApp("notes", undefined, undefined, true);
      store.openTab("trace");
      store.autoPlaceApp("mail");
    });
    const name = () =>
      row(result.current.placements.filter((p) => p.id === result.current.toolView.activeId));
    expect(name()).toEqual(["trace"]);
    act(() => store.closeTab("trace"));
    expect(name()).toEqual(["app:mail"]);
    act(() => result.current.removeWidget(result.current.toolView.activeId!));
    expect(name()).toEqual(["app:notes"]);
  });

  it("drops a chat tile a layout saved before chats became view state", async () => {
    localStorage.setItem(
      "rome:free-layout:old",
      JSON.stringify([
        { id: "w1", type: "chat", targetId: "fork-1", order: 1 },
        { id: "w2", type: "app", targetId: "notes", order: 2 },
      ]),
    );
    const store = await import("./use-free-cells");
    const { result } = renderHook(() => store.useFreeCells());
    act(() => store.setActiveSession("old"));
    expect(row(result.current.placements)).toEqual(["app:notes"]);
  });

  it("keeps the open view-state tabs after a layout the server sends", async () => {
    const store = await import("./use-free-cells");
    const { result } = renderHook(() => store.useFreeCells());
    act(() => store.setActiveSession("served"));
    act(() => store.openTab("trace"));
    act(() =>
      store.applyFirstPageLayout("served", [
        { id: "w1", type: "app", targetId: "notes", order: 4 },
        { id: "w0", type: "chat", targetId: "fork-1", order: 1 },
      ]),
    );
    expect(row(result.current.placements)).toEqual(["app:notes", "trace"]);
    const trace = result.current.placements.find((p) => p.type === "trace")!;
    expect(result.current.toolView.activeId).toBe(trace.id);
  });
});

describe("applyAgentPlacement", () => {
  const readLayout = (sessionId: string) =>
    JSON.parse(localStorage.getItem(`rome:free-layout:${sessionId}`) ?? "[]") as Array<{
      id: string;
      targetId?: string;
      route?: string;
    }>;

  it("skips a replayed placement the layout already applied, keeping in-widget navigation", async () => {
    const store = await import("./use-free-cells");
    store.setActiveSession("replay-chat");

    store.applyAgentPlacement("replay-p1", "notes", "list");
    const [placed] = readLayout("replay-chat");
    store.updatePlacementLink(placed!.id, "detail", undefined);

    store.applyAgentPlacement("replay-p1", "notes", "list");
    expect(readLayout("replay-chat")).toEqual([
      expect.objectContaining({ id: placed!.id, targetId: "notes", route: "detail" }),
    ]);

    // A new placement of the same route is a live re-placement and retargets.
    store.applyAgentPlacement("replay-p2", "notes", "list");
    expect(readLayout("replay-chat")).toEqual([
      expect.objectContaining({ targetId: "notes", route: "list" }),
    ]);
    expect(readLayout("replay-chat")[0]!.id).not.toBe(placed!.id);
  });

  it("places a replay again when a layout load dropped the tile it mounted", async () => {
    const store = await import("./use-free-cells");
    store.setActiveSession("hydrate-chat");
    store.applyAgentPlacement("hydrate-p1", "notes", "list");
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The server then holds a layout saved on another device without the tile.
    rs.mocked(fetch).mockResolvedValueOnce(Response.json({ layout: [] }));
    await store.loadLayoutForSession("hydrate-chat");
    expect(readLayout("hydrate-chat")).toEqual([]);

    store.applyAgentPlacement("hydrate-p1", "notes", "list");
    expect(readLayout("hydrate-chat")).toEqual([
      expect.objectContaining({ targetId: "notes", route: "list" }),
    ]);
  });

  it("applies a placement without an id every time", async () => {
    const store = await import("./use-free-cells");
    store.setActiveSession("legacy-chat");

    store.applyAgentPlacement(undefined, "notes", "list");
    const [first] = readLayout("legacy-chat");
    store.applyAgentPlacement(undefined, "notes", "list");
    expect(readLayout("legacy-chat")[0]!.id).not.toBe(first!.id);
  });

  it("applies a placement to a session's layout even after another layout applied it", async () => {
    const store = await import("./use-free-cells");
    // A pinned chat's turn places into the open workspace, then the guardian
    // opens that chat while its turn still runs and the stream replays.
    store.setActiveSession("workspace-a");
    store.applyAgentPlacement("cross-p1", "notes", "list");
    store.setActiveSession("pinned-b");
    store.applyAgentPlacement("cross-p1", "notes", "list");

    expect(readLayout("workspace-a")).toEqual([expect.objectContaining({ targetId: "notes" })]);
    expect(readLayout("pinned-b")).toEqual([
      expect.objectContaining({ targetId: "notes", route: "list" }),
    ]);
  });
});

// Kept ahead of "layout sync": its last test resets the module registry, after
// which a dynamically imported store would load a second copy of React and its
// hooks would fail inside `renderHook`.
describe("layout from the first messages page", () => {
  const server = [{ id: "files", type: "projects", order: 0 }];
  const readLayout = (sessionId: string) =>
    JSON.parse(localStorage.getItem(`rome:free-layout:${sessionId}`) ?? "[]") as unknown[];
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const puts = () =>
    rs
      .mocked(fetch)
      .mock.calls.filter(([, init]) => init?.method === "PUT")
      .map(([url, init]) => ({ url, layout: JSON.parse(String(init?.body)).layout }));

  async function setup(sessionId: string) {
    const store = await import("./use-free-cells");
    const hook = renderHook(() => store.useFreeCells());
    act(() => store.setActiveSession(sessionId));
    return { store, ...hook };
  }

  it("shows and stores the page's layout without requesting /layout", async () => {
    const { store, result } = await setup("page-chat");
    expect(store.isLayoutLoaded("page-chat")).toBe(false);

    act(() => store.applyFirstPageLayout("page-chat", server));

    expect(result.current.placements).toEqual(server);
    expect(readLayout("page-chat")).toEqual(server);
    expect(store.isLayoutLoaded("page-chat")).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps the cached layout when the page has none", async () => {
    const cached = [{ id: "notes", type: "app", targetId: "notes", order: 0 }];
    localStorage.setItem("rome:free-layout:null-chat", JSON.stringify(cached));
    const { store, result } = await setup("null-chat");

    act(() => store.applyFirstPageLayout("null-chat", null));

    expect(result.current.placements).toEqual(cached);
    expect(store.isLayoutLoaded("null-chat")).toBe(true);
  });

  it("does not erase a tool opened since the session became active", async () => {
    const { store, result } = await setup("edited-chat");
    act(() => result.current.addWidget("desktop"));
    const local = readLayout("edited-chat");

    act(() => store.applyFirstPageLayout("edited-chat", server));

    expect(result.current.placements).toEqual(local);
    expect(readLayout("edited-chat")).toEqual(local);
  });

  it("keeps an unsynced local layout and sends it again instead of the page's", async () => {
    const local = [{ id: "notes", type: "app", targetId: "notes", order: 0 }];
    localStorage.setItem("rome:free-layout:unsynced-chat", JSON.stringify(local));
    localStorage.setItem("rome:free-layout-unsynced:unsynced-chat", "1");
    const { store, result } = await setup("unsynced-chat");

    act(() => store.applyFirstPageLayout("unsynced-chat", server));
    await settle();

    expect(result.current.placements).toEqual(local);
    expect(readLayout("unsynced-chat")).toEqual(local);
    expect(puts()).toEqual([{ url: "/api/chat/sessions/unsynced-chat/layout", layout: local }]);
  });

  it("ignores a layout for a session that is not active", async () => {
    const { store, result } = await setup("active-chat");

    act(() => store.applyFirstPageLayout("background-chat", server));

    expect(result.current.placements).toEqual([]);
    expect(readLayout("background-chat")).toEqual([]);
  });

  it("loses to the draft layout carried into a freshly created session", async () => {
    const store = await import("./use-free-cells");
    const { result } = renderHook(() => store.useFreeCells());
    act(() => store.setActiveSession(null));
    act(() => result.current.addWidget("desktop"));
    const draft = result.current.placements;
    act(() => store.setActiveSession("created-chat"));

    act(() => store.applyFirstPageLayout("created-chat", server));

    expect(result.current.placements).toEqual(draft);
    expect(readLayout("created-chat")).toEqual(draft);
  });
});

describe("layout sync", () => {
  const readLayout = (sessionId: string) =>
    JSON.parse(localStorage.getItem(`rome:free-layout:${sessionId}`) ?? "[]") as unknown[];
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const puts = () =>
    rs
      .mocked(fetch)
      .mock.calls.filter(([, init]) => init?.method === "PUT")
      .map(([url, init]) => ({ url, layout: JSON.parse(String(init?.body)).layout }));
  // Answers GET with `serverLayout` and accepts every PUT.
  const serve = (serverLayout: unknown[]) =>
    rs
      .mocked(fetch)
      .mockImplementation(async (_url, init) =>
        init?.method === "PUT"
          ? new Response(null, { status: 200 })
          : Response.json({ layout: serverLayout }),
      );

  it.each([
    ["the request is rejected", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["the server answers 500", () => Promise.resolve(new Response(null, { status: 500 }))],
  ])("keeps and resends an edit whose save failed when %s", async (_case, failure) => {
    const store = await import("./use-free-cells");
    const { result } = renderHook(() => store.useFreeCells());
    act(() => store.setActiveSession("offline-chat"));
    rs.mocked(fetch).mockImplementationOnce(failure);
    act(() => result.current.addWidget("app", "notes"));
    await settle();
    const local = readLayout("offline-chat");

    act(() => store.setActiveSession("other-chat"));
    act(() => store.setActiveSession("offline-chat"));
    rs.mocked(fetch).mockClear();
    serve([]);
    await act(() => store.loadLayoutForSession("offline-chat"));

    expect(result.current.placements).toEqual(local);
    expect(readLayout("offline-chat")).toEqual(local);
    expect(puts()).toEqual([{ url: "/api/chat/sessions/offline-chat/layout", layout: local }]);
  });

  it("applies the server copy again once a resent save succeeds", async () => {
    const store = await import("./use-free-cells");
    store.setActiveSession("retry-chat");
    rs.mocked(fetch).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    store.autoPlaceApp("notes");
    await settle();
    serve([]);
    await store.loadLayoutForSession("retry-chat");
    await settle();

    const fromOtherDevice = [{ id: "d", type: "desktop", order: 1 }];
    serve(fromOtherDevice);
    await store.loadLayoutForSession("retry-chat");
    expect(readLayout("retry-chat")).toEqual(fromOtherDevice);
  });

  it("sends one save at a time and keeps the local copy until the newest save lands", async () => {
    const store = await import("./use-free-cells");
    store.setActiveSession("busy-chat");
    let respond!: (response: Response) => void;
    rs.mocked(fetch).mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          respond = resolve;
        }),
    );
    store.autoPlaceApp("notes");
    store.autoPlaceProjects();
    store.autoPlaceApp("calendar");
    expect(puts()).toHaveLength(1);

    rs.mocked(fetch).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    respond(new Response(null, { status: 200 }));
    await settle();
    const sent = puts();
    expect(sent).toHaveLength(2);
    expect(sent[1]!.layout).toEqual(readLayout("busy-chat"));

    // The first save succeeded but the newest failed, so the server's copy is
    // still older than the local one.
    serve(sent[0]!.layout);
    await store.loadLayoutForSession("busy-chat");
    expect(readLayout("busy-chat")).toHaveLength(3);
  });

  it("keeps the marker when another tab stored a newer layout during a save", async () => {
    const store = await import("./use-free-cells");
    store.setActiveSession("shared-chat");
    let respond!: (response: Response) => void;
    rs.mocked(fetch).mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          respond = resolve;
        }),
    );
    store.autoPlaceApp("notes");

    // Another tab stores a newer layout, and its own save fails.
    const fromOtherTab = [{ id: "t", type: "desktop", order: 1 }];
    localStorage.setItem("rome:free-layout:shared-chat", JSON.stringify(fromOtherTab));
    respond(new Response(null, { status: 200 }));
    await settle();

    rs.mocked(fetch).mockClear();
    serve([]);
    await store.loadLayoutForSession("shared-chat");
    expect(readLayout("shared-chat")).toEqual(fromOtherTab);
    expect(puts()).toEqual([
      { url: "/api/chat/sessions/shared-chat/layout", layout: fromOtherTab },
    ]);
  });

  it("resends a newer layout another tab saved before this tab's save landed", async () => {
    const store = await import("./use-free-cells");
    store.setActiveSession("race-chat");
    let respond!: (response: Response) => void;
    rs.mocked(fetch).mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          respond = resolve;
        }),
    );
    store.autoPlaceApp("notes");

    // Another tab stores a newer layout and its save lands first, clearing the
    // marker. This tab's older save then overwrites it on the server.
    const fromOtherTab = [{ id: "t", type: "desktop", order: 1 }];
    localStorage.setItem("rome:free-layout:race-chat", JSON.stringify(fromOtherTab));
    localStorage.removeItem("rome:free-layout-unsynced:race-chat");
    const sent = puts()[0]!.layout;
    respond(new Response(null, { status: 200 }));
    await settle();

    rs.mocked(fetch).mockClear();
    serve(sent);
    await store.loadLayoutForSession("race-chat");
    expect(readLayout("race-chat")).toEqual(fromOtherTab);
    expect(puts()).toEqual([{ url: "/api/chat/sessions/race-chat/layout", layout: fromOtherTab }]);
  });

  it("keeps an edit another tab stored during a load whose save failed", async () => {
    const store = await import("./use-free-cells");
    store.setActiveSession("slow-chat");
    let respond!: (response: Response) => void;
    rs.mocked(fetch).mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          respond = resolve;
        }),
    );
    const load = store.loadLayoutForSession("slow-chat");

    // Another tab stores an edit while the GET is in flight, and its save fails.
    const fromOtherTab = [{ id: "t", type: "desktop", order: 1 }];
    localStorage.setItem("rome:free-layout:slow-chat", JSON.stringify(fromOtherTab));
    localStorage.setItem("rome:free-layout-unsynced:slow-chat", "1");
    respond(Response.json({ layout: [] }));
    await load;
    expect(readLayout("slow-chat")).toEqual(fromOtherTab);

    rs.mocked(fetch).mockClear();
    serve([]);
    await store.loadLayoutForSession("slow-chat");
    expect(puts()).toEqual([{ url: "/api/chat/sessions/slow-chat/layout", layout: fromOtherTab }]);
  });

  it("sends a queued save after a save that never settles times out", async () => {
    const timeout = new AbortController();
    const timeoutSpy = rs.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
    const store = await import("./use-free-cells");
    store.setActiveSession("stalled-chat");
    rs.mocked(fetch).mockImplementationOnce(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    );
    store.autoPlaceApp("notes");
    store.autoPlaceProjects();
    expect(puts()).toHaveLength(1);
    expect(timeoutSpy).toHaveBeenCalledWith(15_000);
    timeoutSpy.mockRestore();

    timeout.abort(new DOMException("timed out", "TimeoutError"));
    await settle();
    const sent = puts();
    expect(sent).toHaveLength(2);
    expect(sent[1]!.layout).toEqual(readLayout("stalled-chat"));
  });

  it("does not resend a stored layout older than an edit it failed to store", async () => {
    const store = await import("./use-free-cells");
    store.setActiveSession("quota-chat");
    rs.mocked(fetch).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    store.autoPlaceApp("notes");
    await settle();

    // Storage is full, so the next edit reaches only the server.
    const setItem = Storage.prototype.setItem;
    const full = rs.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (key === "rome:free-layout:quota-chat")
        throw new DOMException("full", "QuotaExceededError");
      setItem.call(this, key, value);
    });
    store.autoPlaceProjects();
    await settle();
    full.mockRestore();
    const saved = puts().at(-1)!.layout;
    expect(saved).toHaveLength(2);

    rs.mocked(fetch).mockClear();
    serve(saved);
    await store.loadLayoutForSession("quota-chat");
    expect(puts()).toEqual([]);
    expect(readLayout("quota-chat")).toEqual(saved);
  });

  it("saves several tiles' links in one request", async () => {
    const store = await import("./use-free-cells");
    store.setActiveSession("flush-chat");
    store.autoPlaceApp("notes");
    store.autoPlaceApp("calendar");
    await settle();
    const [notes, calendar] = readLayout("flush-chat") as Array<{ id: string }>;
    rs.mocked(fetch).mockClear();

    store.updatePlacementLinks([
      { placementId: notes!.id, route: "detail", params: { id: "n1" } },
      { placementId: calendar!.id, route: "week", params: undefined },
    ]);

    expect(puts()).toEqual([
      {
        url: "/api/chat/sessions/flush-chat/layout",
        layout: [
          expect.objectContaining({ targetId: "notes", route: "detail", params: { id: "n1" } }),
          expect.objectContaining({ targetId: "calendar", route: "week" }),
        ],
      },
    ]);
  });

  it.each([
    ["missing", null],
    ["unreadable", "{not json"],
  ])("loads the server copy when the unsynced layout is %s", async (_case, raw) => {
    const store = await import("./use-free-cells");
    store.setActiveSession("stray-chat");
    localStorage.setItem("rome:free-layout-unsynced:stray-chat", "1");
    if (raw === null) localStorage.removeItem("rome:free-layout:stray-chat");
    else localStorage.setItem("rome:free-layout:stray-chat", raw);
    const server = [{ id: "d", type: "desktop", order: 1 }];
    serve(server);
    await store.loadLayoutForSession("stray-chat");

    expect(puts()).toEqual([]);
    expect(readLayout("stray-chat")).toEqual(server);
    expect(localStorage.getItem("rome:free-layout-unsynced:stray-chat")).toBeNull();
  });

  it("resends an unsynced layout after a reload", async () => {
    const before = await import("./use-free-cells");
    before.setActiveSession("reload-chat");
    rs.mocked(fetch).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    before.autoPlaceApp("notes");
    await settle();
    const local = readLayout("reload-chat");

    rs.resetModules();
    const store = await import("./use-free-cells");
    store.setActiveSession("reload-chat");
    rs.mocked(fetch).mockClear();
    serve([]);
    await store.loadLayoutForSession("reload-chat");

    expect(readLayout("reload-chat")).toEqual(local);
    expect(puts()).toEqual([{ url: "/api/chat/sessions/reload-chat/layout", layout: local }]);
  });
});

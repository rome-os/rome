// @rstest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useEffect } from "react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { FileBrowserStoreProvider, useFileBrowserStoreApi } from "./store/context";
import { FileViewHeader, type FileViewHeaderParts, type HostFileActions } from "./FileView";
import { useDocumentLinkInterceptor } from "./hooks/useDocumentLinkInterceptor";
import i18n from "@/i18n";
import { ThemeProvider } from "@/hooks/use-theme";
import { FileBrowserPage } from "@/components/file-browser-page";

// The editor is a heavy lazy module with nothing to say here.
rs.mock("@/components/monaco-file-editor", () => ({
  MonacoFileEditor: ({ path, modelPath }: { path: string; modelPath?: string }) => (
    <div data-testid="editor" data-path={path} data-model={modelPath ?? path} />
  ),
}));

const NOTES = "projects/demo/notes.md";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(() => {
  cleanup();
  rs.unstubAllGlobals();
});

function json(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function stubApi() {
  rs.stubGlobal(
    "fetch",
    rs.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/projects/tree") {
        return json([
          {
            name: "demo",
            path: "projects/demo",
            type: "directory",
            children: [{ name: "notes.md", path: NOTES, type: "file" }],
          },
        ]);
      }
      if (url.pathname === "/api/projects/file") {
        return json({
          assetUrl: null,
          content: "# Notes",
          editable: true,
          kind: "text",
          mimeType: "text/markdown",
          path: NOTES,
          size: 7,
        });
      }
      return new Response("{}", { status: 404 });
    }),
  );
}

/** The labels of the open menu's entries, in order. */
function menuItems(): string[] {
  return screen.getAllByRole("menuitem").map((item) => item.textContent ?? "");
}

function renderBrowser(
  singleFile: boolean,
  fileHeader?: (parts: FileViewHeaderParts) => ReactNode,
  useHostActions?: HostFileActions,
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ThemeProvider>
        <MemoryRouter>
          <FileBrowserPage
            apiBasePath="/api/projects"
            embedded
            externalSelection={{ path: NOTES, type: "file" }}
            logicalRootPath="projects"
            rootLabel="Projects"
            searchPlaceholder="Search projects"
            singleFile={singleFile}
            fileHeader={fileHeader}
            useHostActions={useHostActions}
          />
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>,
  );
}

describe("FileBrowserPage singleFile", () => {
  it("shows only the file: no tree, no file list, no way back to them", async () => {
    stubApi();
    renderBrowser(true);
    await screen.findByTestId("editor");
    expect(screen.queryByPlaceholderText("Search projects")).toBeNull();
    expect(screen.queryByRole("button", { name: "Back to files" })).toBeNull();
    expect(screen.queryByText("demo")).toBeNull();
    // The host names the file and offers its download; Save and the menu stay.
    expect(screen.queryByText("notes.md")).toBeNull();
    expect(screen.queryByText(/text\/markdown/)).toBeNull();
    expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Actions for notes.md" }));
    expect(menuItems()).toEqual(["History"]);
  });

  it("draws the host's header with the file's own parts, and no header of its own", async () => {
    stubApi();
    renderBrowser(true, ({ controls, actions }) => (
      <div data-testid="host-header">
        {controls}
        {actions.map((action) => (
          <span key={action.key}>{action.label}</span>
        ))}
      </div>
    ));
    await screen.findByTestId("editor");
    const header = screen.getByTestId("host-header");
    expect(screen.getByRole("button", { name: "Save" }).closest("[data-testid=host-header]")).toBe(
      header,
    );
    expect(screen.getAllByRole("button", { name: "Save" })).toHaveLength(1);
    expect(within(header).getByText("History")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Actions for/ })).toBeNull();
  });

  it("opens a Markdown file in the editor, not the rendered preview", async () => {
    stubApi();
    renderBrowser(true);
    await screen.findByTestId("editor");
    await waitFor(() => expect(screen.getByRole("button", { name: "Save" })).toBeTruthy());
  });

  it("keeps its own editor model, so closing it leaves the full browser's editor whole", async () => {
    stubApi();
    renderBrowser(true);
    const single = await screen.findByTestId("editor");
    // It saves to the file, under a model key no other browser uses.
    expect(single.getAttribute("data-path")).toBe(NOTES);
    expect(single.getAttribute("data-model")).toBe(`single-file/${NOTES}`);
    cleanup();

    stubApi();
    renderBrowser(false);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Actions for notes.md" }));
    await user.click(screen.getByRole("menuitem", { name: "Edit" }));
    const full = await screen.findByTestId("editor");
    expect(full.getAttribute("data-model")).toBe(NOTES);
  });

  it("shows Save and Done only while a Markdown file is edited", async () => {
    stubApi();
    renderBrowser(false);
    const user = userEvent.setup();
    const menu = await screen.findByRole("button", { name: "Actions for notes.md" });
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    await user.click(menu);
    expect(menuItems()).toEqual(["Edit", "Copy path", "Download", "History"]);
    await user.click(screen.getByRole("menuitem", { name: "Edit" }));
    expect(await screen.findByRole("button", { name: "Save" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save" })).toBeNull());
    await user.click(screen.getByRole("button", { name: "Actions for notes.md" }));
    expect(menuItems()[0]).toBe("Edit");
  });

  it("settles unsaved edits before Done leaves the editor, and stays when told to", async () => {
    stubApi();
    // Reaches the browser's store from inside it, through the host's hook.
    let api: ReturnType<typeof useFileBrowserStoreApi> | null = null;
    const useCapture: HostFileActions = () => {
      api = useFileBrowserStoreApi();
      return { actions: [] };
    };
    renderBrowser(false, undefined, useCapture);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Actions for notes.md" }));
    await user.click(screen.getByRole("menuitem", { name: "Edit" }));
    await screen.findByTestId("editor");
    const settle = rs.fn(async () => false);
    if (!api) throw new Error("no store");
    const store: NonNullable<typeof api> = api;
    store.setState((state) => ({
      file: { ...state.file, resolveUnsavedEditsBeforeLeaving: settle },
    }));
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(settle).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
    settle.mockResolvedValue(true);
    await user.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save" })).toBeNull());
  });

  it("leaves out an entry that needs the file saved while it has unsaved edits", async () => {
    stubApi();
    const shared = rs.fn();
    let api: ReturnType<typeof useFileBrowserStoreApi> | null = null;
    const useHostActions: HostFileActions = () => {
      api = useFileBrowserStoreApi();
      return {
        actions: [
          { key: "share", label: "Share", icon: null, needsSaved: true, onSelect: shared },
          { key: "stop", label: "Stop sharing", icon: null, onSelect: () => {} },
        ],
      };
    };
    renderBrowser(false, undefined, useHostActions);
    const user = userEvent.setup();
    const menu = await screen.findByRole("button", { name: "Actions for notes.md" });
    if (!api) throw new Error("no store");
    const store: NonNullable<typeof api> = api;
    const entries = async () => {
      await user.click(menu);
      const labels = menuItems();
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      return labels;
    };
    // Unsaved edits, then a save under way: no Share, and nothing is saved for it.
    store.setState((state) => ({ file: { ...state.file, content: "# Notes, edited" } }));
    expect(await entries()).toEqual(["Edit", "Copy path", "Download", "Stop sharing", "History"]);
    store.setState((state) => ({
      file: { ...state.file, content: state.file.lastDiskContent, saving: true },
    }));
    expect(await entries()).not.toContain("Share");
    const puts = (
      fetch as unknown as { mock: { calls: [RequestInfo | URL, RequestInit?][] } }
    ).mock.calls.filter(([, init]) => init?.method === "PUT");
    expect(puts).toHaveLength(0);
    // Saved: Share is back and runs as it is.
    store.setState((state) => ({ file: { ...state.file, saving: false } }));
    await user.click(menu);
    await user.click(screen.getByRole("menuitem", { name: "Share" }));
    expect(shared).toHaveBeenCalledTimes(1);
  });

  it("adds the host's entries to the file's menu before History, and reads them again on open", async () => {
    stubApi();
    const opened = rs.fn();
    const asked: (string | null)[] = [];
    const useHostActions: HostFileActions = (path) => {
      asked.push(path);
      return {
        actions: [{ key: "share", label: "Share", icon: null, onSelect: () => {} }],
        element: <div data-testid="host-dialog" />,
        onOpen: opened,
      };
    };
    renderBrowser(false, undefined, useHostActions);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Actions for notes.md" }));
    expect(menuItems()).toEqual(["Edit", "Copy path", "Download", "Share", "History"]);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(asked).toContain(NOTES);
    expect(screen.getByTestId("host-dialog")).toBeTruthy();
  });

  it("keeps the tree and the file list where nothing asks for one file", async () => {
    stubApi();
    renderBrowser(false);
    expect((await screen.findAllByPlaceholderText("Search projects")).length).toBeGreaterThan(0);
    expect(await screen.findByText("demo")).toBeTruthy();
    // The header names the file and path and offers its download, as ever.
    expect(screen.getAllByText("notes.md").length).toBeGreaterThan(0);
    expect(screen.getByText(/text\/markdown/)).toBeTruthy();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Actions for notes.md" }));
    expect(screen.getByRole("menuitem", { name: "Download" })).toBeTruthy();
  });
});

describe("FileViewHeader autosave status", () => {
  const file = {
    assetUrl: null,
    content: "a",
    editable: true,
    kind: "text" as const,
    mimeType: "text/plain",
    path: "projects/demo/a.txt",
    size: 1,
  };

  function renderHeader(singleFile: boolean) {
    const config = {
      apiBasePath: "/api/projects",
      logicalRootPath: "projects",
      rootLabel: "projects",
      initialSelectedFolderPath: null,
      queryClient: new QueryClient(),
      navigate: rs.fn(),
      getRouteSnapshot: () => ({ pathname: "/", search: "", hash: "" }),
      t: i18n.getFixedT("en", "files"),
      embedded: true,
      autoSave: () => ({ delayMs: 2000 }),
    };
    function Seed() {
      const api = useFileBrowserStoreApi();
      useEffect(() => {
        api.setState((state) => ({
          selection: { ...state.selection, selectedPath: file.path },
          file: { ...state.file, selectedFile: file, content: "a", autoSaveState: "saved" },
        }));
      }, [api]);
      return null;
    }
    return render(
      <FileBrowserStoreProvider config={config}>
        <Seed />
        <FileViewHeader singleFile={singleFile} />
      </FileBrowserStoreProvider>,
    );
  }

  it("says it saved at any width in a single-file browser", async () => {
    renderHeader(true);
    const label = await screen.findByText("Autosaved");
    expect(label.className).not.toContain("hidden");
    expect(screen.queryByText("a.txt")).toBeNull();
  });

  it("keeps it for wide panels in a browser with a file list", async () => {
    renderHeader(false);
    const label = await screen.findByText("Autosaved");
    expect(label.className).toContain("hidden");
    expect(label.className).toContain("@min-[1024px]/fb:inline");
    expect(screen.getByText("a.txt")).toBeTruthy();
  });
});

describe("a file dropped on the browser", () => {
  const dropped = new File(["x"], "dropped.txt", { type: "text/plain" });
  const drop = (target: Element) =>
    fireEvent.drop(target, {
      dataTransfer: {
        types: ["Files"],
        files: [dropped],
        items: [
          {
            webkitGetAsEntry: () => ({
              isFile: true,
              isDirectory: false,
              fullPath: "/dropped.txt",
              file: (done: (file: File) => void) => done(dropped),
            }),
          },
        ],
        dropEffect: "",
      },
    });
  // Uploads go out as an XHR POST, which the stub only counts.
  let posts = 0;
  const realOpen = XMLHttpRequest.prototype.open;
  const realSend = XMLHttpRequest.prototype.send;
  beforeEach(() => {
    posts = 0;
    XMLHttpRequest.prototype.open = function (method: string) {
      if (method === "POST") posts += 1;
    } as typeof XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.send = () => undefined;
  });
  afterEach(() => {
    XMLHttpRequest.prototype.open = realOpen;
    XMLHttpRequest.prototype.send = realSend;
  });
  const uploads = () => Array.from({ length: posts });

  it("uploads nothing in a single-file browser", async () => {
    stubApi();
    const { container } = renderBrowser(true);
    await screen.findByTestId("editor");
    drop(container.querySelector("main") as Element);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(uploads()).toHaveLength(0);
  });

  it("is uploaded to the folder as ever where there is a file list", async () => {
    stubApi();
    const { container } = renderBrowser(false);
    await screen.findAllByPlaceholderText("Search projects");
    drop(container.querySelector("main") as Element);
    await waitFor(() => expect(uploads().length).toBeGreaterThan(0));
  });
});

describe("a chat link clicked with edits unsaved", () => {
  const config = {
    apiBasePath: "/api/projects",
    logicalRootPath: "projects",
    rootLabel: "projects",
    initialSelectedFolderPath: null,
    queryClient: new QueryClient(),
    navigate: rs.fn(),
    getRouteSnapshot: () => ({ pathname: "/", search: "", hash: "" }),
    t: i18n.getFixedT("en", "files"),
    embedded: true,
  };
  let dirty = true;

  function Where() {
    return <output data-testid="where">{useLocation().pathname}</output>;
  }
  function Page({ handBack, onLink }: { handBack: boolean; onLink: () => void }) {
    const api = useFileBrowserStoreApi();
    useEffect(() => {
      // Unsaved edits that settle when asked, as an autosave flush does.
      api.setState((state) => ({
        file: {
          ...state.file,
          hasUnsavedEdits: () => dirty,
          resolveUnsavedEditsBeforeLeaving: async () => {
            dirty = false;
            return true;
          },
        },
      }));
    }, [api]);
    useDocumentLinkInterceptor({ handBack });
    return (
      <a
        href="/chat/other"
        onClick={(event) => {
          // As a chat link does: it opens the output itself.
          event.preventDefault();
          onLink();
        }}
      >
        link
      </a>
    );
  }
  function setup(handBack: boolean, onLink: () => void) {
    dirty = true;
    render(
      <MemoryRouter>
        <FileBrowserStoreProvider config={config}>
          <Page handBack={handBack} onLink={onLink} />
        </FileBrowserStoreProvider>
        <Where />
      </MemoryRouter>,
    );
  }

  it("goes back to the link's own handler once settled, and does not navigate", async () => {
    const onLink = rs.fn();
    setup(true, onLink);
    fireEvent.click(screen.getByText("link"));
    await waitFor(() => expect(onLink).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId("where").textContent).toBe("/");
  });

  it("still navigates to the href where the browser owns the page", async () => {
    const onLink = rs.fn();
    setup(false, onLink);
    fireEvent.click(screen.getByText("link"));
    await waitFor(() => expect(screen.getByTestId("where").textContent).toBe("/chat/other"));
    expect(onLink).not.toHaveBeenCalled();
  });
});

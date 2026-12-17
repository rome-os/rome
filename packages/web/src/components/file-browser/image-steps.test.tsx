// @rstest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import i18n from "@/i18n";
import { ThemeProvider } from "@/hooks/use-theme";
import { FileBrowserPage } from "@/components/file-browser-page";

rs.mock("@/components/monaco-file-editor", () => ({
  MonacoFileEditor: () => <div data-testid="editor" />,
}));

const FOLDER = "projects/demo";
const A = `${FOLDER}/a.png`;
const B = `${FOLDER}/b.jpg`;
const C = `${FOLDER}/c.webp`;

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

/** A folder holding three pictures, with a note and a subfolder between them. */
function stubApi(pictures = [A, B, C]) {
  const children = [
    { name: "art", path: `${FOLDER}/art`, type: "directory" },
    ...pictures.map((path) => ({ name: path.split("/").pop(), path, type: "file" })),
    { name: "b.md", path: `${FOLDER}/b.md`, type: "file" },
  ].sort((left, right) => left.name!.localeCompare(right.name!));
  rs.stubGlobal(
    "fetch",
    rs.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/projects/tree") {
        if (url.searchParams.get("path") === FOLDER) return json(children);
        return json([{ name: "demo", path: FOLDER, type: "directory", children }]);
      }
      if (url.pathname === "/api/projects/file") {
        const path = url.searchParams.get("path") ?? "";
        return json({
          assetUrl: `/files/${path}`,
          content: null,
          editable: false,
          kind: "image",
          mimeType: "image/png",
          path,
          size: 10,
        });
      }
      return new Response("{}", { status: 404 });
    }),
  );
}

function renderBrowser(path: string, { inSheet = false } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const browser = (
    <FileBrowserPage
      apiBasePath="/api/projects"
      embedded
      externalSelection={{ path, type: "file" }}
      logicalRootPath="projects"
      rootLabel="Projects"
      searchPlaceholder="Search projects"
    />
  );
  return render(
    <QueryClientProvider client={client}>
      <ThemeProvider>
        <MemoryRouter>
          {inSheet ? (
            // Like the chat's memory sheet: a dialog that keeps focus on itself
            // or on a header link beside the browser.
            <div role="dialog" tabIndex={-1} data-testid="sheet">
              <a href="/memory">Open page</a>
              {browser}
            </div>
          ) : (
            browser
          )}
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>,
  );
}

const shown = () => screen.getByRole("img").getAttribute("alt");
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;

describe("stepping through a folder's pictures", () => {
  it("moves to the picture before or after by the arrow keys, skipping other files", async () => {
    stubApi();
    renderBrowser(B);
    await waitFor(() => expect(shown()).toBe(B));
    await screen.findByRole("button", { name: "Next picture" });

    fireEvent.keyDown(document.body, { key: "ArrowRight" });
    await waitFor(() => expect(shown()).toBe(C));
    // The last picture is the end: no wrapping round to the first.
    fireEvent.keyDown(document.body, { key: "ArrowRight" });
    expect(shown()).toBe(C);

    fireEvent.keyDown(document.body, { key: "ArrowLeft" });
    await waitFor(() => expect(shown()).toBe(B));
    fireEvent.keyDown(document.body, { key: "ArrowLeft" });
    await waitFor(() => expect(shown()).toBe(A));
  });

  it("offers buttons to tap, turned off at the first and the last picture", async () => {
    stubApi();
    renderBrowser(A);
    await waitFor(() => expect(shown()).toBe(A));
    await waitFor(() => expect(button("Previous picture").disabled).toBe(true));
    fireEvent.click(button("Next picture"));
    await waitFor(() => expect(shown()).toBe(B));
    expect(button("Previous picture").disabled).toBe(false);
    fireEvent.click(button("Next picture"));
    await waitFor(() => expect(shown()).toBe(C));
    expect(button("Next picture").disabled).toBe(true);
  });

  it("leaves the keys alone while typing or with a modifier held", async () => {
    stubApi();
    renderBrowser(A);
    await screen.findByRole("button", { name: "Next picture" });
    fireEvent.keyDown(screen.getByPlaceholderText("Search projects"), { key: "ArrowRight" });
    fireEvent.keyDown(document.body, { key: "ArrowRight", metaKey: true });
    fireEvent.keyDown(document.body, { key: "ArrowRight", shiftKey: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(shown()).toBe(A);
  });

  it("leaves a key aimed at another pane alone, and steps on one aimed at the browser", async () => {
    stubApi();
    renderBrowser(A);
    await screen.findByRole("button", { name: "Next picture" });
    // Another pane beside the browser, such as a chat in the workspace grid.
    const elsewhere = document.createElement("button");
    document.body.append(elsewhere);
    const outside = fireEvent.keyDown(elsewhere, { key: "ArrowRight" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(shown()).toBe(A);
    // The key keeps its own job there, such as scrolling.
    expect(outside).toBe(true);
    elsewhere.remove();

    fireEvent.keyDown(button("Previous picture"), { key: "ArrowRight" });
    await waitFor(() => expect(shown()).toBe(B));
  });

  it("steps in a sheet whose focus sits on the sheet or its header link", async () => {
    stubApi();
    renderBrowser(A, { inSheet: true });
    await screen.findByRole("button", { name: "Next picture" });
    fireEvent.keyDown(screen.getByTestId("sheet"), { key: "ArrowRight" });
    await waitFor(() => expect(shown()).toBe(B));
    fireEvent.keyDown(screen.getByRole("link", { name: "Open page" }), { key: "ArrowRight" });
    await waitFor(() => expect(shown()).toBe(C));
  });

  it("steps a picture opened from a link in a folder the tree has not loaded yet", async () => {
    const deep = "projects/demo/assets/photos";
    const pictures = [`${deep}/a.png`, `${deep}/b.png`];
    rs.stubGlobal(
      "fetch",
      rs.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), "http://localhost");
        if (url.pathname === "/api/projects/tree") {
          // Like the server, a folder past the asked depth comes with no children.
          const folders: Record<string, unknown[]> = {
            projects: [
              {
                name: "demo",
                path: FOLDER,
                type: "directory",
                children: [{ name: "assets", path: `${FOLDER}/assets`, type: "directory" }],
              },
            ],
            [FOLDER]: [{ name: "assets", path: `${FOLDER}/assets`, type: "directory" }],
            [`${FOLDER}/assets`]: [{ name: "photos", path: deep, type: "directory" }],
            [deep]: pictures.map((path) => ({ name: path.split("/").pop(), path, type: "file" })),
          };
          return json(folders[url.searchParams.get("path") ?? "projects"] ?? []);
        }
        if (url.pathname === "/api/projects/file") {
          const path = url.searchParams.get("path") ?? "";
          return json({
            assetUrl: `/files/${path}`,
            content: null,
            editable: false,
            kind: "image",
            mimeType: "image/png",
            path,
            size: 10,
          });
        }
        return new Response("{}", { status: 404 });
      }),
    );
    renderBrowser(pictures[0]!);
    await waitFor(() => expect(shown()).toBe(pictures[0]));
    fireEvent.click(await screen.findByRole("button", { name: "Next picture" }));
    await waitFor(() => expect(shown()).toBe(pictures[1]));
  });

  it("shows no arrows for the only picture in its folder", async () => {
    stubApi([A]);
    renderBrowser(A);
    await waitFor(() => expect(shown()).toBe(A));
    await screen.findByText("b.md");
    expect(screen.queryByRole("button", { name: "Next picture" })).toBeNull();
  });
});

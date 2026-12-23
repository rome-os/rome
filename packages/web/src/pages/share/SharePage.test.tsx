// @rstest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { cleanup, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import "@/i18n";
import { ThemeProvider } from "@/hooks/use-theme";
import { fetchSharedChat } from "@/lib/chat-api";
import type { SharedChatFile } from "@rome/api-types/shares";
import SharePage from "./SharePage";

rs.mock("@/lib/chat-api", () => ({ fetchSharedChat: rs.fn() }));
const robots = () => document.head.querySelector('meta[name="robots"]')?.getAttribute("content");

const renderAt = (token: string, path = "") =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <ThemeProvider>
        <MemoryRouter initialEntries={[`/share/${token}${path}`]}>
          <Routes>
            <Route path="/share/:token" element={<SharePage />} />
            <Route path="/share/:token/files/:fileId" element={<SharePage />} />
          </Routes>
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>,
  );

beforeEach(() => {
  rs.stubGlobal("IntersectionObserver", undefined);
  rs.stubGlobal(
    "matchMedia",
    rs.fn((query: string) => ({
      matches: false,
      media: query,
      addEventListener: rs.fn(),
      removeEventListener: rs.fn(),
    })),
  );
  rs.mocked(fetchSharedChat).mockResolvedValue({
    id: "tok",
    title: "Day one",
    snapshot: {
      mainSessionId: "s",
      messages: [
        {
          id: "m1",
          sessionId: "s",
          turnId: "t1",
          role: "assistant",
          content: JSON.stringify([{ type: "text", content: "Day one: walk the Alfama." }]),
          createdAt: "2026-11-10T10:00:00.000Z",
        },
      ],
      traces: {},
    },
    layout: [],
  });
});
afterEach(() => {
  cleanup();
  rs.clearAllMocks();
  rs.unstubAllGlobals();
});

describe("SharePage", () => {
  it("keeps search engines out only while it is mounted", async () => {
    const page = renderAt("tok");
    await screen.findByText("Day one: walk the Alfama.");
    expect(screen.getByRole("heading", { level: 1, name: "Day one" })).toBeTruthy();
    expect(robots()).toBe("noindex, nofollow");
    page.unmount();
    expect(robots()).toBeUndefined();
  });

  describe("files the messages link", () => {
    const picture = "/api/assets/0f3c2a9d7b1e4c6a8d5f2b7e9a1c3d4e.png";
    const carry = (id: string, name: string, fileKind: "image" | "pdf", links: string[]) => ({
      id,
      name,
      fileKind,
      mimeType: fileKind === "image" ? "image/png" : "application/pdf",
      size: 2048,
      copiedAt: "2026-12-22T10:00:00.000Z",
      links,
      contentUrl: `/api/share/tok/files/${id}`,
    });
    const shareText = (text: string, files?: SharedChatFile[]) =>
      rs.mocked(fetchSharedChat).mockResolvedValue({
        id: "tok",
        title: "Trip",
        snapshot: {
          mainSessionId: "s",
          messages: [
            {
              id: "a1",
              sessionId: "s",
              turnId: "t1",
              role: "assistant",
              content: JSON.stringify([{ type: "text", content: text }]),
              createdAt: "2026-11-10T10:00:00.000Z",
            },
          ],
          traces: {},
        },
        layout: [],
        files,
      });

    it("open the copies the link carries, and say when one was not shared", async () => {
      shareText(
        `Here: [plan](/projects/trip/%E8%AE%A1%E5%88%92.pdf) and [notes](/memory/notes.md)\n\n![Map](${picture})\n\n![Old](/projects/trip/old.png)`,
        [
          carry("1.pdf", "计划.pdf", "pdf", ["/projects/trip/计划.pdf"]),
          carry("2.png", "map.png", "image", [picture]),
        ],
      );
      renderAt("tok");
      const plan = await screen.findByRole("link", { name: "plan" });
      expect(plan.getAttribute("href")).toBe("/share/tok/files/1.pdf");
      expect(screen.getByAltText("Map").getAttribute("src")).toBe(
        "/api/share/tok/files/2.png?w=900",
      );
      expect(screen.queryByRole("link", { name: /notes/ })).toBeNull();
      expect(screen.getAllByText(/Not shared/)).toHaveLength(2);
      expect(screen.queryByAltText("Old")).toBeNull();
    });

    it("keep a picture that links a file, which opens only a file the link carries", async () => {
      const pdf = "/api/assets/0f3c2a9d7b1e4c6a8d5f2b7e9a1c3d4e.pdf";
      const cover = carry("1.png", "cover.png", "image", ["/projects/trip/cover.png"]);
      const text = `[![Cover](/projects/trip/cover.png)](${pdf})`;
      shareText(text, [cover]);
      renderAt("tok");
      expect(await screen.findByAltText("Cover")).toBeTruthy();
      expect(screen.queryByRole("link", { name: /Cover/ })).toBeNull();
      cleanup();

      shareText(text, [cover, carry("2.pdf", "trip.pdf", "pdf", [pdf])]);
      renderAt("tok");
      const link = await screen.findByRole("link", { name: "Cover" });
      expect(link.getAttribute("href")).toBe("/share/tok/files/2.pdf");
    });

    it("read as not shared on a link made before links carried files", async () => {
      shareText("[`plan`](/projects/trip/plan.pdf), [Studio](https://example.com)");
      renderAt("tok");
      expect(await screen.findByText(/Not shared/)).toBeTruthy();
      expect(screen.queryByRole("link", { name: "plan" })).toBeNull();
      expect(screen.getByRole("link", { name: /Studio/ })).toBeTruthy();
    });

    it("show on a page of their own that leads back to the chat", async () => {
      shareText("[plan](/projects/trip/plan.pdf)", [
        carry("1.pdf", "plan.pdf", "pdf", ["/projects/trip/plan.pdf"]),
      ]);
      const page = renderAt("tok", "/files/1.pdf");
      expect(await screen.findByRole("heading", { name: "plan.pdf" })).toBeTruthy();
      expect(document.querySelector("iframe")?.getAttribute("src")).toBe(
        "/api/share/tok/files/1.pdf",
      );
      expect(screen.getByRole("link", { name: "Trip" }).getAttribute("href")).toBe("/share/tok");
      page.unmount();
      renderAt("tok", "/files/9.pdf");
      expect(await screen.findByText("This link doesn't open")).toBeTruthy();
    });
  });

  it("puts Rome's mark and tagline, linking to Rome's site, in one header", async () => {
    renderAt("tok");
    await screen.findByText("Day one: walk the Alfama.");
    const header = screen.getByRole("banner");
    const mark = within(header).getByRole("link", { name: /^Rome/ });
    expect(mark.getAttribute("href")).toBe("https://romeos.cc");
    expect(mark.textContent).toContain("Your personal assistant");
    expect(mark.getAttribute("target")).toBe("_blank");
    expect(mark.getAttribute("rel")).toBe("noopener");
    expect(within(header).getAllByRole("link")).toHaveLength(1);
    expect(screen.queryByRole("contentinfo")).toBeNull();
  });

  it("labels the agent by the name the chat showed, not the header's Rome", async () => {
    rs.mocked(fetchSharedChat).mockResolvedValue({
      id: "tok",
      title: "Trip",
      snapshot: {
        mainSessionId: "s",
        agentName: "Milo",
        messages: [
          {
            id: "a1",
            sessionId: "s",
            turnId: "t1",
            role: "assistant",
            content: JSON.stringify([{ type: "text", content: "Day one: walk the Alfama." }]),
            createdAt: "2026-11-10T10:00:00.000Z",
          },
        ],
        traces: {},
      },
      layout: [],
    });
    renderAt("tok");
    await screen.findByText("Day one: walk the Alfama.");
    expect(screen.getByText("Milo")).toBeTruthy();
    // Only the header's.
    expect(screen.getAllByText("Rome")).toHaveLength(1);
  });

  it("falls back to Rome for the agent on a share that froze no name", async () => {
    renderAt("tok");
    await screen.findByText("Day one: walk the Alfama.");
    // The header's, and the agent's sender row.
    expect(screen.getAllByText("Rome")).toHaveLength(2);
  });

  it("shows a task chat card by its title, with no link and no signed-in call", async () => {
    const fetchSpy = rs.fn(() => Promise.resolve(new Response("{}", { status: 401 })));
    rs.stubGlobal("fetch", fetchSpy);
    rs.mocked(fetchSharedChat).mockResolvedValue({
      id: "tok",
      title: "Trip",
      snapshot: {
        mainSessionId: "s",
        messages: [
          {
            id: "a1",
            sessionId: "s",
            turnId: "t1",
            role: "assistant",
            content: JSON.stringify([
              { type: "text", content: "Day one: walk the Alfama." },
              { type: "task_chat", chatId: "task-1", title: "Book a hotel" },
            ]),
            createdAt: "2026-11-10T10:00:00.000Z",
          },
        ],
        traces: {},
      },
      layout: [],
    });
    renderAt("tok");
    expect(await screen.findByText("Book a hotel")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Open" })).toBeNull();
    expect(document.querySelector('a[href="/chat/task-1"]')).toBeNull();
    // Nothing reads the signed-in chat API.
    expect(fetchSpy.mock.calls.map(([url]) => String(url))).not.toContainEqual(
      expect.stringContaining("/api/chat"),
    );
  });

  it("shows no trace from a share made before shares stopped carrying them", async () => {
    rs.mocked(fetchSharedChat).mockResolvedValue({
      id: "tok",
      title: "Trip",
      snapshot: {
        mainSessionId: "s",
        messages: [
          {
            id: "tr",
            sessionId: "s",
            turnId: "t1",
            role: "trace",
            content: "",
            createdAt: "2026-11-10T09:59:59.000Z",
            traceSummary: {
              distinctApps: [],
              totalSteps: 3,
              invocationCounts: {},
            },
          } as never,
          {
            id: "a1",
            sessionId: "s",
            turnId: "t1",
            role: "assistant",
            content: JSON.stringify([{ type: "text", content: "Day one: walk the Alfama." }]),
            createdAt: "2026-11-10T10:00:00.000Z",
          },
        ],
        traces: {},
      },
      layout: [],
    });
    renderAt("tok");
    await screen.findByText("Day one: walk the Alfama.");
    expect(screen.queryByText(/3 steps?/i)).toBeNull();
  });

  it("shows each message without its time or copy button", async () => {
    rs.mocked(fetchSharedChat).mockResolvedValue({
      id: "tok",
      title: "Trip",
      snapshot: {
        mainSessionId: "s",
        messages: [
          {
            id: "u1",
            sessionId: "s",
            turnId: "t1",
            role: "user",
            content: JSON.stringify([{ type: "text", content: "Plan day one." }]),
            createdAt: "2026-11-10T09:59:00.000Z",
          },
          {
            id: "m1",
            sessionId: "s",
            turnId: "t1",
            role: "assistant",
            content: JSON.stringify([{ type: "text", content: "Day one: walk the Alfama." }]),
            createdAt: "2026-11-10T10:00:00.000Z",
          },
        ],
        traces: {},
      },
      layout: [],
    });
    const page = renderAt("tok");
    await screen.findByText("Day one: walk the Alfama.");
    expect(screen.getByText("Plan day one.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Copy message" })).toBeNull();
    expect(page.container.querySelector("time")).toBeNull();
  });

  it("keeps the branding and noindex on an unavailable link", async () => {
    rs.mocked(fetchSharedChat).mockResolvedValue(null);
    renderAt("gone");
    await screen.findByText("This link doesn't open");
    expect(robots()).toBe("noindex, nofollow");
    expect(within(screen.getByRole("banner")).getByRole("link", { name: /^Rome/ })).toBeTruthy();
  });

  const file = (
    name: string,
    fileKind: "image" | "text" | "binary",
    mimeType: string,
    size = 2048,
  ) => ({
    id: "tok",
    kind: "file" as const,
    title: name,
    file: { name, fileKind, mimeType, size, copiedAt: "2026-12-18T10:00:00.000Z" },
    contentUrl: "/api/share/tok/file",
  });

  it("shows a shared picture with a download", async () => {
    rs.mocked(fetchSharedChat).mockResolvedValue(file("chart.png", "image", "image/png"));
    renderAt("tok");
    expect(await screen.findByRole("heading", { name: "chart.png" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "chart.png" }).getAttribute("src")).toBe(
      "/api/share/tok/file",
    );
    expect(screen.getByText("2 kB · As of Dec 18, 2026")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Download" }).getAttribute("href")).toBe(
      "/api/share/tok/file?download=1",
    );
  });

  it("formats only the shared Markdown without opening links or loading embedded content", async () => {
    rs.mocked(fetchSharedChat).mockResolvedValue(file("HANDOFF.md", "text", "text/markdown"));
    const content = [
      "# Handoff",
      "",
      "**Next**",
      "",
      "[read](/projects/private.md) ![logo](https://example.org/logo.png)",
      "",
      "![local](/api/assets/private.png)",
      "",
      '<img src="https://example.org/pixel">',
      "",
      '<iframe src="/projects/private.md"></iframe>',
      "",
      "<script>alert(1)</script>",
    ].join("\n");
    const fetchCopy = rs.fn().mockResolvedValue(new Response(content, { status: 206 }));
    rs.stubGlobal("fetch", fetchCopy);
    renderAt("tok");
    expect(await screen.findByRole("heading", { name: "Handoff" })).toBeTruthy();
    const main = screen.getByRole("main");
    expect(main.querySelector("strong, [data-streamdown=strong]")?.textContent).toBe("Next");
    expect(main.textContent).toContain("logo");
    expect(main.querySelector("img, iframe, script, svg image")).toBeNull();
    expect(within(main).getAllByRole("link")).toEqual([
      screen.getByRole("link", { name: "Download" }),
    ]);
    expect(fetchCopy).toHaveBeenCalledTimes(1);
    expect(fetchCopy).toHaveBeenCalledWith(
      "/api/share/tok/file",
      expect.objectContaining({ cache: "no-store", headers: { Range: "bytes=0-1048576" } }),
    );
  });

  it("resolves references across blocks and preserves a literal wildcard at the end", async () => {
    const content = "![Logo][pic]\n\n[pic]: https://example.org/logo.png\n\nUse a wildcard: *.txt";
    rs.mocked(fetchSharedChat).mockResolvedValue(file("notes.md", "text", "text/markdown"));
    rs.stubGlobal("fetch", rs.fn().mockResolvedValue(new Response(content)));
    renderAt("tok");
    const main = await screen.findByRole("main");
    await screen.findByText(/Use a wildcard/);
    expect(main.textContent).toContain("Use a wildcard: *.txt");
    expect(main.textContent).toContain("Logo");
    expect(main.textContent).not.toContain("[pic]");
    expect(main.querySelector("img")).toBeNull();
  });

  it.each([
    ["page.html", "text/html"],
    ["notes.txt", "text/plain"],
    ["main.ts", "text/typescript"],
  ])("shows %s literally", async (name, mime) => {
    const source = "# Title\n  <script>alert(1)</script>\n<img src='/private'>\n";
    rs.mocked(fetchSharedChat).mockResolvedValue(file(name, "text", mime));
    rs.stubGlobal("fetch", rs.fn().mockResolvedValue(new Response(source)));
    renderAt("tok");
    await screen.findByText(/alert\(1\)/);
    const main = screen.getByRole("main");
    expect(main.querySelector("pre")?.textContent).toBe(source);
    expect(main.querySelector("iframe, script, img")).toBeNull();
    expect(screen.getByRole("link", { name: "Download" }).getAttribute("href")).toBe(
      "/api/share/tok/file?download=1",
    );
  });

  it("keeps large Markdown readable as complete source", async () => {
    const source = "# Heading\n" + "x".repeat(128 * 1024);
    rs.mocked(fetchSharedChat).mockResolvedValue(
      file("long.md", "text", "text/markdown", source.length),
    );
    rs.stubGlobal("fetch", rs.fn().mockResolvedValue(new Response(source)));
    renderAt("tok");
    const preview = await screen.findByText(/^# Heading/);
    expect(preview.tagName).toBe("PRE");
    expect(preview.textContent).toBe(source);
  });

  it.each([
    file("big.txt", "text", "text/plain", 1024 * 1024 + 1),
    file("archive.zip", "binary", "application/zip"),
  ])("does not request bytes for $title", async (payload) => {
    rs.mocked(fetchSharedChat).mockResolvedValue(payload);
    const fetchCopy = rs.fn();
    rs.stubGlobal("fetch", fetchCopy);
    renderAt("tok");
    await screen.findByText(/Download it to open it/);
    expect(fetchCopy).not.toHaveBeenCalled();
  });

  it.each([
    new Response(null, { status: 404 }),
    new Response(new Uint8Array([255])),
    new Response("x".repeat(1024 * 1024 + 1)),
  ])("keeps the download when the copy is missing, invalid or too large", async (response) => {
    rs.mocked(fetchSharedChat).mockResolvedValue(file("notes.md", "text", "text/markdown"));
    rs.stubGlobal("fetch", rs.fn().mockResolvedValue(response));
    renderAt("tok");
    await screen.findByText(/Download it to open it/);
    expect(screen.getByRole("link", { name: "Download" })).toBeTruthy();
  });
});

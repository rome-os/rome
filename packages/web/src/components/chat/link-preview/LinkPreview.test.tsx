// @rstest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { LinkPreview } from "@rome/api-types/link-preview";
import i18n from "@/i18n";
import { ChatLink } from "../ChatLink";

const PULL = "https://github.com/rome-os/rome/pull/3444";
let previews: Record<string, LinkPreview>;
let asked: string[];

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

beforeEach(() => {
  previews = {};
  asked = [];
  rs.stubGlobal(
    "fetch",
    rs.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://rome.test").searchParams.get("url") ?? "";
      asked.push(url);
      return Response.json({ preview: previews[url] ?? null });
    }),
  );
});

afterEach(() => {
  cleanup();
  rs.unstubAllGlobals();
});

function renderLink(href: string, text: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <p>
          <ChatLink href={href}>{text}</ChatLink>
        </p>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return screen.getByRole("link", { name: text });
}

describe("LinkWithPreview", () => {
  it("shows a pull request's card once the link is focused, and asks nothing before", async () => {
    previews[PULL] = {
      kind: "github_pull",
      repo: "rome-os/rome",
      number: 3444,
      title: "feat: let people join Rome with their invited email",
      status: "merged",
      author: { name: "yunfanye", avatarUrl: null },
      createdAt: "2026-12-16T02:30:25Z",
    };
    const link = renderLink(PULL, "rome#3444");
    expect(link.getAttribute("href")).toBe(PULL);
    expect(asked).toEqual([]);

    fireEvent.focus(link);

    expect(
      await screen.findByText("feat: let people join Rome with their invited email"),
    ).toBeTruthy();
    expect(screen.getByText("rome-os/rome #3444")).toBeTruthy();
    expect(screen.getByText("yunfanye")).toBeTruthy();
    expect(screen.getByText("Merged").closest("[data-status]")?.getAttribute("data-status")).toBe(
      "merged",
    );
    expect(asked).toEqual([PULL]);
  });

  it("shows the lines a pull request and a commit change, in green and red", async () => {
    previews[PULL] = {
      kind: "github_pull",
      repo: "rome-os/rome",
      number: 3444,
      title: "Join with the invited email",
      status: "open",
      author: null,
      createdAt: "2026-12-16T02:30:25Z",
      changes: { additions: 2525, deletions: 425 },
    };
    const commit = "https://github.com/rome-os/rome/commit/dc92bc1a5";
    previews[commit] = {
      kind: "github_commit",
      repo: "rome-os/rome",
      sha: "dc92bc1a55af812503c8b12a7eae9f7edf2957f9",
      title: "feat: join",
      author: null,
      committedAt: "2026-12-16T02:45:03Z",
      changes: { additions: 1, deletions: 7 },
    };
    fireEvent.focus(renderLink(PULL, "rome#3444"));
    const pull = await screen.findByText("2,525 lines added, 425 removed");
    expect(screen.getByText("+2,525").className).toContain("text-success-fg");
    expect(screen.getByText("−425").className).toContain("text-destructive-fg");
    expect(pull.closest("[data-link-preview]")?.getAttribute("data-link-preview")).toBe(
      "github_pull",
    );
    cleanup();

    fireEvent.focus(renderLink(commit, "dc92bc1"));
    expect(await screen.findByText("1 line added, 7 removed")).toBeTruthy();
    expect(screen.getByText("+1")).toBeTruthy();
  });

  it("shows no line counts where core has none", async () => {
    previews[PULL] = {
      kind: "github_pull",
      repo: "rome-os/rome",
      number: 3444,
      title: "Join with the invited email",
      status: "open",
      author: null,
      createdAt: "2026-12-16T02:30:25Z",
    };
    fireEvent.focus(renderLink(PULL, "rome#3444"));
    expect(await screen.findByText("Open")).toBeTruthy();
    expect(document.querySelector("[data-changes]")).toBeNull();
  });

  it("shows a pull request's CI and whether it can merge, and nothing where core has neither", async () => {
    const pull: LinkPreview = {
      kind: "github_pull",
      repo: "rome-os/rome",
      number: 3444,
      title: "Join with the invited email",
      status: "open",
      author: null,
      createdAt: "2026-12-16T02:30:25Z",
    };
    previews[PULL] = { ...pull, checks: "failed", merge: "conflicts" };
    fireEvent.focus(renderLink(PULL, "rome#3444"));
    expect(await screen.findByText("CI failed")).toBeTruthy();
    expect(screen.getByText("Has conflicts")).toBeTruthy();
    cleanup();

    previews[PULL] = pull;
    fireEvent.focus(renderLink(PULL, "rome#3444"));
    expect(await screen.findByText("Open")).toBeTruthy();
    expect(document.querySelector("[data-checks], [data-merge]")).toBeNull();
  });

  it("asks again while GitHub works out whether a pull request can merge", async () => {
    const pull: LinkPreview = {
      kind: "github_pull",
      repo: "rome-os/rome",
      number: 3444,
      title: "Join with the invited email",
      status: "open",
      author: null,
      createdAt: "2026-12-16T02:30:25Z",
    };
    previews[PULL] = { ...pull, merge: "checking" };
    fireEvent.focus(renderLink(PULL, "rome#3444"));
    expect(await screen.findByText("Checking merge")).toBeTruthy();
    previews[PULL] = { ...pull, merge: "ready" };
    expect(await screen.findByText("Can merge", {}, { timeout: 3_000 })).toBeTruthy();
    expect(asked).toEqual([PULL, PULL]);
  });

  it("stops asking twelve seconds after the card opened, and asks again once it reopens", async () => {
    previews[PULL] = {
      kind: "github_pull",
      repo: "rome-os/rome",
      number: 3444,
      title: "Join with the invited email",
      status: "open",
      author: null,
      createdAt: "2026-12-16T02:30:25Z",
      merge: "checking",
    };
    const link = renderLink(PULL, "rome#3444");
    fireEvent.focus(link);
    expect(await screen.findByText("Checking merge")).toBeTruthy();
    const now = Date.now();
    const clock = rs.spyOn(Date, "now").mockReturnValue(now + 13_000);
    // The answer already waited for is the last one.
    await waitFor(() => expect(asked).toHaveLength(2), { timeout: 3_000 });
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(asked).toHaveLength(2);

    fireEvent.blur(link);
    await waitFor(() => expect(screen.queryByText("Checking merge")).toBeNull());
    fireEvent.focus(link);
    await waitFor(() => expect(asked).toHaveLength(3), { timeout: 4_000 });
    clock.mockRestore();
  }, 15_000);

  it("reads a stale answer again when the card opens again", async () => {
    const opened: LinkPreview = {
      kind: "github_pull",
      repo: "rome-os/rome",
      number: 3444,
      title: "Join with the invited email",
      status: "open",
      author: null,
      createdAt: "2026-12-16T02:30:25Z",
    };
    previews[PULL] = opened;
    const link = renderLink(PULL, "rome#3444");
    fireEvent.focus(link);
    expect(await screen.findByText("Open")).toBeTruthy();
    fireEvent.blur(link);
    await waitFor(() => expect(screen.queryByText("Open")).toBeNull());

    previews[PULL] = { ...opened, status: "merged" };
    const now = Date.now();
    const clock = rs.spyOn(Date, "now").mockReturnValue(now + 61_000);
    fireEvent.focus(link);
    expect(await screen.findByText("Merged")).toBeTruthy();
    expect(asked).toEqual([PULL, PULL]);
    clock.mockRestore();
  });

  it("shows nothing for a link core has no card for", async () => {
    const link = renderLink("https://example.com/page", "a page");
    fireEvent.focus(link);
    await waitFor(() => expect(asked).toEqual(["https://example.com/page"]));
    expect(document.querySelector("[data-link-preview]")).toBeNull();
  });

  it("opens nothing for a tap, though the tap focuses the link", async () => {
    const link = renderLink(PULL, "rome#3444");
    fireEvent.pointerDown(link, { pointerType: "touch" });
    fireEvent.focus(link);
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(asked).toEqual([]);
    expect(document.querySelector("[data-link-preview]")).toBeNull();
  });

  it("never asks about a link inside this Rome", () => {
    const link = renderLink("/projects/default/notes.md", "notes");
    fireEvent.focus(link);
    expect(asked).toEqual([]);
  });
});

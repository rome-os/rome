// @rstest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@/i18n";
import { createShare, listShareFiles, listShares, revokeShare } from "@/lib/chat-api";
import { ShareBar } from "./ShareBar";

const placements = [
  { id: "w-app", type: "app", targetId: "studio", order: 1 },
  { id: "w-projects", type: "projects", order: 2 },
];

rs.mock("@/pages/free/use-free-cells", () => ({ useFreeCells: () => ({ placements }) }));
rs.mock("@/hooks/use-apps", () => ({
  useAppsList: () => ({ apps: [{ id: "studio", displayName: "Studio", iconUrl: null }] }),
}));
rs.mock("@/lib/chat-api", () => ({
  ChatApiError: class extends Error {},
  createShare: rs.fn(),
  getSession: rs.fn(),
  listShareFiles: rs.fn(),
  listShares: rs.fn(),
  revokeShare: rs.fn(),
}));

beforeEach(async () => {
  const api = await import("@/lib/chat-api");
  rs.mocked(api.getSession).mockResolvedValue(null);
  rs.mocked(api.listShares).mockResolvedValue([]);
  rs.mocked(listShareFiles).mockResolvedValue([]);
  rs.mocked(createShare).mockResolvedValue({ id: "tok", url: "/share/tok", title: "Plan" });
});
afterEach(() => {
  cleanup();
  rs.clearAllMocks();
});

const renderBar = () =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <ShareBar sessionId="s" selectedTurnIds={["t1"]} agentName="Flint" onExit={() => {}} />
    </QueryClientProvider>,
  );

describe("ShareBar", () => {
  it("includes app tiles but leaves the project workspace out until its owner opts in", async () => {
    renderBar();
    const app = screen.getByRole("switch", { name: "Studio" });
    const projects = screen.getByRole("switch", { name: "Project workspace" });
    expect(app.getAttribute("aria-checked")).toBe("true");
    expect(projects.getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByText(/Exposes every file in this project/)).toBeNull();

    const create = screen.getByRole("button", { name: "Create link" }) as HTMLButtonElement;
    // The link waits for the picked turns' files.
    expect(create.disabled).toBe(true);
    await waitFor(() => expect(create.disabled).toBe(false));
    fireEvent.click(create);
    await waitFor(() =>
      expect(createShare).toHaveBeenCalledWith("s", {
        turnIds: ["t1"],
        layout: [placements[0]],
        agentName: "Flint",
        files: [],
      }),
    );
    // The link stands where Create link was until another pick asks for another link.
    expect(await screen.findByText("Link created")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Create link" })).toBeNull();

    fireEvent.click(projects);
    expect(projects.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText(/Exposes every file in this project/)).toBeTruthy();
    expect(screen.queryByText("Link created")).toBeNull();
    expect(screen.getByRole("button", { name: "Create link" })).toBeTruthy();
  });

  it("carries each linked file until its owner takes it out, and says why one cannot go", async () => {
    rs.mocked(listShareFiles).mockResolvedValue([
      { id: "a", name: "plan.md", fileKind: "text", size: 2048, reason: null },
      { id: "m", name: "notes.md", fileKind: "text", size: null, reason: "memory" },
      { id: "b", name: "map.png", fileKind: "image", size: 10, reason: null },
    ]);
    renderBar();
    const summary = await screen.findByRole("button", {
      name: /^The link carries 2 files ?1 can't be shared$/,
    });
    expect(screen.queryByRole("checkbox")).toBeNull();
    fireEvent.click(summary);
    const plan = screen.getByRole("checkbox", { name: "plan.md" });
    expect(plan.getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByRole("checkbox", { name: "notes.md" })).toBeNull();
    expect(screen.getByText("In Rome's memory, which is never shared")).toBeTruthy();

    fireEvent.click(plan);
    expect(screen.getByText("The link carries 1 file")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    await waitFor(() =>
      expect(createShare).toHaveBeenCalledWith("s", expect.objectContaining({ files: ["b"] })),
    );
  });

  it("tells files of one name apart by their folder, or by their order", async () => {
    const image = (id: string, link: string) =>
      ({ id, name: "a.png", link, fileKind: "image", size: 1, reason: null }) as const;
    rs.mocked(listShareFiles).mockResolvedValue([
      image("1", "/projects/kitchen/plans/a.png"),
      image("2", `/api/assets/${"0".repeat(32)}.png`),
      { ...image("3", "/projects/kitchen/b.png"), name: "b.png" },
    ]);
    renderBar();
    fireEvent.click(await screen.findByRole("button", { name: /The link carries 3 files/ }));
    expect(screen.getAllByRole("checkbox").map((box) => box.getAttribute("aria-label"))).toEqual([
      "a.png, kitchen/plans",
      "a.png, No. 2",
      "b.png",
    ]);
  });

  it("says the link carries no file when they cannot be checked", async () => {
    rs.mocked(listShareFiles).mockRejectedValue(new Error("down"));
    renderBar();
    expect(await screen.findByText(/A link made now carries none/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Create link" })).toBeTruthy();
  });

  it("sends no file once a later check fails", async () => {
    rs.mocked(listShareFiles).mockResolvedValueOnce([
      { id: "a", name: "plan.md", fileKind: "text", size: 2048, reason: null },
    ]);
    rs.mocked(listShareFiles).mockRejectedValue(new Error("down"));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <ShareBar sessionId="s" selectedTurnIds={["t1"]} agentName="Flint" onExit={() => {}} />
      </QueryClientProvider>,
    );
    await screen.findByText("The link carries 1 file");
    await client.refetchQueries({ queryKey: ["chat-share-files"] });
    expect(await screen.findByText(/A link made now carries none/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    await waitFor(() =>
      expect(createShare).toHaveBeenCalledWith("s", expect.objectContaining({ files: [] })),
    );
  });

  it("keeps the live links folded to their number, and revokes one only once confirmed", async () => {
    rs.mocked(listShares).mockResolvedValue([
      { id: "old", url: "/share/old", title: "Plan", createdAt: new Date().toISOString() },
    ]);
    rs.mocked(revokeShare).mockResolvedValue(undefined);
    renderBar();
    const links = await screen.findByRole("button", { name: /Active links\s*1/ });
    expect(screen.queryByRole("link", { name: /Plan/ })).toBeNull();
    fireEvent.click(links);
    expect(screen.getByRole("link", { name: /Plan/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
    const dialog = await screen.findByRole("dialog", { name: "Revoke this link?" });
    expect(revokeShare).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(revokeShare).toHaveBeenCalledWith("old"));
  });
});

// @rstest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import "@/i18n";
import { createShare, listShares, revokeShare } from "@/lib/chat-api";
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
  listShares: rs.fn(),
  revokeShare: rs.fn(),
}));

beforeEach(async () => {
  const api = await import("@/lib/chat-api");
  rs.mocked(api.getSession).mockResolvedValue(null);
  rs.mocked(api.listShares).mockResolvedValue([]);
  rs.mocked(createShare).mockResolvedValue({ id: "tok", url: "/share/tok", title: "Plan" });
});
afterEach(() => {
  cleanup();
  rs.clearAllMocks();
});

describe("ShareBar", () => {
  it("includes app tiles but leaves the project workspace out until its owner opts in", async () => {
    render(<ShareBar sessionId="s" selectedTurnIds={["t1"]} agentName="Flint" onExit={() => {}} />);
    const app = screen.getByRole("switch", { name: "Studio" });
    const projects = screen.getByRole("switch", { name: "Project workspace" });
    expect(app.getAttribute("aria-checked")).toBe("true");
    expect(projects.getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByText(/Exposes every file in this project/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    await waitFor(() =>
      expect(createShare).toHaveBeenCalledWith("s", {
        turnIds: ["t1"],
        layout: [placements[0]],
        agentName: "Flint",
      }),
    );

    fireEvent.click(projects);
    expect(projects.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText(/Exposes every file in this project/)).toBeTruthy();
  });

  it("revokes a link only once confirmed", async () => {
    rs.mocked(listShares).mockResolvedValue([
      { id: "old", url: "/share/old", title: "Plan", createdAt: new Date().toISOString() },
    ]);
    rs.mocked(revokeShare).mockResolvedValue(undefined);
    render(<ShareBar sessionId="s" selectedTurnIds={["t1"]} agentName="Flint" onExit={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Revoke" }));
    const dialog = await screen.findByRole("dialog", { name: "Revoke this link?" });
    expect(revokeShare).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(revokeShare).toHaveBeenCalledWith("old"));
  });
});

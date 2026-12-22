// @rstest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import i18n from "@/i18n";
import { GitHubPanel, type TeamGitHub } from "@/components/team-github";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
});

function wrap(children: ReactNode) {
  return <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;
}

const member = (over: Partial<Extract<TeamGitHub, { member: true }>> = {}): TeamGitHub => ({
  member: true,
  available: true,
  choice: "undecided",
  account: null,
  ...over,
});

describe("GitHubPanel", () => {
  it("offers an undecided member to put their name on commits, or never", async () => {
    const calls: string[] = [];
    rs.spyOn(globalThis, "fetch").mockImplementation((async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      calls.push(`${init?.method ?? "GET"} ${String(input)}`);
      return Response.json({ available: true, choice: "declined", account: null });
    }) as typeof fetch);
    render(wrap(<GitHubPanel github={member()} />));
    expect(screen.getByText("Commits Rome makes for you are signed by Rome")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Put my GitHub name on commits" })).toBeTruthy();
    const never = screen.getByRole("switch", { name: "Never put my name on commits" });
    expect(never.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(never);
    await waitFor(() => expect(calls).toContain("POST /api/team/github/decline"));
  });

  it("removes a linked member's account without saying never", async () => {
    const calls: string[] = [];
    rs.spyOn(globalThis, "fetch").mockImplementation((async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      calls.push(`${init?.method ?? "GET"} ${String(input)}`);
      return Response.json({ available: true, choice: "removed", account: null });
    }) as typeof fetch);
    render(
      wrap(
        <GitHubPanel
          github={member({
            choice: "github",
            account: { userId: "583231", login: "octocat", name: null, avatarUrl: null },
          })}
        />,
      ),
    );
    expect(screen.queryByRole("switch")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Take my GitHub name off commits" }));
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(calls).toEqual(["POST /api/team/github/unlink"]));
  });

  it.each([
    true,
    false,
  ])("lets a member disconnect even without a callback (available: %s)", (available) => {
    render(
      wrap(
        <GitHubPanel
          github={member({
            available,
            choice: "github",
            account: { userId: "583231", login: "octocat", name: null, avatarUrl: null },
          })}
        />,
      ),
    );
    expect(screen.getByText("octocat")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Take my GitHub name off commits" })).toBeTruthy();
  });

  it("says a member's name stays off once they said never, and lets them take it back", async () => {
    const calls: string[] = [];
    rs.spyOn(globalThis, "fetch").mockImplementation((async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      calls.push(`${init?.method ?? "GET"} ${String(input)}`);
      return Response.json({ available: true, choice: "undecided", account: null });
    }) as typeof fetch);
    render(wrap(<GitHubPanel github={member({ choice: "declined" })} />));
    expect(screen.getByText("Your name stays off commits")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Put my GitHub name on commits" })).toBeTruthy();
    const never = screen.getByRole("switch", { name: "Never put my name on commits" });
    expect(never.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(never);
    await waitFor(() => expect(calls).toContain("DELETE /api/team/github/decline"));
  });

  it("hides the panel for the guardian but keeps opt-out without a callback", () => {
    const guardian = render(wrap(<GitHubPanel github={{ member: false }} />));
    expect(guardian.container.textContent).toBe("");
    cleanup();
    render(wrap(<GitHubPanel github={member({ available: false })} />));
    expect(screen.getByRole("switch", { name: "Never put my name on commits" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Put my GitHub name on commits" })).toBeNull();
  });
});

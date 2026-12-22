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
  it("offers an undecided member to put their name on commits, or keep it off", async () => {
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
    fireEvent.click(screen.getByRole("button", { name: "Keep my name off commits" }));
    await waitFor(() => expect(calls).toContain("POST /api/team/github/decline"));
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

  it("says a member's name stays off once they said no, and still lets them connect", () => {
    render(wrap(<GitHubPanel github={member({ choice: "declined" })} />));
    expect(screen.getByText("Your name stays off commits")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Put my GitHub name on commits" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Keep my name off commits" })).toBeNull();
  });

  it("hides the panel for the guardian but keeps opt-out without a callback", () => {
    const guardian = render(wrap(<GitHubPanel github={{ member: false }} />));
    expect(guardian.container.textContent).toBe("");
    cleanup();
    render(wrap(<GitHubPanel github={member({ available: false })} />));
    expect(screen.getByRole("button", { name: "Keep my name off commits" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Put my GitHub name on commits" })).toBeNull();
  });
});

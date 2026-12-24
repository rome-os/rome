// @rstest-environment jsdom
import { afterAll, afterEach, beforeAll, describe, expect, it } from "@rstest/core";
import { cleanup, render, screen } from "@testing-library/react";
import i18n from "@/i18n";
import { ConnectionHeaderStatus } from "@/components/connections/connection-header-status";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(cleanup);

afterAll(async () => {
  await i18n.changeLanguage("en");
});

describe("ConnectionHeaderStatus", () => {
  it("leaves what Rome's GitHub App needs to the repositories list", () => {
    render(
      <ConnectionHeaderStatus
        status={{
          state: "needs-setup",
          settings: [
            {
              id: "github-app.install",
              params: {},
              text: "Install Rome's GitHub App on a repository",
              url: "https://github.com/apps/rome-os/installations/new",
            },
          ],
        }}
      />,
    );
    expect(screen.getByText("Needs setup")).toBeTruthy();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("says why a kind with no account cannot be connected", () => {
    render(
      <ConnectionHeaderStatus status={null} connect={{ unavailable: "Rome Cloud is down." }} />,
    );
    expect(screen.getByText("Unavailable").closest("[title]")?.getAttribute("title")).toBe(
      "Rome Cloud is down.",
    );
  });
});

describe("a setting the account needs", () => {
  it("links the page its text names, and shows Rome checking it again", () => {
    render(
      <ConnectionHeaderStatus
        status={{
          state: "needs-setup",
          settings: [
            {
              id: "line.webhook",
              params: {},
              text: "In Response settings, turn on Webhook",
              page: "Response settings",
              url: "https://manager.line.biz/account/@rome/setting/response",
            },
          ],
        }}
      />,
    );
    const link = screen.getByRole("link", { name: "Response settings" });
    expect(link.getAttribute("href")).toBe(
      "https://manager.line.biz/account/@rome/setting/response",
    );
    expect(screen.getByRole("listitem").textContent).toContain(
      "In Response settings, turn on Webhook",
    );
    expect(screen.getByRole("status", { name: "Rome checks this again by itself" })).toBeTruthy();
  });

  it("names the pages shared with Notion: the first few and how many more", () => {
    const notion = (pages: { titles: string[]; count: number; more: boolean }) =>
      render(<ConnectionHeaderStatus status={{ state: "working" }} notionPages={pages} />);
    notion({ titles: ["Roadmap", "", "Tasks"], count: 5, more: false });
    expect(screen.getByText("Pages: Roadmap, Untitled, Tasks, and 2 more")).toBeTruthy();
    cleanup();
    notion({ titles: ["Roadmap"], count: 1, more: false });
    expect(screen.getByText("Pages: Roadmap")).toBeTruthy();
    cleanup();
    notion({ titles: ["Roadmap", "Tasks", "Notes"], count: 9, more: true });
    expect(screen.getByText("Pages: Roadmap, Tasks, Notes, and more")).toBeTruthy();
    cleanup();
    notion({ titles: [], count: 0, more: false });
    expect(screen.getByText("Rome found no shared pages")).toBeTruthy();
  });

  it("shows only the status when Notion did not list the pages", () => {
    render(<ConnectionHeaderStatus status={{ state: "working" }} />);
    expect(screen.queryByText(/Pages:|no shared pages/)).toBeNull();
    expect(screen.getByText("Connected")).toBeTruthy();
  });
});

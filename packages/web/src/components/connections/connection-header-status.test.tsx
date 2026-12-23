// @rstest-environment jsdom
import { afterAll, afterEach, beforeAll, describe, expect, it } from "@rstest/core";
import { cleanup, render, screen } from "@testing-library/react";
import i18n from "@/i18n";
import { ConnectionHeaderStatus } from "@/components/connections/connection-header-status";
import type { GithubAppInstallAccount } from "@/lib/connections-api";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(cleanup);

afterAll(async () => {
  await i18n.changeLanguage("en");
});

const ALL: GithubAppInstallAccount = {
  login: "Jessie-QingYu",
  allRepositories: true,
  repositories: null,
  repositoryCount: null,
};
const PICKED: GithubAppInstallAccount = {
  login: "rome-os",
  allRepositories: false,
  repositories: ["rome", "rome-cloud", "docs"],
  repositoryCount: 5,
};

function renderStatus(accounts: GithubAppInstallAccount[] | null | undefined) {
  return render(
    <ConnectionHeaderStatus
      status={{ state: "working" }}
      install={{
        url: "https://github.com/apps/rome-os/installations/new",
        installations: accounts?.length ?? null,
        ...(accounts === undefined ? {} : { accounts }),
      }}
    />,
  );
}

describe("ConnectionHeaderStatus", () => {
  it("names each account under the status: all, or the first picked and how many more", () => {
    renderStatus([ALL, PICKED]);
    expect(screen.getByText("Connected")).toBeTruthy();
    const lines = screen.getAllByRole("listitem").map((item) => item.textContent);
    expect(lines).toEqual([
      "Jessie-QingYu: all repositories",
      "rome-os: rome, rome-cloud, docs, and 2 more",
    ]);
  });

  it("lists the picked repositories alone when there are no more", () => {
    renderStatus([{ ...PICKED, repositories: ["rome"], repositoryCount: 1 }]);
    expect(screen.getByRole("listitem").textContent).toBe("rome-os: rome");
  });

  it("still names the account when GitHub did not list its repositories", () => {
    renderStatus([{ ...PICKED, repositories: null, repositoryCount: null }]);
    expect(screen.getByRole("listitem").textContent).toBe("rome-os: picked repositories");
  });

  it("shows only the status when the accounts are unknown or come from an older core", () => {
    renderStatus(null);
    expect(screen.queryByRole("list")).toBeNull();
    cleanup();
    renderStatus(undefined);
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.getByText("Connected")).toBeTruthy();
  });

  it("lists what an account needs set up, each linked to where it is done", () => {
    render(
      <ConnectionHeaderStatus
        status={{
          state: "needs-setup",
          settings: [
            {
              id: "install",
              params: {},
              text: "Install Rome's GitHub App on a repository.",
              url: "https://github.com/apps/rome-os/installations/new",
            },
          ],
        }}
      />,
    );
    expect(screen.getByText("Needs setup")).toBeTruthy();
    const link = screen.getByRole("link", { name: "Install Rome's GitHub App on a repository." });
    expect(link.getAttribute("href")).toBe("https://github.com/apps/rome-os/installations/new");
  });

  it("words GitHub's settings in the guardian's language, naming who approves an organization's", async () => {
    await i18n.changeLanguage("zh-CN");
    render(
      <ConnectionHeaderStatus
        status={{
          state: "needs-setup",
          settings: [
            {
              id: "github-app.permissions.organization",
              params: { login: "rome-os" },
              text: "An owner of rome-os approves its new permissions",
              url: "https://github.com/organizations/rome-os/settings/installations/1",
            },
            {
              id: "github-app.permissions.personal",
              params: { login: "ouou" },
              text: "Approve the new permissions for ouou",
              url: null,
            },
          ],
        }}
      />,
    );
    expect(
      screen.getByRole("link", { name: "rome-os 的组织所有者批准新权限后才能用" }),
    ).toBeTruthy();
    expect(screen.getByText("批准 ouou 的新权限")).toBeTruthy();
    await i18n.changeLanguage("en");
  });

  it("says why a kind with no account cannot be connected", () => {
    render(
      <ConnectionHeaderStatus status={null} connect={{ unavailable: "Rome Cloud is down." }} />,
    );
    expect(screen.getByText("Unavailable").closest("[title]")?.getAttribute("title")).toBe(
      "Rome Cloud is down.",
    );
  });

  it("writes the lines in Chinese", async () => {
    await i18n.changeLanguage("zh-CN");
    renderStatus([ALL, { ...PICKED, repositories: ["rome", "rome-cloud"] }]);
    const lines = screen.getAllByRole("listitem").map((item) => item.textContent);
    expect(lines).toEqual(["Jessie-QingYu：全部", "rome-os：rome、rome-cloud，还有 3 个"]);
    await i18n.changeLanguage("en");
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

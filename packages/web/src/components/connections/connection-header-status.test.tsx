// @rstest-environment jsdom
import { afterAll, afterEach, beforeAll, describe, expect, it } from "@rstest/core";
import { cleanup, render, screen } from "@testing-library/react";
import i18n from "@/i18n";
import { ConnectionHeaderStatus } from "@/components/connections/connection-header-status";
import { buildConnectionCards } from "@/lib/connection-cards";
import type { ApiConnection, GithubAppInstallAccount } from "@/lib/connections-api";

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
  const connection: ApiConnection = {
    id: "conn-github-app",
    connectionKind: "github_app",
    label: "GitHub",
    state: "working",
    status: { state: "working" },
    grants: { user: "authorized" },
    display: { user: null },
    capabilities: {
      chat: { state: "unsupported" },
      act: { state: "unsupported" },
      watch: { state: "unsupported" },
    },
    connect: null,
    setups: {},
    install: {
      url: "https://github.com/apps/rome-os/installations/new",
      installations: accounts?.length ?? null,
      ...(accounts === undefined ? {} : { accounts }),
    },
  };
  const card = buildConnectionCards([connection]).find((entry) => entry.service === "github_app");
  if (!card) throw new Error("no github_app card");
  return render(<ConnectionHeaderStatus card={card} />);
}

describe("ConnectionHeaderStatus", () => {
  it("names each account under the status: all, or the first picked and how many more", () => {
    renderStatus([ALL, PICKED]);
    expect(screen.getByText("Working")).toBeTruthy();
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
    expect(screen.getByText("Working")).toBeTruthy();
  });

  it("writes the lines in Chinese", async () => {
    await i18n.changeLanguage("zh-CN");
    renderStatus([ALL, { ...PICKED, repositories: ["rome", "rome-cloud"] }]);
    const lines = screen.getAllByRole("listitem").map((item) => item.textContent);
    expect(lines).toEqual(["Jessie-QingYu：全部", "rome-os：rome、rome-cloud，还有 3 个"]);
    await i18n.changeLanguage("en");
  });
});

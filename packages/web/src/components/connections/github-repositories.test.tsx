// @rstest-environment jsdom
import { afterAll, afterEach, beforeAll, describe, expect, it } from "@rstest/core";
import { cleanup, render, screen, within } from "@testing-library/react";
import i18n from "@/i18n";
import { GithubRepositories } from "@/components/connections/github-repositories";
import type { GithubAppInstall, GithubAppInstallAccount, Status } from "@/lib/connections-api";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(cleanup);

afterAll(async () => {
  await i18n.changeLanguage("en");
});

const INSTALL_URL = "https://github.com/apps/rome-os/installations/new";
const ALL: GithubAppInstallAccount = {
  login: "ouou",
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

function renderRepositories(
  accounts: GithubAppInstallAccount[] | null,
  {
    status = { state: "working" },
    ...install
  }: Partial<GithubAppInstall> & { status?: Status } = {},
) {
  return render(
    <GithubRepositories
      status={status}
      install={{ url: INSTALL_URL, installations: accounts?.length ?? null, accounts, ...install }}
    />,
  );
}

const rows = () => screen.getAllByRole("listitem").map((row) => row.textContent);

describe("GithubRepositories", () => {
  it("gives each account a row: all, or the first picked and how many more", () => {
    renderRepositories([ALL, PICKED]);
    expect(rows()).toEqual(["ououAll repositories", "rome-osrome, rome-cloud, docs, and 2 more"]);
  });

  it("lists the picked repositories alone when there are no more", () => {
    renderRepositories([{ ...PICKED, repositories: ["rome"], repositoryCount: 1 }]);
    expect(rows()).toEqual(["rome-osrome"]);
  });

  it("still names the account when GitHub did not list its repositories", () => {
    renderRepositories([{ ...PICKED, repositories: null, repositoryCount: null }]);
    expect(rows()).toEqual(["rome-osPicked repositories"]);
  });

  it("links GitHub's install page in the same section, quiet once the app is installed", () => {
    renderRepositories([ALL]);
    const section = screen.getByRole("region", { name: "Repositories" });
    const pick = within(section).getByRole("link", { name: "Pick repositories on GitHub" });
    expect(pick.getAttribute("href")).toBe(INSTALL_URL);
    expect(pick.getAttribute("target")).toBe("_blank");
    expect(pick.getAttribute("data-variant")).toBe("outline");
  });

  it("says that no repository is picked, with the button as the main action", () => {
    renderRepositories([]);
    expect(screen.getByText(/Rome reaches no repositories yet/)).toBeTruthy();
    expect(screen.queryByRole("list")).toBeNull();
    expect(
      screen
        .getByRole("link", { name: "Pick repositories on GitHub" })
        .getAttribute("data-variant"),
    ).toBe("default");
  });

  it("shows only the button while GitHub has not answered", () => {
    renderRepositories(null);
    expect(screen.getByRole("link", { name: "Pick repositories on GitHub" })).toBeTruthy();
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.queryByText(/no repositories yet/)).toBeNull();
  });

  it("shows nothing without an install page or a known account", () => {
    const { container } = renderRepositories(null, { url: null });
    expect(container.childElementCount).toBe(0);
  });

  it("links the page that approves new permissions in the row of the account that needs it", () => {
    const settingsUrl = "https://github.com/organizations/rome-os/settings/installations/1";
    renderRepositories([ALL, PICKED], {
      status: {
        state: "needs-setup",
        settings: [
          {
            id: "github-app.permissions.organization",
            params: { login: "rome-os" },
            text: "An owner of rome-os approves its new permissions",
            url: settingsUrl,
          },
        ],
      },
    });
    const approve = screen.getByRole("link", {
      name: "An owner of rome-os approves its new permissions",
    });
    expect(approve.getAttribute("href")).toBe(settingsUrl);
    expect(screen.getByText("rome-os").closest("li")?.contains(approve)).toBe(true);
  });

  it("writes the rows in Chinese", async () => {
    await i18n.changeLanguage("zh-CN");
    renderRepositories([ALL, { ...PICKED, repositories: ["rome", "rome-cloud"] }]);
    expect(rows()).toEqual(["ouou全部仓库", "rome-osrome、rome-cloud，还有 3 个"]);
    await i18n.changeLanguage("en");
  });
});

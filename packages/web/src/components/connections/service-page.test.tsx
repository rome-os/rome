// @rstest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import i18n from "@/i18n";
import type { Account, ApiConnection, GithubAppInstallAccount } from "@/lib/connections-api";
import { connectionOf, named, renderService } from "@/test/service-page";

rs.mock("sonner", () => ({
  toast: Object.assign(rs.fn(), { success: rs.fn(), error: rs.fn(), warning: rs.fn() }),
}));

let calls: string[] = [];
/** What the chat rules on a page read when they mount. */
const EMPTY = { connections: [], agents: [], items: [], spaces: [], complete: true };
let answer: (url: string) => unknown = () => EMPTY;

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

beforeEach(() => {
  calls = [];
  answer = () => EMPTY;
  rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    calls.push(`${init?.method ?? "GET"} ${String(input)}`);
    return Response.json(answer(String(input)));
  });
});

afterEach(async () => {
  cleanup();
  rs.restoreAllMocks();
  rs.mocked(toast).mockClear();
  if (i18n.language !== "en") await i18n.changeLanguage("en");
});

const before = (first: Node, then: Node) =>
  (first.compareDocumentPosition(then) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
const confirmDisconnect = () =>
  fireEvent.click(
    within(screen.getByRole("dialog", { name: /^Disconnect / })).getByRole("button", {
      name: "Disconnect",
    }),
  );

const mailbox = (id: string, email: string, overrides: Partial<ApiConnection> = {}) =>
  connectionOf("google", {
    id,
    grant: "user",
    severalAccounts: true,
    display: named({ email }, "user"),
    ...overrides,
  });
const bot = (id: string, handle: string, overrides: Partial<ApiConnection> = {}) =>
  connectionOf("telegram", {
    id,
    severalAccounts: true,
    chatRules: ["session.reset"],
    link: "own_account",
    agent: "main",
    display: named({ handle }),
    ...overrides,
  });
/** Adds what core says of the kind's one account. */
const withAccount = (extra: Partial<Account>) => ({
  edit: (kind: Parameters<NonNullable<Parameters<typeof renderService>[2]>["edit"] & {}>[0]) => ({
    ...kind,
    accounts: kind.accounts.map((account) => ({ ...account, ...extra })),
  }),
});

describe("a service with one account", () => {
  it("says what Rome does with it, then opens the account's card", () => {
    renderService("google", [mailbox("g1", "ada@example.com")]);
    expect(screen.getByText(/^Rome reads your email/)).toBeTruthy();
    expect(screen.getByText("ada@example.com")).toBeTruthy();
    // A working account says nothing of its state, and offers no Reconnect.
    expect(screen.queryByText("Connected")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Reconnect/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Add account" })).toBeTruthy();
  });

  it("shows no accounts before connecting, and no Add account where core allows one", () => {
    renderService("google", [connectionOf("google", { state: null })]);
    expect(screen.queryByRole("heading", { name: "Accounts" })).toBeNull();
    expect(screen.getByRole("button", { name: "Connect Gmail" })).toBeTruthy();
    cleanup();
    renderService("google", [mailbox("g1", "ada@example.com", { severalAccounts: false })]);
    expect(screen.queryByRole("button", { name: "Add account" })).toBeNull();
  });

  it("says once that the sign-in expired, with Reconnect beside it", () => {
    renderService("google", [
      mailbox("g1", "ada@example.com", {
        state: "broken",
        status: { state: "broken", reason: "access-refused" },
      }),
    ]);
    expect(screen.getAllByText("Sign-in expired")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Reconnect Gmail" })).toBeTruthy();
  });

  it("disconnects once the guardian confirms what it costs", async () => {
    const onRefresh = rs.fn();
    renderService("google", [mailbox("g1", "ada@example.com")], { onRefresh });
    fireEvent.click(screen.getByRole("button", { name: "Disconnect Gmail" }));
    expect(screen.getByRole("dialog", { name: "Disconnect Gmail?" })).toBeTruthy();
    expect(screen.getByText(/mail itself stays in your mailbox/)).toBeTruthy();
    expect(calls).toEqual([]);
    confirmDisconnect();
    await waitFor(() => expect(onRefresh).toHaveBeenCalled());
    expect(calls).toEqual(["DELETE /api/connections/g1"]);
  });

  it("disconnects the account the confirm was opened for when a refresh swaps it", async () => {
    const { show } = renderService("google", [mailbox("g1", "ada@example.com")]);
    fireEvent.click(screen.getByRole("button", { name: "Disconnect Gmail" }));
    show([mailbox("g2", "grace@example.com")]);
    confirmDisconnect();
    await waitFor(() => expect(calls).toEqual(["DELETE /api/connections/g1"]));
  });
});

describe("a service with several accounts", () => {
  it("lists what needs attention first, then by name, and opens an account from its row", () => {
    const onOpen = rs.fn();
    renderService(
      "telegram",
      [
        bot("t1", "@b_bot"),
        bot("t2", "@a_bot"),
        bot("t3", "@z_bot", {
          state: "broken",
          status: { state: "broken", reason: "access-refused" },
        }),
      ],
      { onOpen },
    );
    const rows = screen.getAllByRole("group").map((row) => row.getAttribute("aria-label"));
    expect(rows).toEqual(["@z_bot", "@a_bot", "@b_bot"]);
    const first = within(screen.getByRole("group", { name: "@z_bot" }));
    expect(first.getByText("Sign-in expired")).toBeTruthy();
    expect(first.getByRole("button", { name: /^Reconnect/ })).toBeTruthy();
    // Disconnect is on the account's page.
    expect(screen.queryByRole("button", { name: /^Disconnect/ })).toBeNull();
    fireEvent.click(within(screen.getByRole("group", { name: "@a_bot" })).getByRole("button"));
    expect(onOpen).toHaveBeenCalledWith("t2");
  });

  it("holds Disconnect in the row of an account with nothing inside, naming the account", () => {
    renderService("google", [mailbox("g1", "a@example.com"), mailbox("g2", "b@example.com")]);
    const row = within(screen.getByRole("group", { name: "b@example.com" }));
    expect(row.getAllByRole("button")).toHaveLength(1);
    fireEvent.click(row.getByRole("button", { name: "Disconnect b@example.com" }));
    expect(screen.getByRole("dialog", { name: "Disconnect b@example.com?" })).toBeTruthy();
  });

  it("shows an account's page, and steps back once it is disconnected", async () => {
    const onClose = rs.fn();
    renderService("t2", [bot("t1", "@b_bot"), bot("t2", "@a_bot")], { onClose });
    expect(screen.getByRole("heading", { name: "@a_bot" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Chat rules/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Disconnect @a_bot" }));
    confirmDisconnect();
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });
});

describe("an account's chat rules", () => {
  const rulesRow = () => screen.getByRole("button", { name: /^Chat rules/ });

  it("opens those of the account it is on", async () => {
    renderService("t2", [bot("t1", "@b_bot"), bot("t2", "@a_bot")]);
    fireEvent.click(rulesRow());
    expect(screen.getByRole("heading", { name: "Chat rules" })).toBeTruthy();
    await waitFor(() =>
      expect(calls.some((call) => /chat-settings\?.*connectionId=t2/.test(call))).toBe(true),
    );
    expect(screen.getByText("@a_bot")).toBeTruthy();
  });

  it("closes them once the account is gone", () => {
    const { show } = renderService("telegram", [bot("t1", "@b_bot")]);
    fireEvent.click(rulesRow());
    show([bot("t2", "@a_bot")]);
    expect(screen.queryByRole("heading", { name: "Chat rules" })).toBeNull();
  });

  it("does not say when Rome replies on an account it does not listen to", () => {
    const chatRuleDefaults = {
      session: { reset: { mode: "idle", idleDays: 7 } },
    } as unknown as ApiConnection["chatRuleDefaults"];
    const { show } = renderService("telegram", [bot("t1", "@b_bot", { chatRuleDefaults })]);
    expect(rulesRow().textContent).toMatch(/^Chat rulesAll chats by default: /);
    show([bot("t1", "@b_bot", { chatRuleDefaults, agent: null })]);
    expect(rulesRow().textContent).toBe("Chat rules");
  });
});

describe("Add account", () => {
  const connects = (connectionId?: string) => {
    answer = (url) =>
      url.endsWith("/start")
        ? { cid: "new", reattached: false, state: { status: "done", grant: { connectionId } } }
        : {};
  };
  const add = () => fireEvent.click(screen.getByRole("button", { name: "Add account" }));
  const accounts = [mailbox("g1", "ada@example.com")];

  it("connects a new account at the kind, then opens it", async () => {
    connects("g2");
    const onOpenAccount = rs.fn();
    renderService("google", accounts, { onOpenAccount });
    add();
    await waitFor(() => expect(onOpenAccount).toHaveBeenCalledWith("g2"));
    expect(calls).toEqual(["POST /api/connections/google/start"]);
  });

  it.each([
    ["it is not listed yet", "g2"],
    ["core does not name it", undefined],
  ])("says that the account connected when %s", async (_, id) => {
    connects(id);
    const onRefresh = rs.fn();
    const onOpenAccount = rs.fn(async () => {
      throw new Error("not listed");
    });
    renderService("google", accounts, { onOpenAccount, onRefresh });
    add();
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith("Account connected. Find it in the Connections list."),
    );
    expect(onRefresh).toHaveBeenCalled();
  });
});

describe("what Rome reaches", () => {
  const PAGE = "https://github.com/apps/rome-os/installations/new";
  const installed = (
    login: string,
    names: string[] | null,
    count = names?.length ?? null,
  ): GithubAppInstallAccount => ({
    login,
    allRepositories: false,
    repositories: names,
    repositoryCount: count,
  });
  const github = (accounts: GithubAppInstallAccount[] | null, overrides = {}) =>
    connectionOf("github_app", {
      grant: "user",
      install: { url: PAGE, installations: accounts?.length ?? null, accounts },
      ...overrides,
    });

  it("names the first repositories and how many more, and links where they are changed", () => {
    renderService("github_app", [github([installed("ada", ["site", "api"], 5)])]);
    expect(screen.getByText("site, api and 3 more")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Change repositories" }).getAttribute("href")).toBe(
      PAGE,
    );
  });

  it("says it for each owner when there are several", () => {
    renderService("github_app", [
      github([
        installed("ada", ["site"]),
        { ...installed("acme", null), allRepositories: true },
        installed("rome", null),
      ]),
    ]);
    for (const line of ["ada: site", "acme: All repositories", "rome: Selected repositories"]) {
      expect(screen.getByText(line)).toBeTruthy();
    }
  });

  it("says nothing of a broken account, and only where to change it while GitHub has not answered", () => {
    renderService("github_app", [github(null)]);
    expect(screen.getByText("Repositories").parentElement?.textContent).toBe("Repositories");
    cleanup();
    renderService("github_app", [
      github([installed("ada", ["site"])], {
        state: "broken",
        status: { state: "broken", reason: "access-refused" },
      }),
    ]);
    expect(screen.queryByText("Repositories")).toBeNull();
  });

  it("names the pages shared with Notion, and changes them by signing in again", async () => {
    answer = () => ({ cid: "n", reattached: false, state: { status: "failed", reason: "No." } });
    const notion = (notionPages?: ApiConnection["notionPages"]) => [
      connectionOf("notion", { grant: "user", ...(notionPages ? { notionPages } : {}) }),
    ];
    const { show } = renderService(
      "notion",
      notion({ titles: ["Roadmap", ""], count: 6, more: false }),
    );
    expect(screen.getByText("Roadmap, Untitled and 4 more")).toBeTruthy();
    show(notion({ titles: ["Roadmap"], count: 100, more: true }));
    expect(screen.getByText("Roadmap and more")).toBeTruthy();
    show(notion({ titles: [], count: 0, more: false }));
    expect(screen.getByText("No pages shared with Rome")).toBeTruthy();
    show(notion());
    fireEvent.click(screen.getByRole("button", { name: "Change pages" }));
    await waitFor(() => expect(calls).toEqual(["POST /api/connections/conn-1/start"]));
  });

  it("asks first for the step GitHub still needs, in the guardian's language", async () => {
    await i18n.changeLanguage("zh-CN");
    const url = "https://github.com/settings/installations/1";
    renderService("github_app", [
      github([installed("acme", ["site"])], {
        status: {
          state: "needs-setup",
          settings: [
            {
              id: "github-app.permissions.organization",
              params: { login: "acme" },
              text: "An owner approves",
              url,
            },
          ],
        },
      }),
    ]);
    const step = screen.getByText("acme 的组织所有者批准新权限后才能用");
    expect(before(step, screen.getByText("仓库"))).toBe(true);
    expect(screen.getByRole("link", { name: /^打开 GitHub/ }).getAttribute("href")).toBe(url);
  });
});

describe("GitHub for the whole account", () => {
  const ways = (setup?: string) => [
    connectionOf("github_app", { state: null, grant: "user" }),
    connectionOf("github", { state: null, grant: "user", setup }),
  ];
  it("stays folded until opened", () => {
    renderService("github_app", ways());
    expect(screen.queryByText(/Connect your whole account/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    expect(screen.getByText(/Connect your whole account/)).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /^Connect GitHub/ })).toHaveLength(2);
  });

  it("opens by itself while it is being connected", () => {
    answer = () => ({ state: { status: "awaiting-redirect", url: "https://github.test" } });
    renderService("github_app", ways("live"));
    expect(screen.getByText(/Connect your whole account/)).toBeTruthy();
  });
});

describe("who answers in an account", () => {
  const account = (agent: string | null | undefined, link: ApiConnection["link"] = "own_account") =>
    renderService("telegram", [bot("t1", "@b_bot", { agent, link, chatRules: [] })]);

  it("is said only when it is not Rome's main agent", () => {
    account("sales:agent");
    expect(screen.getByText("sales:agent")).toBeTruthy();
    expect(screen.getByText("Speaks as this account")).toBeTruthy();
    cleanup();
    account(null);
    expect(screen.getByText("Rome does not listen to this account")).toBeTruthy();
    cleanup();
    account("main");
    expect(screen.queryByText("main")).toBeNull();
    cleanup();
    // A kind that takes no agent, and a core that predates links.
    account("sales:agent", null);
    expect(screen.queryByText("sales:agent")).toBeNull();
    cleanup();
    account(undefined);
    expect(screen.queryByText("No agent")).toBeNull();
  });
});

describe("what the guardian can do at the service", () => {
  const line = [connectionOf("line")];
  const setting = {
    id: "line.groups",
    params: {},
    text: "In Account settings, make sure the account can join group chats",
    page: "Account settings",
    url: "https://manager.line.biz/account/@rome/setting",
  };

  it("lists the settings to check, each linked where its text names the page", () => {
    renderService("line", line, withAccount({ settingsToCheck: [setting] }));
    expect(screen.getByText("Also in LINE")).toBeTruthy();
    expect(screen.getByRole("listitem").textContent).toBe(setting.text);
    expect(screen.getByRole("link", { name: "Account settings" }).getAttribute("href")).toBe(
      setting.url,
    );
  });

  it("asks only for the step still to do while there is one", () => {
    renderService(
      "line",
      [
        connectionOf("line", {
          status: { state: "needs-setup", settings: [{ ...setting, id: "x", text: "Turn on" }] },
        }),
      ],
      withAccount({ settingsToCheck: [setting] }),
    );
    expect(screen.getByText("Turn on")).toBeTruthy();
    expect(screen.queryByText("Also in LINE")).toBeNull();
  });

  it("opens a chat with the account, by its QR code when core could draw it", () => {
    const url = "https://line.me/R/ti/p/@rome";
    const open = () => screen.getByRole("link", { name: "Open a chat with the account" });
    renderService("line", line, withAccount({ chatLink: { url, qr: "data:image/png;base64,AA" } }));
    expect(open().getAttribute("href")).toBe(url);
    expect(open().querySelector("img")).toBeTruthy();
    cleanup();
    renderService("line", line, withAccount({ chatLink: { url } }));
    expect(open().getAttribute("href")).toBe(url);
    expect(screen.queryByRole("img")).toBeNull();
  });
});

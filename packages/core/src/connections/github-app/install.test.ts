import { describe, expect, it, rs } from "@rstest/core";
import { Effect } from "effect";
import { actOf } from "../actor/act.js";
import { toolData } from "../built-in-tool.js";
import { oauthDescriptor } from "../oauth/test-descriptor.js";
import type { ConnectionRegistry } from "../registry.js";
import { NoAnswer } from "../service-adapter.js";
import { githubAppInstall } from "./install.js";
import { heldAccount } from "../test-fixtures.js";

const GATEWAY = "https://github.gateway.test";
const INSTALL_URL = "https://github.com/apps/rome-os-dev/installations/new";

/** Each connection is on the grant `epoch` names. */
const registryOf = (epoch: () => string | null) =>
  ({
    grantOf: async () => (epoch() ? { grantEpoch: epoch() } : null),
  }) as unknown as Pick<ConnectionRegistry, "grantOf">;

const ACCOUNTS: Record<string, string> = { c1: "octocat", c2: "mona" };

function setup(
  options: {
    app?: { status: number; body: unknown };
    installations?: { status: number; body: unknown };
    repositories?: { status: number; body: unknown };
    appPermissions?: { status: number; body: unknown };
    connected?: boolean;
    goesAfterOneCall?: boolean;
  } = {},
) {
  let clock = 0;
  let signIn = 1;
  const askedAs: string[] = [];
  let installations = options.installations ?? {
    status: 200,
    body: { total_count: 2, installations: [] },
  };
  const fetchImpl = rs.fn(async (url: URL | string) => {
    const answer = String(url).startsWith(GATEWAY)
      ? (options.app ?? { status: 200, body: { slug: "rome-os-dev", installUrl: INSTALL_URL } })
      : String(url).includes("/repositories")
        ? (options.repositories ?? { status: 200, body: PICKED })
        : String(url).includes("/apps/")
          ? (options.appPermissions ?? { status: 200, body: { permissions: APP_PERMISSIONS } })
          : installations;
    return new Response(JSON.stringify(answer.body), { status: answer.status });
  });
  const read = githubAppInstall({
    gatewayUrl: GATEWAY,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    registry: registryOf(() => (options.connected === false ? null : `grant-${signIn}`)),
    accountOf: (id) => (options.goesAfterOneCall && askedAs.length > 0 ? undefined : ACCOUNTS[id]),
    connections: {
      callTool: ({ service, account, tool, args }) => {
        expect([service, tool, args.method]).toEqual(["github", "call", "GET"]);
        askedAs.push(`${account} ${args.path}`);
        return Effect.promise(async () => {
          const response = await fetchImpl(`https://api.github.com${args.path}`);
          return toolData({ status: response.status, data: await response.json(), headers: {} });
        });
      },
    },
    now: () => clock,
  });
  const calls = (host: string) =>
    fetchImpl.mock.calls.filter(([url]) => String(url).startsWith(host));
  return {
    read,
    calls,
    askedAs,
    tick: (ms: number) => void (clock += ms),
    signInAgain: () => void signIn++,
    setInstallations: (body: unknown) => void (installations = { status: 200, body }),
  };
}

const INSTALLATIONS = "https://api.github.com/user/installations";

const APP_PERMISSIONS = {
  actions: "write",
  contents: "write",
  emails: "read",
  gists: "write",
  members: "read",
  metadata: "read",
};

const PICKED = {
  total_count: 5,
  repositories: [{ name: "rome" }, { name: "rome-cloud" }, { name: "docs" }],
};

function installation(
  id: number,
  login: string,
  selection: "all" | "selected",
  updatedAt = "2026-12-01T00:00:00Z",
) {
  return { id, account: { login }, repository_selection: selection, updated_at: updatedAt };
}

const TWO_INSTALLATIONS = {
  total_count: 2,
  installations: [installation(1, "Jessie-QingYu", "all"), installation(2, "rome-os", "selected")],
};

describe("githubAppInstall", () => {
  it("names the gateway's install page and counts the installations as the connected account", async () => {
    const { read, calls } = setup();

    expect(await read("c1")).toEqual({
      url: INSTALL_URL,
      installations: 2,
      accounts: [],
      accountPermissions: ["emails", "gists"],
    });

    const [[url]] = calls(INSTALLATIONS);
    expect(String(url)).toBe("https://api.github.com/user/installations?per_page=100");
  });

  it("reports no installation as 0, the case the dashboard warns about", async () => {
    const { read } = setup({ installations: { status: 200, body: { total_count: 0 } } });
    expect(await read("c1")).toMatchObject({ url: INSTALL_URL, installations: 0, accounts: [] });
  });

  it("does not ask GitHub when the connection is not working", async () => {
    const { read, calls } = setup();
    expect(await read(null)).toEqual({
      url: INSTALL_URL,
      installations: null,
      accounts: null,
      accountPermissions: null,
    });
    expect(calls(INSTALLATIONS)).toHaveLength(0);
  });

  it("reports the installations unknown when GitHub refuses or no account is connected", async () => {
    const refused = setup({ installations: { status: 401, body: { message: "Bad credentials" } } });
    expect((await refused.read("c1")).installations).toBeNull();
    const nobody = setup({ connected: false });
    expect((await nobody.read("c1")).installations).toBeNull();
  });

  it("asks the gateway once, and again only a minute after it failed", async () => {
    const ok = setup();
    await ok.read(null);
    ok.tick(10 * 60_000);
    await ok.read(null);
    expect(ok.calls(GATEWAY)).toHaveLength(1);

    const down = setup({ app: { status: 503, body: { error: "github_unavailable" } } });
    expect((await down.read(null)).url).toBeNull();
    await down.read(null);
    expect(down.calls(GATEWAY)).toHaveLength(1);
    down.tick(60_000);
    await down.read(null);
    expect(down.calls(GATEWAY)).toHaveLength(2);
  });

  it("ends its request when GitHub takes longer than 5 seconds", async () => {
    rs.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const requests: AbortSignal[] = [];
    rs.stubGlobal("fetch", (_url: URL, { signal }: { signal: AbortSignal }) => {
      requests.push(signal);
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
      });
    });
    try {
      // The account's real tool, so that the limit has to reach the request.
      const { callTool } = actOf(
        oauthDescriptor("github_app").adapter!.createClient(
          heldAccount({
            material: { accessToken: "ghu_x" },
            expiresAt: "never",
          }),
        ),
        (call) => call(),
      );
      const read = githubAppInstall({
        gatewayUrl: GATEWAY,
        fetchImpl: async () => Response.json({ installUrl: INSTALL_URL }),
        registry: registryOf(() => "grant-1"),
        accountOf: (id) => ACCOUNTS[id],
        connections: {
          callTool: ({ tool, args }) =>
            Effect.tryPromise({
              try: (interrupted) => callTool!(tool, args, interrupted),
              catch: (cause) => new NoAnswer({ cause }),
            }),
        },
      });
      const answer = read("c1");
      await rs.advanceTimersByTimeAsync(4_900);
      const [request] = requests;
      expect(request.aborted).toBe(false);
      await rs.advanceTimersByTimeAsync(200);
      expect(await answer).toMatchObject({ url: INSTALL_URL, installations: null });
      expect(request.aborted).toBe(true);
    } finally {
      rs.useRealTimers();
      rs.unstubAllGlobals();
    }
  });

  it("keeps no unanswered count, so the next look asks GitHub again", async () => {
    const { read, calls } = setup({ installations: { status: 502, body: {} } });
    expect((await read("c1")).installations).toBeNull();
    await read("c1");
    expect(calls(INSTALLATIONS)).toHaveLength(2);
  });

  it("asks GitHub once for looks that come while it has not answered yet", async () => {
    // The dashboard looks every half second while the count is unknown, more
    // often than a slow GitHub may answer.
    const { read, calls } = setup({ installations: { status: 502, body: {} } });
    const answers = await Promise.all([read("c1"), read("c1"), read("c1")]);
    expect(answers.map((answer) => answer.installations)).toEqual([null, null, null]);
    expect(calls(INSTALLATIONS)).toHaveLength(1);
  });

  it("keeps a count 15 seconds for one sign-in, and asks again at once after another", async () => {
    const { read, calls, tick, signInAgain } = setup();
    await read("c1");
    tick(10_000);
    await read("c1");
    expect(calls(INSTALLATIONS)).toHaveLength(1);
    tick(5_000);
    await read("c1");
    expect(calls(INSTALLATIONS)).toHaveLength(2);
    signInAgain();
    await read("c1");
    expect(calls(INSTALLATIONS)).toHaveLength(3);
  });

  it("keeps a count of none 2 seconds, so an install just made shows", async () => {
    const { read, tick, setInstallations } = setup({
      installations: { status: 200, body: { total_count: 0, installations: [] } },
    });
    expect((await read("c1")).installations).toBe(0);
    setInstallations(TWO_INSTALLATIONS);
    tick(1_000);
    expect((await read("c1")).installations).toBe(0);
    tick(1_000);
    expect((await read("c1")).installations).toBe(2);
  });

  it("asks for each connection as its own account, and keeps both answers", async () => {
    const { read, askedAs } = setup({ installations: { status: 200, body: TWO_INSTALLATIONS } });
    for (const connection of ["c1", "c2", "c1", "c2"]) await read(connection);
    expect(askedAs).toEqual([
      "octocat /user/installations?per_page=100",
      "octocat /user/installations/2/repositories?per_page=3",
      "octocat /apps/rome-os-dev",
      "mona /user/installations?per_page=100",
      "mona /user/installations/2/repositories?per_page=3",
    ]);
  });

  it("asks nothing more for a connection that goes while it is read", async () => {
    const { read, askedAs } = setup({
      installations: { status: 200, body: TWO_INSTALLATIONS },
      goesAfterOneCall: true,
    });
    await read("c1");
    expect(askedAs).toEqual(["octocat /user/installations?per_page=100"]);
  });

  it("asks the gateway once for connections read together, and tells each", async () => {
    const { read, calls } = setup();
    for (const { url, accountPermissions } of await Promise.all([read("c1"), read("c2")]))
      expect([url, accountPermissions]).toEqual([INSTALL_URL, expect.any(Array)]);
    expect(calls(GATEWAY)).toHaveLength(1);
  });

  it("names each installation's account, and the first picked repositories with their count", async () => {
    const { read, calls } = setup({ installations: { status: 200, body: TWO_INSTALLATIONS } });

    expect((await read("c1")).accounts).toEqual([
      {
        login: "Jessie-QingYu",
        allRepositories: true,
        repositories: null,
        repositoryCount: null,
        organization: false,
        settingsUrl: null,
        newPermissions: null,
      },
      {
        login: "rome-os",
        allRepositories: false,
        repositories: ["rome", "rome-cloud", "docs"],
        repositoryCount: 5,
        organization: false,
        settingsUrl: null,
        newPermissions: null,
      },
    ]);
    // Only the installation on picked repositories is asked which.
    expect(calls("https://api.github.com/user/").map(([url]) => String(url))).toEqual([
      "https://api.github.com/user/installations?per_page=100",
      "https://api.github.com/user/installations/2/repositories?per_page=3",
    ]);
  });

  it("keeps the picked repositories 5 minutes, and asks again for an updated installation", async () => {
    const { read, calls, tick, setInstallations } = setup({
      installations: { status: 200, body: TWO_INSTALLATIONS },
    });
    const listed = () => calls("https://api.github.com/user/installations/2/").length;
    await read("c1");
    tick(4 * 60_000);
    await read("c1");
    expect(listed()).toBe(1);
    tick(60_000);
    await read("c1");
    expect(listed()).toBe(2);

    setInstallations({
      total_count: 2,
      installations: [
        installation(1, "Jessie-QingYu", "all"),
        installation(2, "rome-os", "selected", "2026-12-06T00:00:00Z"),
      ],
    });
    tick(15_000);
    await read("c1");
    expect(listed()).toBe(3);
  });

  it("still names the account when GitHub does not list its repositories, and asks again next time", async () => {
    const { read, calls, tick } = setup({
      installations: { status: 200, body: TWO_INSTALLATIONS },
      repositories: { status: 502, body: {} },
    });
    expect((await read("c1")).accounts?.[1]).toMatchObject({
      login: "rome-os",
      allRepositories: false,
      repositories: null,
      repositoryCount: null,
    });
    tick(15_000);
    await read("c1");
    expect(calls("https://api.github.com/user/installations/2/")).toHaveLength(2);
  });

  it("asks again after another sign-in, which may reach more repositories", async () => {
    const { read, calls, signInAgain } = setup({
      installations: { status: 200, body: TWO_INSTALLATIONS },
    });
    await read("c1");
    signInAgain();
    await read("c1");
    expect(calls("https://api.github.com/user/installations/2/")).toHaveLength(2);
  });

  describe("new permissions", () => {
    function approved(
      id: number,
      login: string,
      type: "User" | "Organization",
      permissions: Record<string, string>,
    ) {
      return {
        ...installation(id, login, "all"),
        target_type: type,
        html_url: `https://github.com/settings/installations/${id}`,
        permissions,
      };
    }

    it("names the permissions an installation has not approved, or holds at a lower level", async () => {
      const { read } = setup({
        installations: {
          status: 200,
          body: {
            total_count: 1,
            installations: [
              approved(3, "rome-os", "Organization", { actions: "read", metadata: "read" }),
            ],
          },
        },
      });
      expect((await read("c1")).accounts?.[0]).toMatchObject({
        organization: true,
        settingsUrl: "https://github.com/settings/installations/3",
        newPermissions: ["actions", "contents", "members"],
      });
    });

    it("skips organization permissions on a person's own account, and account permissions everywhere", async () => {
      const { read } = setup({
        installations: {
          status: 200,
          body: {
            total_count: 1,
            installations: [
              approved(4, "Jessie-QingYu", "User", {
                actions: "write",
                contents: "write",
                metadata: "read",
              }),
            ],
          },
        },
      });
      const install = await read("c1");
      expect(install.accounts?.[0]).toMatchObject({ organization: false, newPermissions: [] });
      expect(install.accountPermissions).toEqual(["emails", "gists"]);
    });

    it("knows no new permissions while GitHub does not name the app's, and asks again next time", async () => {
      const { read, calls, tick } = setup({
        installations: {
          status: 200,
          body: { total_count: 1, installations: [approved(5, "rome-os", "Organization", {})] },
        },
        appPermissions: { status: 502, body: {} },
      });
      const install = await read("c1");
      expect(install.accounts?.[0].newPermissions).toBeNull();
      expect(install.accountPermissions).toBeNull();
      tick(15_000);
      await read("c1");
      expect(calls("https://api.github.com/apps/rome-os-dev")).toHaveLength(2);
    });

    it("keeps the app's permissions 10 minutes", async () => {
      const { read, calls, tick } = setup();
      await read("c1");
      tick(9 * 60_000);
      await read("c1");
      expect(calls("https://api.github.com/apps/")).toHaveLength(1);
      tick(60_000);
      await read("c1");
      expect(calls("https://api.github.com/apps/")).toHaveLength(2);
    });
  });
});

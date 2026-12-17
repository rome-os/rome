import { describe, expect, it, rs } from "@rstest/core";
import type { Action } from "../../apps/actions/types.js";
import type { ConnectionState } from "../types.js";
import {
  GITHUB_APP_WATCH_ACTION,
  type GithubAppWatch,
  registerGithubAppActions,
} from "./actions.js";

const GATEWAY = "https://github.gateway.test";
const MAILBOX = "https://relay.test/h/mailbox.signature";
const SECRET = "s".repeat(64);

function setup(
  options: {
    state?: ConnectionState | null;
    token?: string | null;
    answer?: { status: number; body: unknown };
    kept?: GithubAppWatch[];
    /** The key this Rome keeps, as the Connector copied it. */
    secret?: string | null;
  } = {},
) {
  let action: Action | undefined;
  let kept: GithubAppWatch[] = options.kept ?? [];
  const fetchImpl = rs.fn(
    async (_url: URL, _init?: RequestInit) =>
      new Response(
        JSON.stringify(
          options.answer?.body ?? { repo: "acme/widgets", repositoryId: 1, installationId: 2 },
        ),
        { status: options.answer?.status ?? 200 },
      ),
  );
  const state = options.state === undefined ? "working" : options.state;
  const { renew } = registerGithubAppActions(
    { register: (registered) => void (action = registered) },
    { find: (kind) => (kind === "github_app" ? [{ state: () => state }] : []) as never },
    {
      gatewayUrl: GATEWAY,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      readToken: async () => (options.token === undefined ? "ghu_token" : options.token),
      bearer: async () => "instance-jwt",
      watches: {
        get: async () => kept,
        set: async (watches) => {
          kept = watches;
        },
      },
      depositSecret: async () => (options.secret === undefined ? SECRET : options.secret),
    },
  );
  const run = (args: Record<string, unknown>) =>
    action!.execute(args, {} as never) as Promise<{
      status: string;
      error?: string;
      data?: unknown;
    }>;
  return {
    run,
    fetchImpl,
    renew,
    kept: () => kept,
    name: action!.config.name,
    inputSchema: action!.inputSchema,
  };
}

const sent = (fetchImpl: ReturnType<typeof setup>["fetchImpl"]) => {
  const [url, init] = fetchImpl.mock.calls[0];
  return {
    url: String(url),
    method: init?.method,
    auth: new Headers(init?.headers).get("authorization"),
    body: JSON.parse(String(init?.body)),
  };
};

describe(GITHUB_APP_WATCH_ACTION, () => {
  it("follows a repository through the gateway with the guardian's token and the mailbox", async () => {
    const { run, fetchImpl, name } = setup();
    expect(name).toBe("core:github_app_watch");
    const result = await run({ repo: "acme/widgets", depositUrl: MAILBOX });
    expect(result).toEqual({
      status: "ok",
      data: { repo: "acme/widgets", repositoryId: 1, installationId: 2 },
    });
    expect(sent(fetchImpl)).toEqual({
      url: `${GATEWAY}/v1/watch`,
      method: "POST",
      auth: "Bearer instance-jwt",
      body: {
        repo: "acme/widgets",
        depositUrl: MAILBOX,
        depositSecret: SECRET,
        userToken: "ghu_token",
      },
    });
  });

  it("only checks on a dry run, naming no mailbox", async () => {
    const { run, fetchImpl } = setup();
    await run({ repo: "acme/widgets", dryRun: true });
    expect(sent(fetchImpl).body).toEqual({
      repo: "acme/widgets",
      userToken: "ghu_token",
      dryRun: true,
    });
  });

  it("stops a watch with DELETE", async () => {
    const { run, fetchImpl } = setup({ answer: { status: 200, body: { removed: true } } });
    await run({ repo: "acme/widgets", stop: true });
    expect(sent(fetchImpl)).toMatchObject({ method: "DELETE", body: { repo: "acme/widgets" } });
  });

  it("asks for a reconnect, calling nothing, when the connection by repository is broken", async () => {
    const { run, fetchImpl } = setup({ state: "broken" });
    const result = await run({ repo: "acme/widgets", dryRun: true });
    expect(result.error).toMatch(/^github_app_connection_broken:/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("forgets a stopped repository while GitHub is not connected by repository", async () => {
    const kept = [{ repo: "acme/widgets", depositUrl: MAILBOX, depositSecret: SECRET }];
    const s = setup({ state: null, kept });
    const result = await s.run({ repo: "acme/widgets", stop: true });
    expect(result.error).toMatch(/^github_app_not_connected:/);
    expect(s.kept()).toEqual([]);
  });

  it("answers github_app_not_connected, calling nothing, when GitHub is not connected by repository", async () => {
    for (const options of [{ state: null }, { token: null }]) {
      const { run, fetchImpl } = setup(options);
      const result = await run({ repo: "acme/widgets", dryRun: true });
      expect(result.error).toMatch(/^github_app_not_connected:/);
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it("says where to install the app when it doesn't hold the repository", async () => {
    const { run } = setup({
      answer: {
        status: 404,
        body: {
          error: "not_installed",
          installUrl: "https://github.com/apps/rome-os-dev/installations/new",
        },
      },
    });
    const result = await run({ repo: "acme/widgets", dryRun: true });
    expect(result.error).toMatch(/^github_app_not_installed:/);
    expect(result.error).toContain("https://github.com/apps/rome-os-dev/installations/new");
  });

  it("asks for a reconnect when GitHub refuses the token", async () => {
    const { run } = setup({ answer: { status: 401, body: { error: "bad_user_token" } } });
    const result = await run({ repo: "acme/widgets", dryRun: true });
    expect(result.error).toMatch(/^github_app_connection_broken:/);
  });

  it("needs the mailbox to follow", async () => {
    const { run, fetchImpl } = setup();
    const result = await run({ repo: "acme/widgets" });
    expect(result.status).toBe("error");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("keeps each watch it starts, in GitHub's spelling, and renews them until stopped", async () => {
    const s = setup({
      answer: { status: 200, body: { repo: "Acme/Widgets", repositoryId: 1, installationId: 2 } },
    });
    await s.run({ repo: "acme/widgets", depositUrl: MAILBOX });
    await s.run({ repo: "Acme/Widgets", depositUrl: MAILBOX });
    expect(s.kept()).toEqual([
      { repo: "Acme/Widgets", depositUrl: MAILBOX, depositSecret: SECRET },
    ]);
    // A check records nothing.
    await s.run({ repo: "acme/other", dryRun: true });
    expect(s.kept()).toHaveLength(1);

    s.fetchImpl.mockClear();
    await s.renew();
    expect(sent(s.fetchImpl)).toMatchObject({
      method: "POST",
      body: {
        repo: "Acme/Widgets",
        depositUrl: MAILBOX,
        depositSecret: SECRET,
        userToken: "ghu_token",
      },
    });

    await s.run({ repo: "acme/widgets", stop: true });
    expect(s.kept()).toEqual([]);
  });

  it("moves every kept watch to the newest mailbox URL, so renewals send one URL", async () => {
    const OLD = "https://relay.test/h/mailbox.signature";
    const NEW = "https://relay.test/h/mailbox.signature/apps/connector/github";
    const s = setup({
      kept: ["acme/a", "acme/b"].map((repo) => ({ repo, depositUrl: OLD, depositSecret: SECRET })),
      answer: { status: 200, body: { repo: "acme/b" } },
    });
    await s.run({ repo: "acme/b", depositUrl: NEW });
    expect(s.kept()).toEqual([
      { repo: "acme/a", depositUrl: NEW, depositSecret: SECRET },
      { repo: "acme/b", depositUrl: NEW, depositSecret: SECRET },
    ]);

    s.fetchImpl.mockClear();
    await s.renew();
    const renewed = s.fetchImpl.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    expect(renewed.map((body) => body.repo)).toEqual(["acme/a", "acme/b"]);
    for (const body of renewed) {
      expect(body).toMatchObject({ depositUrl: NEW, depositSecret: SECRET });
    }
  });

  it("signs with the key this Rome keeps, not one the caller passes", async () => {
    const OTHER = "x".repeat(40);
    const s = setup({
      kept: [{ repo: "acme/a", depositUrl: MAILBOX, depositSecret: SECRET }],
      answer: { status: 200, body: { repo: "acme/b" } },
    });
    const result = await s.run({ repo: "acme/b", depositUrl: MAILBOX, depositSecret: OTHER });
    expect(result.status).toBe("ok");
    expect(sent(s.fetchImpl).body.depositSecret).toBe(SECRET);
    expect(s.kept().map((w) => w.depositSecret)).toEqual([SECRET, SECRET]);
  });

  it("uses the kept watches' key before the Connector has copied it", async () => {
    const OLD_SECRET = "o".repeat(64);
    const s = setup({
      secret: null,
      kept: [{ repo: "acme/a", depositUrl: MAILBOX, depositSecret: OLD_SECRET }],
      answer: { status: 200, body: { repo: "acme/b" } },
    });
    await s.run({ repo: "acme/b", depositUrl: MAILBOX });
    expect(sent(s.fetchImpl).body.depositSecret).toBe(OLD_SECRET);
  });

  it("refuses to follow when no key is kept", async () => {
    const s = setup({ secret: null });
    const result = await s.run({ repo: "acme/b", depositUrl: MAILBOX, depositSecret: SECRET });
    expect(result.error).toMatch(/^github_app_unavailable:/);
    expect(s.fetchImpl).not.toHaveBeenCalled();
    expect(s.kept()).toEqual([]);
  });

  it("renews with the kept key, not a watch's stale one", async () => {
    const s = setup({
      kept: [{ repo: "acme/a", depositUrl: MAILBOX, depositSecret: "t".repeat(64) }],
      answer: { status: 200, body: {} },
    });
    await s.renew();
    expect(sent(s.fetchImpl).body.depositSecret).toBe(SECRET);
  });

  it("does not offer callers a key to pass", () => {
    const { inputSchema } = setup();
    expect(Object.keys((inputSchema as { properties: object }).properties)).not.toContain(
      "depositSecret",
    );
  });

  it("keeps every watch when several start or stop at once", async () => {
    let action: Action | undefined;
    let kept: GithubAppWatch[] = [{ repo: "acme/old", depositUrl: MAILBOX, depositSecret: SECRET }];
    const tick = () => new Promise((resolve) => setTimeout(resolve, 1));
    registerGithubAppActions(
      { register: (registered) => void (action = registered) },
      { find: () => [{ state: () => "working" }] as never },
      {
        gatewayUrl: GATEWAY,
        // The gateway answers with the repository it was asked for.
        fetchImpl: (async (_url: URL, init?: RequestInit) =>
          new Response(JSON.stringify({ repo: JSON.parse(String(init?.body)).repo }))) as never,
        readToken: async () => "ghu_token",
        bearer: async () => "instance-jwt",
        // A store whose reads and writes yield, as the database's do.
        watches: {
          get: async () => {
            await tick();
            return kept;
          },
          set: async (watches) => {
            await tick();
            kept = watches;
          },
        },
        depositSecret: async () => SECRET,
      },
    );
    const run = (args: Record<string, unknown>) => action!.execute(args, {} as never);
    await Promise.all([
      ...["acme/a", "acme/b", "acme/c"].map((repo) => run({ repo, depositUrl: MAILBOX })),
      run({ repo: "acme/old", stop: true }),
    ]);
    expect(kept.map((w) => w.repo).sort()).toEqual(["acme/a", "acme/b", "acme/c"]);
  });

  it("never sends a watch again that a stop ended during a renewal pass", async () => {
    const kept = ["acme/a", "acme/b"].map((repo) => ({
      repo,
      depositUrl: MAILBOX,
      depositSecret: SECRET,
    }));
    const s = setup({ kept, answer: { status: 200, body: {} } });
    await Promise.all([s.renew(), s.run({ repo: "acme/b", stop: true })]);
    const calls = s.fetchImpl.mock.calls.map(
      ([, init]) => `${init?.method} ${JSON.parse(String(init?.body)).repo}`,
    );
    expect(calls.sort()).toEqual(["DELETE acme/b", "POST acme/a"]);
    expect(s.kept().map((w) => w.repo)).toEqual(["acme/a"]);
  });

  it("renews nothing, and keeps the watches, while GitHub is not connected by repository", async () => {
    const kept = [{ repo: "acme/widgets", depositUrl: MAILBOX, depositSecret: SECRET }];
    const s = setup({ state: null, kept });
    await s.renew();
    expect(s.fetchImpl).not.toHaveBeenCalled();
    expect(s.kept()).toEqual(kept);
  });
});

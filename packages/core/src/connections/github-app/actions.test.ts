import { createHmac } from "node:crypto";
import { githubAppReceiver } from "./receiver.js";
import { createTestDb } from "../../test/db.js";
import { GithubAppWatches } from "../../db/repositories/github-app-watches.js";
import { afterEach, describe, expect, it, rs } from "@rstest/core";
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

const close: (() => void)[] = [];
afterEach(() => {
  for (const dispose of close.splice(0)) dispose();
});

function store(initial: GithubAppWatch[]) {
  const test = createTestDb();
  close.push(test.close);
  const watches = new GithubAppWatches(test.db);
  for (const watch of initial) watches.put(watch);
  return watches;
}

function setup(
  options: {
    state?: ConnectionState | null;
    token?: string | null;
    answer?: { status: number; body: unknown };
    kept?: GithubAppWatch[];
    missingMailbox?: boolean;
  } = {},
) {
  let action: Action | undefined;
  const watches = store(options.kept ?? []);
  const release = rs.fn();
  const claimMailbox = rs.fn(() => release);
  const fetchImpl = rs.fn(
    async (_url: URL, _init?: RequestInit) =>
      new Response(
        JSON.stringify(
          options.answer?.body ?? { repo: "acme/widgets", repositoryId: 1, installationId: 2 },
        ),
        { status: options.answer?.status ?? 200 },
      ),
  );
  const github = rs.fn(async (url: URL, _init?: RequestInit) => {
    const id = Number(url.pathname.split("/").pop());
    return Response.json({ id, full_name: watches.get(String(id))?.repo });
  });
  const state = options.state === undefined ? "working" : options.state;
  const { renew, admission } = registerGithubAppActions(
    { register: (registered) => void (action = registered) },
    { find: (kind) => (kind === "github_app" ? [{ state: () => state }] : []) as never },
    {
      gatewayUrl: GATEWAY,
      endpoint: async () => (options.missingMailbox ? null : MAILBOX),
      secret: () => SECRET,
      claimMailbox,
      fetchImpl: (url, init) => {
        const target = new URL(String(url));
        return target.origin === GATEWAY ? fetchImpl(target, init) : github(target, init);
      },
      readToken: async () => (options.token === undefined ? "ghu_token" : options.token),
      bearer: async () => "instance-jwt",
      watches,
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
    release,
    claimMailbox,
    github,
    admission,
    kept: () => watches.keys().map((repo) => watches.get(repo)!),
    name: action!.config.name,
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
    const result = await run({
      repo: "acme/widgets",
      depositUrl: "https://other.test/h/another",
      depositSecret: "x".repeat(64),
    });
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

  it("needs the instance mailbox to follow", async () => {
    const { run, fetchImpl } = setup({ missingMailbox: true });
    const result = await run({ repo: "acme/widgets" });
    expect(result.status).toBe("error");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("moves a legacy watch to the current endpoint on renewal and releases the last claim on stop", async () => {
    const s = setup({
      kept: [
        {
          repo: "acme/widgets",
          depositUrl: "https://old.test/h/box",
          depositSecret: "x".repeat(64),
        },
      ],
    });
    expect(s.claimMailbox).toHaveBeenCalledOnce();
    await s.renew();
    expect(sent(s.fetchImpl).body).toMatchObject({ depositUrl: MAILBOX, depositSecret: SECRET });
    expect(s.kept()).toEqual([{ repo: "acme/widgets" }]);
    await s.run({ repo: "acme/widgets", stop: true });
    expect(s.release).toHaveBeenCalledOnce();
  });

  it("keeps each watch it starts, in GitHub's spelling, and renews them until stopped", async () => {
    const s = setup({
      answer: { status: 200, body: { repo: "Acme/Widgets", repositoryId: 1, installationId: 2 } },
    });
    await s.run({ repo: "acme/widgets", depositUrl: MAILBOX, depositSecret: SECRET });
    await s.run({ repo: "Acme/Widgets", depositUrl: MAILBOX, depositSecret: SECRET });
    expect(s.kept()).toEqual([{ repo: "Acme/Widgets" }]);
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

  it("keeps every watch when several start or stop at once", async () => {
    let action: Action | undefined;
    const watches = store([{ repo: "acme/old", depositUrl: MAILBOX, depositSecret: SECRET }]);
    registerGithubAppActions(
      { register: (registered) => void (action = registered) },
      { find: () => [{ state: () => "working" }] as never },
      {
        gatewayUrl: GATEWAY,
        endpoint: async () => MAILBOX,
        secret: () => SECRET,
        claimMailbox: () => () => {},
        // The gateway answers with the repository it was asked for.
        fetchImpl: (async (_url: URL, init?: RequestInit) => {
          const { repo } = JSON.parse(String(init?.body));
          return Response.json({ repo, repositoryId: repo.charCodeAt(5) });
        }) as never,
        readToken: async () => "ghu_token",
        bearer: async () => "instance-jwt",
        watches,
      },
    );
    const run = (args: Record<string, unknown>) => action!.execute(args, {} as never);
    await Promise.all([
      ...["acme/a", "acme/b", "acme/c"].map((repo) =>
        run({ repo, depositUrl: MAILBOX, depositSecret: SECRET }),
      ),
      run({ repo: "acme/old", stop: true }),
    ]);
    expect(
      watches
        .keys()
        .map((key) => watches.get(key)?.repo)
        .sort(),
    ).toEqual(["acme/a", "acme/b", "acme/c"]);
  });

  it("stops a renamed repository using the original follow after renewal", async () => {
    const s = setup({
      kept: [{ repo: "acme/old" }],
      answer: { status: 200, body: { repo: "acme/new", repositoryId: 1 } },
    });
    await s.renew();
    s.fetchImpl.mockClear();
    await s.run({ repo: "acme/old", stop: true });
    expect(s.kept()).toEqual([]);
    expect(sent(s.fetchImpl)).toMatchObject({
      method: "DELETE",
      body: { repo: "acme/new" },
    });
    expect(s.release).toHaveBeenCalledTimes(1);
    await s.renew();
    expect(s.fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("coalesces a follow by the new name and also stops by that name", async () => {
    const s = setup({
      kept: [{ repo: "acme/old" }],
      answer: { status: 200, body: { repo: "Acme/New", repositoryId: 1 } },
    });
    await s.renew();
    await s.run({ repo: "acme/new" });
    expect(s.kept()).toEqual([{ repo: "Acme/New", aliases: ["acme/old"] }]);
    await s.run({ repo: "ACME/New", stop: true });
    expect(s.kept()).toEqual([]);
    expect(s.release).toHaveBeenCalledTimes(1);
    s.fetchImpl.mockClear();
    await s.renew();
    expect(s.fetchImpl).not.toHaveBeenCalled();
  });

  it("merges a new-name follow that preceded renewal of the old name", async () => {
    const s = setup({
      kept: [{ repo: "acme/old" }],
      answer: { status: 200, body: { repo: "Acme/New", repositoryId: 1 } },
    });
    await s.run({ repo: "acme/new" });
    await s.renew();
    expect(s.kept()).toHaveLength(1);
    await s.run({ repo: "acme/old", stop: true });
    expect(s.kept()).toEqual([]);
  });

  it("preserves a second repository when GitHub reuses its old name", async () => {
    const s = setup({ kept: [{ repo: "acme/c" }] });
    s.fetchImpl.mockImplementation(async (_url, init) => {
      const { repo } = JSON.parse(String(init?.body));
      return Response.json({
        repo: repo === "acme/c" ? "acme/a" : repo,
        repositoryId: repo === "acme/b" ? 1 : 2,
      });
    });
    s.fetchImpl.mockImplementationOnce(async () =>
      Response.json({ repo: "acme/b", repositoryId: 1 }),
    );
    await s.run({ repo: "acme/a" });
    await s.renew();
    expect(s.kept()).toHaveLength(2);
    await s.run({ repo: "acme/a", stop: true });
    expect(s.kept()).toEqual([{ repo: "acme/b" }]);
    await s.run({ repo: "acme/b", stop: true });
    expect(s.kept()).toEqual([]);
  });

  it.each([
    "org/a",
    "org/c",
  ])("retires a reused name even when the new owner redirects to %s", async (canonical) => {
    const s = setup();
    s.fetchImpl.mockImplementationOnce(async () =>
      Response.json({ repo: "org/b", repositoryId: 1 }),
    );
    await s.run({ repo: "org/a" });
    s.fetchImpl.mockClear();
    s.fetchImpl.mockImplementationOnce(async () =>
      Response.json({ repo: canonical, repositoryId: 2 }),
    );
    await s.run({ repo: "org/a" });
    expect(sent(s.fetchImpl).body.repo).toBe("org/a");
    expect(s.kept()).toHaveLength(2);
    await s.run({ repo: "org/a", stop: true });
    await s.run({ repo: "org/a", stop: true });
    expect(s.kept().map((w) => w.repo)).toEqual(["org/b"]);
    s.fetchImpl.mockClear();
    s.fetchImpl.mockImplementationOnce(async () =>
      Response.json({ repo: "org/b", repositoryId: 1 }),
    );
    await s.renew();
    expect(sent(s.fetchImpl)).toMatchObject({ method: "POST", body: { repo: "org/b" } });
  });

  it("renews one GitHub ID once across multiple aliases and can stop through any name", async () => {
    for (const name of ["org/a", "org/b", "org/c"]) {
      const s = setup({ answer: { status: 200, body: { repo: "org/c", repositoryId: 42 } } });
      await s.run({ repo: "org/a" });
      await s.run({ repo: "org/b" });
      expect(s.kept()).toHaveLength(1);
      s.fetchImpl.mockClear();
      await s.renew();
      expect(s.fetchImpl).toHaveBeenCalledTimes(1);
      await s.run({ repo: name, stop: true });
      expect(s.kept()).toHaveLength(0);
      s.fetchImpl.mockClear();
      await s.renew();
      expect(s.fetchImpl).not.toHaveBeenCalled();
    }
  });

  it("replaces a canonical name held by an older ID or a legacy row before renewal", async () => {
    for (const legacy of [false, true]) {
      const s = setup({
        kept: legacy ? [{ repo: "org/main" }] : [],
        answer: { status: 200, body: { repo: "org/main", repositoryId: 2 } },
      });
      if (!legacy) {
        s.fetchImpl.mockImplementationOnce(async () =>
          Response.json({ repo: "org/main", repositoryId: 1 }),
        );
        await s.run({ repo: "org/main" });
      }
      await s.run({ repo: legacy ? "org/old" : "org/main" });
      expect(s.kept()).toHaveLength(1);
      await s.run({ repo: "org/main", stop: true });
      s.fetchImpl.mockClear();
      await s.renew();
      expect(s.fetchImpl).not.toHaveBeenCalled();
    }
  });

  it.each([
    false,
    true,
  ])("retains both IDs through chained renames, reversed=%s", async (reversed) => {
    const s = setup();
    for (const id of reversed ? [2, 1] : [1, 2]) {
      const repo = id === 1 ? "org/a" : "org/b";
      s.fetchImpl.mockResolvedValueOnce(Response.json({ repo, repositoryId: id }));
      await s.run({ repo });
    }
    s.github.mockImplementation(async (url) => {
      const id = Number(url.pathname.split("/").pop());
      return Response.json({ id, full_name: id === 1 ? "org/b" : "org/c" });
    });
    s.fetchImpl.mockImplementation(async (_url, init) => {
      const { repo } = JSON.parse(String(init?.body));
      return Response.json({ repo, repositoryId: repo === "org/b" ? 1 : 2 });
    });
    await s.renew();
    expect(
      s
        .kept()
        .map((w) => w.repo)
        .sort(),
    ).toEqual(["org/b", "org/c"]);
    await s.run({ repo: "org/b", stop: true });
    await s.run({ repo: "org/b", stop: true });
    expect(s.kept().map((w) => w.repo)).toEqual(["org/c"]);
  });

  it("defers an unknown signed repository during registration and rejects it after ID mismatch", async () => {
    const s = setup();
    await s.run({ repo: "acme/widgets" });
    const publish = rs.fn();
    const receiver = githubAppReceiver(
      () => SECRET,
      { publish },
      () => true,
      s.admission,
    );
    const receive = async (id: number) => {
      const body = Buffer.from(JSON.stringify({ repository: { id } }));
      return receiver.receive(
        {
          method: "POST",
          path: [],
          query: new URLSearchParams(),
          body,
          headers: {
            "X-GitHub-Event": "issues",
            "X-GitHub-Delivery": "delivery",
            "X-Hub-Signature-256":
              "sha256=" + createHmac("sha256", SECRET).update(body).digest("hex"),
          },
        },
        new AbortController().signal,
      );
    };
    let during;
    s.fetchImpl.mockImplementationOnce(async () => {
      during = await receive(2);
      return Response.json({ repo: "acme/widgets", repositoryId: 2 });
    });
    await s.renew();
    expect(during).toBe("not_yet");
    expect(await receive(2)).toBe("rejected");
    expect(publish).not.toHaveBeenCalled();
    expect(await receive(1)).toBe("taken");
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it("looks up the saved ID before renewing after a name changes hands", async () => {
    const s = setup({ answer: { status: 200, body: { repo: "org/old", repositoryId: 7 } } });
    await s.run({ repo: "org/old" });
    s.fetchImpl.mockClear();
    s.github.mockResolvedValueOnce(Response.json({ id: 7, full_name: "org/new" }));
    s.fetchImpl.mockResolvedValueOnce(Response.json({ repo: "org/new", repositoryId: 7 }));
    await s.renew();
    expect(String(s.github.mock.calls[0][0])).toEqual("https://api.github.com/repositories/7");
    expect(sent(s.fetchImpl).body.repo).toEqual("org/new");
    expect(s.kept()).toEqual([{ repo: "org/new", aliases: ["org/old"] }]);
  });

  it("never falls back to a name when the saved ID is unavailable", async () => {
    const s = setup();
    await s.run({ repo: "acme/widgets" });
    s.fetchImpl.mockClear();
    s.github.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await s.renew();
    expect(s.fetchImpl).not.toHaveBeenCalled();
    expect(s.kept()).toEqual([{ repo: "acme/widgets" }]);
  });

  it("refuses to replace the saved ID if the name changes during registration", async () => {
    const s = setup();
    await s.run({ repo: "org/old" });
    const before = s.kept();
    s.fetchImpl.mockResolvedValueOnce(Response.json({ repo: "org/new", repositoryId: 2 }));
    await s.renew();
    expect(s.kept()).toEqual(before);
  });

  it("retires the stale canonical name when a new follow redirects it to another ID", async () => {
    const s = setup();
    await s.run({ repo: "acme/widgets" });
    s.fetchImpl.mockResolvedValueOnce(Response.json({ repo: "org/new", repositoryId: 2 }));
    await s.run({ repo: "acme/widgets" });
    await s.run({ repo: "acme/widgets", stop: true });
    expect(s.kept()).toEqual([]);
  });

  it("keeps the repository ID and aliases after an incomplete gateway response", async () => {
    const s = setup({ answer: { status: 200, body: { repo: "org/main", repositoryId: 2 } } });
    await s.run({ repo: "org/old" });
    const before = s.kept();
    s.fetchImpl.mockImplementationOnce(async () => Response.json({ repo: "org/main" }));
    await s.renew();
    expect(s.kept()).toEqual(before);
    await s.run({ repo: "org/old", stop: true });
    expect(s.kept()).toEqual([]);
  });

  it("never sends a watch again that a stop ended during a renewal pass", async () => {
    const kept = ["acme/a", "acme/b"].map((repo) => ({
      repo,
      depositUrl: MAILBOX,
      depositSecret: SECRET,
    }));
    const s = setup({ kept, answer: { status: 200, body: { repo: "acme/a", repositoryId: 1 } } });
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

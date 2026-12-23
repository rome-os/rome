import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { GithubAppWatches } from "../../db/repositories/github-app-watches.js";
import { createTestDb } from "../../test/db.js";
import type { ConnectionState } from "../types.js";
import { createGithubAppWatches, type GithubAppWatch } from "./watch.js";

const GATEWAY = "https://github.gateway.test";
const MAILBOX = "https://relay.test/h/mailbox.signature";
const ENDPOINT = `${MAILBOX}/github_app`;
const SECRET = "s".repeat(64);
const WIDGETS = { repo: "acme/widgets", depositUrl: MAILBOX, depositSecret: SECRET };

const close: (() => void)[] = [];
afterEach(() => {
  for (const dispose of close.splice(0)) dispose();
});

function setup(
  options: {
    state?: ConnectionState | null;
    token?: string | null;
    /** Answers every call. Without it the gateway names the repository it was asked for. */
    answer?: { status: number; body: unknown };
    kept?: GithubAppWatch[];
    mailbox?: string | null;
  } = {},
) {
  const test = createTestDb();
  close.push(test.close);
  const watches = new GithubAppWatches(test.db);
  for (const watch of options.kept ?? []) watches.put(watch);
  const fetchImpl = rs.fn(async (_url: URL, init?: RequestInit) => {
    const { repo } = JSON.parse(String(init?.body)) as { repo: string };
    return new Response(JSON.stringify(options.answer?.body ?? { repo }), {
      status: options.answer?.status ?? 200,
    });
  });
  const state = options.state === undefined ? "working" : options.state;
  const mailbox = options.mailbox === undefined ? MAILBOX : options.mailbox;
  const app = createGithubAppWatches({
    gatewayUrl: GATEWAY,
    connections: {
      find: (kind) => (kind === "github_app" ? [{ state: () => state }] : []) as never,
    },
    watches,
    endpointUrl: async () => mailbox && `${mailbox}/github_app`,
    mailboxUrl: async () => mailbox,
    secret: () => SECRET,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    readToken: async () => (options.token === undefined ? "ghu_token" : options.token),
    bearer: async () => "instance-jwt",
  });
  return {
    app,
    fetchImpl,
    kept: () => watches.keys().map((repo) => watches.get(repo)!),
    calls: () =>
      fetchImpl.mock.calls.map(([url, init]) => ({
        url: String(url),
        method: init?.method,
        auth: new Headers(init?.headers).get("authorization"),
        body: JSON.parse(String(init?.body)),
      })),
  };
}

const errorOf = (result: { status: string; error?: string }) => result.error;

describe("the GitHub App's watches", () => {
  it("follow a repository through the gateway with the guardian's token and the mailbox", async () => {
    const { app, calls } = setup();
    expect(await app.follow("acme/widgets", ENDPOINT)).toEqual({
      status: "ok",
      data: { repo: "acme/widgets" },
    });
    expect(calls()).toEqual([
      {
        url: `${GATEWAY}/v1/watch`,
        method: "POST",
        auth: "Bearer instance-jwt",
        body: {
          repo: "acme/widgets",
          depositUrl: ENDPOINT,
          depositSecret: SECRET,
          userToken: "ghu_token",
        },
      },
    ]);
  });

  it("only check on a check, naming no mailbox and keeping nothing", async () => {
    const { app, calls, kept } = setup();
    await app.check("acme/widgets");
    expect(calls()[0].body).toEqual({ repo: "acme/widgets", userToken: "ghu_token", dryRun: true });
    expect(kept()).toEqual([]);
  });

  it("ask for a reconnect, calling nothing, when the connection by repository is broken", async () => {
    const { app, fetchImpl } = setup({ state: "broken" });
    expect(errorOf(await app.check("acme/widgets"))).toMatch(/^github_app_connection_broken:/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("answer github_app_not_connected, calling nothing, when GitHub is not connected by repository", async () => {
    for (const options of [{ state: null }, { token: null }]) {
      const { app, fetchImpl } = setup(options);
      expect(errorOf(await app.check("acme/widgets"))).toMatch(/^github_app_not_connected:/);
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it("say where to install the app when it doesn't hold the repository", async () => {
    const installUrl = "https://github.com/apps/rome-os-dev/installations/new";
    const { app } = setup({
      answer: { status: 404, body: { error: "not_installed", installUrl } },
    });
    const error = errorOf(await app.check("acme/widgets"));
    expect(error).toMatch(/^github_app_not_installed:/);
    expect(error).toContain(installUrl);
  });

  it("ask for a reconnect when GitHub refuses the token", async () => {
    const { app } = setup({ answer: { status: 401, body: { error: "bad_user_token" } } });
    expect(errorOf(await app.check("acme/widgets"))).toMatch(/^github_app_connection_broken:/);
  });

  it("are kept in GitHub's spelling, with the URL an older Rome takes events on, until stopped", async () => {
    const s = setup({ answer: { status: 200, body: { repo: "Acme/Widgets" } } });
    await s.app.follow("acme/widgets", ENDPOINT);
    await s.app.follow("Acme/Widgets", ENDPOINT);
    expect(s.kept()).toEqual([{ ...WIDGETS, repo: "Acme/Widgets" }]);
    await s.app.stop("acme/widgets");
    expect(s.calls().at(-1)).toMatchObject({ method: "DELETE", body: { repo: "acme/widgets" } });
    expect(s.kept()).toEqual([]);
  });

  it("keep nothing the gateway refused", async () => {
    const s = setup({ answer: { status: 503, body: {} } });
    expect(errorOf(await s.app.follow("acme/widgets", ENDPOINT))).toMatch(
      /^github_app_unavailable:/,
    );
    expect(s.kept()).toEqual([]);
  });

  it("move to this version's URL and secret at the first renewal", async () => {
    const s = setup({ kept: [{ ...WIDGETS, depositSecret: "older".repeat(10) }] });
    await s.app.renew();
    expect(s.calls()).toMatchObject([
      {
        method: "POST",
        body: { repo: "acme/widgets", depositUrl: ENDPOINT, depositSecret: SECRET },
      },
    ]);
  });

  it("are all kept when several start or stop at once", async () => {
    const s = setup({ kept: [{ ...WIDGETS, repo: "acme/old" }] });
    await Promise.all([
      ...["acme/a", "acme/b", "acme/c"].map((repo) => s.app.follow(repo, ENDPOINT)),
      s.app.stop("acme/old"),
    ]);
    expect(
      s
        .kept()
        .map(({ repo }) => repo)
        .sort(),
    ).toEqual(["acme/a", "acme/b", "acme/c"]);
  });

  it("are never sent again after a stop during a renewal pass", async () => {
    const s = setup({ kept: ["acme/a", "acme/b"].map((repo) => ({ ...WIDGETS, repo })) });
    await Promise.all([s.app.renew(), s.app.stop("acme/b")]);
    expect(
      s
        .calls()
        .map(({ method, body }) => `${method} ${body.repo}`)
        .sort(),
    ).toEqual(["DELETE acme/b", "POST acme/a"]);
    expect(s.kept().map(({ repo }) => repo)).toEqual(["acme/a"]);
  });

  it("are kept but not renewed while there is no mailbox or no connection by repository", async () => {
    for (const options of [{ mailbox: null }, { state: null }]) {
      const s = setup({ ...options, kept: [WIDGETS] });
      await s.app.renew();
      expect(s.fetchImpl).not.toHaveBeenCalled();
      expect(s.kept()).toEqual([WIDGETS]);
    }
  });

  it("forget a stopped repository while GitHub is not connected by repository", async () => {
    const s = setup({ state: null, kept: [WIDGETS] });
    expect(errorOf(await s.app.stop("acme/widgets"))).toMatch(/^github_app_not_connected:/);
    expect(s.kept()).toEqual([]);
  });
});

import { createHmac } from "node:crypto";
import { describe, expect, it } from "@rstest/core";
import { Effect } from "effect";
import type { ActionResult } from "../../apps/actions/types.js";
import { toolData, toolError } from "../built-in-tool.js";
import { NotRun } from "../connection-layer/connections.js";
import type { HttpCall } from "../http-call.js";
import { fakeGithub } from "./fake-github.js";
import { createGithubWatch, type OwedGithubEvent } from "./watch.js";

const MAILBOX = "https://relay.test/h/mailbox.signature";
const HOOK_URL = `${MAILBOX}/github`;
const APP_URL = `${MAILBOX}/github_app`;
const SECRET = "secret-1";
const REPO = { repo: "Acme/Widgets" };
const RUN = "provider:event:github.workflow_run";
const byRepo = (equals: string) => [{ field: "repository.full_name", equals }];

const NOT_BY_REPOSITORY: ActionResult = {
  status: "error",
  error: "github_app_not_connected: GitHub is not connected by repository.",
};

function setup(
  options: {
    secret?: string | null;
    mailbox?: boolean;
    owed?: OwedGithubEvent[] | Error;
    hooks?: Parameters<typeof fakeGithub>[0];
    /** What the GitHub App answers. By default GitHub is not connected by repository. */
    app?: ActionResult;
    connected?: boolean;
  } = {},
) {
  let secret = options.secret === undefined ? SECRET : (options.secret ?? undefined);
  const github = fakeGithub(options.hooks);
  const published: Record<string, unknown>[] = [];
  const appCalls: string[] = [];
  let claims = 0;
  const app = options.app ?? NOT_BY_REPOSITORY;
  const answer = (call: string) => async (repo: string, url?: string) => {
    if (call === "follow") secret ??= "made";
    appCalls.push([call, repo, url].filter(Boolean).join(" "));
    return app;
  };
  const mailbox = options.mailbox !== false;
  const watch = createGithubWatch({
    store: {
      secret: () => secret,
      ensureSecret: () => (secret ??= "made"),
      owed: () => {
        if (options.owed instanceof Error) throw options.owed;
        return options.owed ?? [];
      },
    },
    app: {
      check: answer("check"),
      follow: answer("follow"),
      stop: answer("stop"),
      renew: async () => {},
    },
    connections: {
      callTool: ({ args }) =>
        options.connected === false
          ? Effect.fail(
              new NotRun({
                reason: "not_connected",
                message: "github_not_connected: connection_required {} Connect it.",
              }),
            )
          : Effect.promise(() => github.call(args as unknown as HttpCall)).pipe(
              Effect.map((result) =>
                result.status === "ok"
                  ? toolData(result.data)
                  : toolError(result.status === "error" ? result.error : ""),
              ),
            ),
    },
    hookUrls: async () => ({
      url: mailbox ? HOOK_URL : null,
      former: mailbox ? [MAILBOX, `${MAILBOX}/apps/connector/github`] : [],
      direct: "https://rome.test/api/app-api/connector/webhook",
    }),
    appUrl: async () => (mailbox ? APP_URL : null),
    claimMailbox: () => {
      claims++;
      return () => {};
    },
    publish: (event) => void published.push(event),
  });
  return { watch, github, published, appCalls, claims: () => claims };
}

function delivery(
  body: string,
  headers: Record<string, string | undefined> = {},
  secret: string = SECRET,
) {
  const all = {
    "X-GitHub-Event": "workflow_run",
    "X-GitHub-Delivery": "guid-1",
    "X-Hub-Signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
    ...headers,
  };
  return {
    path: [],
    headers: Object.fromEntries(
      Object.entries(all).filter((entry): entry is [string, string] => entry[1] !== undefined),
    ),
    body: new TextEncoder().encode(body),
  };
}

describe("a delivery", () => {
  it("becomes one event under GitHub's name, id and body", async () => {
    const { watch, published } = setup();
    watch.start();
    const body = { action: "completed", repository: { full_name: "Acme/Widgets" } };
    expect(await watch.receive(delivery(JSON.stringify(body)))).toBe("taken");
    expect(published).toEqual([{ name: RUN, source: "connector", id: "guid-1", payload: body }]);
  });

  it("is refused without the signature of this Rome's secret", async () => {
    const { watch, published } = setup();
    watch.start();
    for (const wrong of [
      delivery("{}", {}, "another"),
      delivery("{}", { "X-Hub-Signature-256": undefined }),
      delivery("{}", { "X-Hub-Signature-256": "sha256=00" }),
      { ...delivery("{}"), body: new TextEncoder().encode('{"a":1}') },
      { ...delivery("{}"), body: null },
    ])
      expect(await watch.receive(wrong)).toBe("rejected");
    expect(published).toEqual([]);

    const before = setup({ secret: null });
    before.watch.start();
    expect(await before.watch.receive(delivery("{}"))).toBe("rejected");
  });

  it("that tests a new webhook is taken and publishes nothing", async () => {
    const { watch, published } = setup();
    watch.start();
    const ping = delivery("{}", { "X-GitHub-Event": "ping" });
    expect(await watch.receive(ping)).toBe("taken");
    expect(published).toEqual([]);
  });

  it("without an event name or id is refused, and a body that is no object reads as empty", async () => {
    const { watch, published } = setup();
    watch.start();
    for (const header of ["X-GitHub-Event", "X-GitHub-Delivery"])
      expect(await watch.receive(delivery("{}", { [header]: undefined }))).toBe("rejected");
    expect(await watch.receive(delivery("[1]"))).toBe("taken");
    expect(await watch.receive(delivery("not json"))).toBe("taken");
    expect(published.map(({ payload }) => payload)).toEqual([{}, {}]);
  });

  it("waits while routines do not listen yet, or any more", async () => {
    const { watch, published } = setup();
    expect(await watch.receive(delivery("{}"))).toBe("not_yet");
    watch.start();
    watch.stop();
    expect(await watch.receive(delivery("{}"))).toBe("not_yet");
    expect(published).toEqual([]);
  });
});

describe("start", () => {
  it("publishes what the Connector still owed, under the ids it would have used", () => {
    const owed = [
      { id: "guid-0", topic: RUN, payload: { action: "completed" } },
      { id: "guid-9", topic: "provider:event:github.push", payload: {} },
    ];
    const { watch, published } = setup({ owed });
    expect(published).toEqual([]);
    watch.start();
    expect(published).toEqual([
      { name: RUN, source: "connector", id: "guid-0", payload: { action: "completed" } },
      { name: "provider:event:github.push", source: "connector", id: "guid-9", payload: {} },
    ]);
  });

  it("goes on when what the Connector owed can not be read", async () => {
    const { watch } = setup({ owed: new Error("no such column: published_at") });
    watch.start();
    expect(await watch.receive(delivery("{}"))).toBe("taken");
  });

  it("holds the mailbox once something may post to it", async () => {
    const kept = setup();
    kept.watch.start();
    expect(kept.claims()).toBe(1);

    const fresh = setup({ secret: null });
    fresh.watch.start();
    expect(fresh.claims()).toBe(0);
    await fresh.watch.subscribe(REPO, ["push"]);
    await fresh.watch.subscribe(REPO, ["issues"]);
    expect(fresh.claims()).toBe(1);

    const byApp = setup({ secret: null, app: { status: "ok", data: { repo: "Acme/Widgets" } } });
    byApp.watch.start();
    expect(byApp.claims()).toBe(0);
    await byApp.watch.subscribe(REPO, ["push"]);
    expect(byApp.claims()).toBe(1);
  });
});

describe("subscribe", () => {
  it("makes a webhook and names the topics to bind to", async () => {
    const { watch, github } = setup();
    expect(await watch.subscribe(REPO, ["push", "Pull_Request"])).toEqual({
      status: "ok",
      data: {
        target: "Acme/Widgets",
        hookId: 1,
        events: ["push", "Pull_Request"],
        topics: ["provider:event:github.push", "provider:event:github.pull_request"],
        created: true,
        migrated: false,
        deletedDuplicates: 0,
        note: expect.stringContaining("`topics`"),
      },
    });
    expect(github.hooks[0].config).toMatchObject({ url: HOOK_URL, secret: SECRET });
  });

  it("follows a repository through the GitHub App, and an organization through a webhook", async () => {
    const { watch, github, appCalls } = setup({
      app: { status: "ok", data: { repo: "Acme/Widgets" } },
    });
    expect(await watch.subscribe(REPO, ["*"])).toEqual({
      status: "ok",
      data: {
        target: "Acme/Widgets",
        via: "github_app",
        events: ["*"],
        topics: null,
        note: expect.stringContaining("provider:event:github.<event>"),
      },
    });
    expect(appCalls).toEqual([`follow Acme/Widgets ${APP_URL}`]);
    expect(github.calls).toEqual([]);

    expect(await watch.subscribe({ org: "Acme" }, ["push"])).toMatchObject({
      status: "ok",
      data: { target: "Acme", hookId: 1 },
    });
    expect(github.calls).toContain("POST /orgs/Acme/hooks");
  });

  it("makes no webhook when the GitHub App refuses the repository", async () => {
    const error = "github_app_not_installed: Install it.";
    const { watch, github } = setup({ app: { status: "error", error } });
    expect(await watch.subscribe(REPO, ["push"])).toEqual({ status: "error", error });
    expect(github.calls).toEqual([]);
  });

  it("merges the events of two calls made at once into one webhook", async () => {
    const { watch, github } = setup();
    await Promise.all([
      watch.subscribe(REPO, ["push"]),
      watch.subscribe({ repo: "acme/widgets" }, ["issues"]),
    ]);
    expect(github.hooks.map(({ events }) => events)).toEqual([["push", "issues"]]);
  });

  it("goes on after a call that failed", async () => {
    const { watch, github } = setup();
    github.refuse = () => ({ status: 403, data: { message: "Must have admin rights" } });
    expect(await watch.subscribe(REPO, ["push"])).toEqual({
      status: "error",
      error: "GitHub webhook subscribe failed: Must have admin rights",
    });
    github.refuse = () => undefined;
    expect((await watch.subscribe(REPO, ["push"])).status).toBe("ok");
  });

  it("says what is missing: a mailbox, or a connection", async () => {
    const noMailbox = expect.stringContaining("no relay mailbox configured");
    expect(await setup({ mailbox: false }).watch.subscribe(REPO, ["push"])).toEqual({
      status: "error",
      error: noMailbox,
    });
    const app: ActionResult = { status: "ok", data: { repo: "Acme/Widgets" } };
    const throughApp = setup({ mailbox: false, app });
    expect(await throughApp.watch.subscribe(REPO, ["push"])).toEqual({
      status: "error",
      error: noMailbox,
    });
    expect(throughApp.appCalls).toEqual(["check Acme/Widgets"]);
    // The words of `connection_required` reach the agent as core said them.
    expect(await setup({ connected: false }).watch.subscribe(REPO, ["push"])).toEqual({
      status: "error",
      error: "github_not_connected: connection_required {} Connect it.",
    });
  });
});

describe("a wait", () => {
  const ensure = (
    watch: ReturnType<typeof setup>["watch"],
    { eventName = RUN, filter = byRepo("Acme/Widgets"), dryRun = false } = {},
  ) => watch.ensure({ eventName, filter, dryRun });

  it("subscribes once, and a check changes nothing", async () => {
    const { watch, github } = setup();
    expect(await ensure(watch, { dryRun: true })).toEqual({ ok: true, subscription: "inactive" });
    expect(github.hooks).toEqual([]);
    expect(await ensure(watch)).toEqual({ ok: true, subscription: "created" });
    expect(await ensure(watch)).toEqual({ ok: true, subscription: "existing" });
    expect(await ensure(watch, { dryRun: true })).toEqual({ ok: true, subscription: "active" });
    expect(github.hooks).toHaveLength(1);
  });

  it("takes a webhook at the mailbox's earlier URLs as it is, for the events it has", async () => {
    for (const url of [MAILBOX, `${MAILBOX}/apps/connector/github`]) {
      const { watch, github } = setup({ hooks: [{ events: ["workflow_run"], config: { url } }] });
      expect(await ensure(watch)).toEqual({ ok: true, subscription: "existing" });
      expect(github.hooks[0].config.url).toBe(url);
      const eventName = "provider:event:github.push";
      expect(await ensure(watch, { eventName })).toEqual({ ok: true, subscription: "created" });
      expect(github.hooks).toMatchObject([
        { events: ["workflow_run", "push"], config: { url: HOOK_URL } },
      ]);
    }
  });

  it("follows through the GitHub App, and a check asks it without following", async () => {
    const { watch, github, appCalls } = setup({
      app: { status: "ok", data: { repo: "Acme/Widgets" } },
    });
    expect(await ensure(watch, { dryRun: true })).toEqual({ ok: true, subscription: "inactive" });
    expect(await ensure(watch)).toEqual({ ok: true, subscription: "created" });
    expect(appCalls).toEqual(["check Acme/Widgets", `follow Acme/Widgets ${APP_URL}`]);
    expect(github.calls).toEqual([]);
  });

  it("refuses a name GitHub spells otherwise, which its filter would never match", async () => {
    const error = expect.stringContaining('Filter repository.full_name on "Acme/Widgets"');
    const filter = byRepo("acme/widgets");
    const { watch, github } = setup();
    expect(await ensure(watch, { filter })).toEqual({ ok: false, error });
    expect(github.hooks).toEqual([]);
    const throughApp = setup({ app: { status: "ok", data: { repo: "Acme/Widgets" } } });
    expect(await ensure(throughApp.watch, { filter })).toEqual({ ok: false, error });
    const org = [{ field: "organization.login", equals: "acme" }];
    expect(await ensure(watch, { filter: org })).toEqual({
      ok: false,
      error: expect.stringContaining('Filter organization.login on "Acme"'),
    });
  });

  it("needs a repository or an organization in its filter", async () => {
    const { watch, github } = setup();
    for (const filter of [[], [{ field: "action", equals: "completed" }], byRepo("widgets")])
      expect(await ensure(watch, { filter })).toEqual({
        ok: false,
        error: `${RUN} needs a filter on repository.full_name (owner/name) or organization.login`,
      });
    expect(github.calls).toEqual([]);
  });

  it("says who has to act when GitHub refuses, or is not connected", async () => {
    const { watch, github } = setup();
    github.refuse = ({ path }) =>
      path.includes("/hooks") ? { status: 404, data: { message: "Not Found" } } : undefined;
    expect(await ensure(watch)).toEqual({
      ok: false,
      error:
        "GitHub refused the webhook on Acme/Widgets: admin access is required, or it does not exist (HTTP 404)",
    });
    expect(await ensure(setup({ connected: false }).watch)).toEqual({
      ok: false,
      error: "github_not_connected: connection_required {} Connect it.",
    });
  });
});

describe("unsubscribe", () => {
  it("deletes Rome's webhooks, wherever they post", async () => {
    const { watch, github } = setup({
      hooks: [
        { events: ["push"], config: { url: MAILBOX } },
        { events: ["push"], config: { url: "https://ci.example/hook" } },
        { events: ["push"], config: { url: "https://rome.test/api/app-api/connector/webhook" } },
      ],
    });
    expect(await watch.unsubscribe(REPO)).toEqual({
      status: "ok",
      data: { target: "Acme/Widgets", deleted: 2, note: expect.stringContaining("Removed 2") },
    });
    expect(github.hooks.map(({ id }) => id)).toEqual([2]);
    expect(await watch.unsubscribe(REPO)).toMatchObject({ status: "ok", data: { deleted: 0 } });
  });

  it("ends a follow through the GitHub App, and touches no webhook", async () => {
    const { watch, github, appCalls } = setup({ app: { status: "ok", data: { removed: true } } });
    expect(await watch.unsubscribe(REPO)).toEqual({
      status: "ok",
      data: { target: "Acme/Widgets", via: "github_app", removed: true },
    });
    expect(appCalls).toEqual(["stop Acme/Widgets"]);
    expect(github.calls).toEqual([]);
  });
});

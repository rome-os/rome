// GitHub's events through `Connections`, for both ways to connect GitHub. The registry, the
// store, Events and the relay's router run for real. GitHub and the gateway of Rome's GitHub
// App are stand-ins that post what happens to the URLs they were given.

import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { Effect } from "effect";
import type { ActionEngine } from "../apps/actions/engine.js";
import { RomeConnections } from "../connections/connection-layer/connections.js";
import { eventAccountFor } from "../connections/connection-layer/event-account.js";
import { eventMeant } from "../connections/connection-layer/event-meant.js";
import { fakeGithub, GATEWAY, type Post } from "../connections/github/fake-github.js";
import { keepEarlierEvents } from "../connections/github/earlier-events.js";
import { githubFormerUrls, githubReceiver } from "../connections/github/former-urls.js";
import { githubSubscriptions } from "../connections/github/subscriptions.js";
import { heldConnections } from "../connections/held-connections.js";
import { makeOAuthProviderDescriptor } from "../connections/oauth/descriptor.js";
import { PostedEvents } from "../connections/posted-events.js";
import { ConnectionRegistry } from "../connections/registry.js";
import { DrizzleConnectionsRepository } from "../connections/repository-db.js";
import { cloudSecretOf } from "../db/repositories/cloud-secret.js";
import { EventSubscriptionsRepository } from "../db/repositories/event-subscriptions.js";
import { adoptGithubAppWatches } from "../db/repositories/github-app-watches.js";
import { GithubWebhooks } from "../db/repositories/github-webhooks.js";
import { RoutineRunsRepository } from "../db/repositories/routine-runs.js";
import { RoutinesRepository } from "../db/repositories/routines.js";
import { watchState } from "../db/schema.js";
import { EventSources } from "../events/event-sources.js";
import { Events } from "../events/events.js";
import { hydrateInstanceToken } from "../instance/instance-identity.js";
import { systemClock } from "../lib/clock.js";
import { type Receiver, routeByUrl } from "../relay/router.js";
import { createRoutine } from "../routines/create.js";
import { runDefer } from "../routines/defer.js";
import { RoutineEngine } from "../routines/engine.js";
import { EventBusTriggerProvider } from "../routines/event-bus-trigger-provider.js";
import { nameStoredSources, type ServiceEvents } from "../routines/event-source.js";
import type { EventBusTrigger, Trigger } from "../routines/types.js";
import { normalizeRoutineDraftForCard } from "../routines/propose-routine-tool.js";
import { createTestDb } from "./db.js";

const HOUR = 60 * 60_000;
const MAILBOX = "https://relay.test/h/box.sig";
const OLD_SECRET = "0ld";
const DIRECT = "https://rome.test/api/app-api/connector/webhook";
const WEB = { repo: "Acme/Web" };
const HOOKS = "/repos/acme/web";
const RUN = "provider:event:github.workflow_run";
const onRepo = (equals: string) => [{ field: "repository.full_name", equals }];

const settle = async () => {
  for (let i = 0; i < 60; i++) await new Promise((resolve) => setImmediate(resolve));
};
const pass = async (ms: number) => {
  await settle();
  await rs.advanceTimersByTimeAsync(ms);
  await settle();
};

const open: (() => unknown)[] = [];
beforeEach(async () => {
  rs.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  rs.stubEnv("PANTHEON_INSTANCE_ORIGIN", "https://rome.test");
  await hydrateInstanceToken({
    get: async <T>() => "romeinst_test" as T,
    set: async () => {},
    delete: async () => {},
  });
});
afterEach(async () => {
  rs.useRealTimers();
  for (const close of open.splice(0).reverse()) await close();
  rs.unstubAllGlobals();
  rs.unstubAllEnvs();
});

type Kind = "github" | "github_app";

async function rome({ kind = "github" as Kind, older = false, watched = [] as string[] } = {}) {
  const { db, close } = createTestDb();
  open.push(close);
  const github = fakeGithub();
  rs.stubGlobal("fetch", github.fetch);
  const mailbox = { url: MAILBOX as string | null };
  if (older || watched.length > 0)
    db.insert(watchState)
      .values({ kind: "github", key: "webhook", value: { secret: OLD_SECRET } })
      .run();
  for (const repo of watched)
    db.insert(watchState)
      .values({
        kind: "github_app",
        key: repo.toLowerCase(),
        value: { repo, depositUrl: MAILBOX, depositSecret: OLD_SECRET },
      })
      .run();

  let heldNow: ReturnType<typeof heldConnections> | undefined;
  const store: EventSubscriptionsRepository = new EventSubscriptionsRepository(
    db,
    (id, state, before): unknown => {
      const connection = heldNow?.all().find(({ connectionId }) => connectionId === id);
      return connection ? keepEarlierEvents(store, connection.account, state, before) : state;
    },
  );
  const events = new Events(db);
  const heard: { topic: string; id: string; data: Record<string, unknown> }[] = [];
  for (const name of ["push", "issues", "workflow_run", "star"])
    events.listen(`provider:event:github.${name}`, ({ topic, id, data }) => {
      heard.push({ topic: topic.split(".").at(-1)!, id, data });
    });
  const publish = (event: {
    name: string;
    source: string;
    id: string;
    payload: Record<string, unknown>;
  }) => void events.publish(event.name, { ...event, publisher: event.source, data: event.payload });

  const routinesRepo = new RoutinesRepository(db);
  /** The names of the routines that ran. */
  const ran: string[] = [];
  const actionEngine = {
    run: async (_action: string, args: { name: string }) => {
      ran.push(args.name);
      return { status: "success", result: null };
    },
  } as unknown as ActionEngine;

  const boot = async () => {
    const registry = new ConnectionRegistry({
      repository: new DrizzleConnectionsRepository(db),
      backoff: { baseMs: 1, maxMs: 1 },
    });
    const held = heldConnections(registry);
    heldNow = held;
    const posted = new PostedEvents({
      mailboxUrl: async () => mailbox.url,
      claimMailbox: () => () => {},
      connectionsTo: (service) =>
        held.all().flatMap((each) => (each.service === service ? each.connectionId : [])),
      hasSyncState: (id) => store.syncStateOf(id) !== null,
      wantedBeside: (kind, id) =>
        held
          .all()
          .filter((each) => each.kind === kind && each.connectionId !== id)
          .flatMap((each) => connections.wantedOf(each)),
      cloudSecret: () => cloudSecretOf(db),
    });
    const notHere = () => Promise.reject(new Error("this test connects by giving a grant"));
    for (const each of ["github", "github_app"] as const)
      registry.register({
        ...makeOAuthProviderDescriptor(
          each,
          { beginRedirect: notHere, redeem: notHere },
          posted,
          each === "github_app" ? GATEWAY : undefined,
        ),
        // It would write the token to gh's files.
        custody: undefined,
      });
    const connections = new RomeConnections({
      held,
      claimApproval: async () => false,
      offersCard: () => false,
      events: {
        store,
        clients: registry,
        transaction: (write) => db.transaction(write),
        publish,
        listen: (topic, listener) => events.listen(topic, listener),
      },
    });
    const former = githubFormerUrls({
      store: new GithubWebhooks(db),
      connections,
      claimMailbox: () => () => {},
      publish,
    });
    const deliver = routeByUrl({
      byHeaders: async (_drain, { headers, body }) => {
        const answer = await former.receive({ path: [], headers, body: body ?? null });
        return { status: answer === "taken" ? 200 : answer === "rejected" ? 400 : 503 };
      },
      kinds: new Map<string, Receiver>([
        ["github", githubReceiver(former, posted.receiver("github"))],
        ["github_app", former],
      ]),
      app: () => former,
    });
    await registry.load();
    const start = () => {
      former.start();
      const app = held.all().find((each) => each.kind === "github_app");
      if (app) adoptGithubAppWatches(db, app.account);
      connections.start();
    };
    const github = githubSubscriptions({
      connections,
      subscriptions: () => store.subscriptionsTo("github"),
      mailboxUrl: async () => mailbox.url,
    });
    const serviceEvents: ServiceEvents = {
      listen: (source, on) => connections.listen(source, on),
      meant: (asked) => eventMeant(held, asked),
    };
    const engine = new RoutineEngine(
      routinesRepo,
      new RoutineRunsRepository(db),
      actionEngine,
      0,
      systemClock,
    );
    const triggers = new EventBusTriggerProvider(events, routinesRepo, serviceEvents);
    engine.registerProvider("event-bus", triggers);
    const startRoutines = async () => {
      const { byName } = await nameStoredSources(routinesRepo, serviceEvents.meant);
      await github.endFormerWaits(byName, () => {
        for (const { connectionId } of held.all())
          store.putSyncState(connectionId, store.syncStateOf(connectionId));
      });
      await engine.start();
    };
    const stop = async () => {
      triggers.stop();
      await connections.stop();
    };
    return {
      registry,
      connections,
      github,
      deliver,
      serviceEvents,
      engine,
      startRoutines,
      start,
      stop,
    };
  };

  let now = await boot();
  const routineOn = (name: string, trigger: Omit<Partial<EventBusTrigger>, "type">) => ({
    name,
    trigger: { ...trigger, type: "event-bus" as const },
    actionName: "noop",
    args: { name },
  });
  const routineDeps = () => ({
    routinesRepo,
    routineEngine: now.engine,
    actionRegistry: { has: () => true, isExplicit: () => false, validateArgs: () => null },
    resolveOneOffDate: async (trigger: Trigger) => trigger,
    eventAccountFor: (name: string, account?: string) =>
      eventAccountFor(now.connections, name, account),
    serviceEvents: now.serviceEvents,
  });
  const connect = (login = "octocat") =>
    now.registry.giveGrant(
      kind,
      undefined,
      "user",
      { material: { accessToken: "gho_1" }, expiresAt: "never" },
      { subject: `id-${login}`, login },
      { newConnection: true },
    );
  const connection = await connect();
  now.start();
  open.push(() => now.stop());
  await settle();

  const ask = async <A>(answer: Promise<A>) => {
    await settle();
    return answer;
  };
  /** The status the relay gets for each post: 200 taken, 400 rejected, 503 not yet. */
  const deliver = async (posts: Post[]) => {
    const statuses: number[] = [];
    for (const { url, headers, body } of posts) {
      const drain = { connectUrl: "", drainKey: "", targetAppId: "", targetPath: [] };
      const event = { seq: 1, method: "POST", path: new URL(url).pathname, headers, body };
      const { status } = await now.deliver(drain, event, new AbortController().signal);
      statuses.push(status);
    }
    await settle();
    return statuses;
  };
  return {
    github,
    connection,
    mailbox,
    connect,
    store,
    heard,
    url: `${MAILBOX}/github/${connection.id}`,
    cloudUrl: `${MAILBOX}/github`,
    secret: () => cloudSecretOf(db),
    old: () => db.select().from(watchState).all(),
    deliver,
    happens: (repo: string, event: string, id: string) => deliver(github.happens(repo, event, id)),
    ids: () => heard.map(({ id }) => id),
    state: () => now.connections.list()[0]?.state,
    subscribe: (target: { repo: string } | { org: string }, ...events: string[]) =>
      ask(now.github.subscribe(target, events)),
    subscribeAs: (account: string, ...events: string[]) =>
      ask(now.github.subscribe(WEB, events, account)),
    unsubscribe: (target: { repo: string } | { org: string }, account?: string) =>
      ask(now.github.unsubscribe(target, account)),
    ran,
    routines: routinesRepo,
    /** Has a routine run on an event, as an agent or an app asks for one. */
    routine: (name: string, trigger: Omit<Partial<EventBusTrigger>, "type">) =>
      ask(createRoutine(routineOn(name, trigger), routineDeps())),
    /** Has the agent woken by one event. */
    defer: (event: {
      service?: string;
      event?: string;
      args?: Record<string, unknown>;
      eventName?: string;
      filter?: { field: string; equals: string }[];
      account?: string;
    }) => {
      const accountFor = (name: string, account?: string) =>
        eventAccountFor(now.connections, name, account);
      const sources = new EventSources({
        listSources: () => [],
        meant: now.serviceEvents.meant,
        eventAccountFor: accountFor,
      });
      return ask(
        runDefer(
          { kind: "event", event, name: "wake", note: "", waitingFor: "CI" },
          {
            context: {
              agentName: "main",
              sessionId: "s",
              scheduledAt: new Date(),
              channelContext: { channel: "webchat", threadId: "t", channelUserId: "u" },
            },
            prepareEventWait: (name, filter, account) =>
              sources.prepareWait(name, filter, async () => ({ status: "ok" }), account),
            createRoutine: async (input) => {
              const { trigger } = input as { trigger: Partial<EventBusTrigger> };
              const made = await createRoutine(routineOn("wake", trigger), routineDeps());
              if (made.status !== "ok") throw new Error(made.error);
              return made.data as { routineId: string };
            },
          },
        ).catch((error: Error) => ({ ok: false as const, error: error.message })),
      );
    },
    endRoutine: async (id: string) => {
      await now.engine.deactivate(id);
      await routinesRepo.deleteIfNoActiveRuns(id);
      await settle();
    },
    /** Someone else in Rome. */
    other: (id: string, event: string, repo: string) =>
      ask(
        Effect.runPromise(
          Effect.result(
            now.connections.subscribe(id, { service: "github", event, args: { repo } }),
          ),
        ),
      ),
    endOther: async (id: string) => {
      await Effect.runPromise(now.connections.unsubscribe(id));
      await settle();
    },
    disconnect: async (id = connection.id) => {
      await ask(now.registry.disconnect(id));
      await settle();
    },
    connections: () => now.connections,
    reboot: async (meanwhile = () => {}) => {
      await now.stop();
      meanwhile();
      now = await boot();
      await now.startRoutines();
      now.start();
      await settle();
    },
  };
}

const TWO_WAYS: Kind[] = ["github", "github_app"];

describe.each(TWO_WAYS)("a repository, connected as %s", (kind) => {
  it("tells of what was subscribed to, once, with GitHub's body and the account", async () => {
    const { subscribe, github, happens, heard, url, cloudUrl } = await rome({ kind });
    expect(await subscribe(WEB, "Push")).toEqual({
      status: "ok",
      data: {
        target: "Acme/Web",
        events: ["push"],
        topics: ["provider:event:github.push"],
        note: expect.stringContaining("`topics`"),
      },
    });
    const posts = github.happens("Acme/Web", "push", "g1", { ref: "main" });
    expect(posts.map((post) => post.url)).toEqual([kind === "github_app" ? cloudUrl : url]);
    expect(await happens("Acme/Web", "push", "g1")).toEqual([200]);
    expect(await happens("Acme/Web", "push", "g1")).toEqual([200]);
    expect(heard).toEqual([
      {
        topic: "push",
        id: "github:octocat:g1",
        data: { repository: { full_name: "Acme/Web" }, account: "octocat" },
      },
    ]);
    expect(await happens("Acme/Web", "issues", "g2")).not.toContain(400);
    expect(heard).toHaveLength(1);
  });

  it("rejects what GitHub did not sign, and takes its test of a webhook", async () => {
    const { subscribe, github, deliver, heard } = await rome({ kind });
    await subscribe(WEB, "push");
    const [post] = github.happens("Acme/Web", "push", "g1");
    expect(await deliver([{ ...post, body: new TextEncoder().encode("{}") }])).toEqual([400]);
    for (const header of ["X-GitHub-Event", "X-GitHub-Delivery", "X-Hub-Signature-256"])
      expect(await deliver([{ ...post, headers: { ...post.headers, [header]: "" } }])).toEqual([
        400,
      ]);
    expect(
      await deliver([{ ...post, headers: { ...post.headers, "X-GitHub-Event": "ping" } }]),
    ).toEqual([200]);
    expect(heard).toEqual([]);
  });

  it("goes on for the others when one of them ends", async () => {
    const { subscribe, unsubscribe, other, endOther, github, happens, ids } = await rome({ kind });
    await subscribe(WEB, "push", "issues");
    await other("mine", "push", "acme/web");
    expect(await unsubscribe({ repo: "acme/web" })).toMatchObject({
      status: "ok",
      data: { deleted: 2 },
    });
    await settle();
    await happens("Acme/Web", "issues", "g1");
    await happens("Acme/Web", "push", "g2");
    expect(ids()).toEqual(["github:octocat:g2"]);
    await endOther("mine");
    expect(github.happens("Acme/Web", "push", "g3")).toEqual([]);
    expect(await unsubscribe(WEB)).toMatchObject({ status: "ok", data: { deleted: 0 } });
  });

  it("gives a listener the events of its repository, however either spells it", async () => {
    const { connections, happens, github } = await rome({ kind });
    const got: string[] = [];
    const told: unknown[] = [];
    const listen = (event: string, repo: string) =>
      connections().listen(
        { service: "github", event, args: { repo } },
        { event: ({ id }) => void got.push(id), status: (status) => void told.push(status) },
      );
    const ends = [listen("push", "acme/WEB"), listen("push", "Acme/Api")];
    await settle();
    expect(told).toEqual([{ state: "working" }, { state: "working" }]);
    ends[1]();
    await settle();
    await happens("Acme/Web", "push", "g1");
    expect(got).toEqual(["github:octocat:g1"]);
    ends[0]();
    await settle();
    expect(github.happens("Acme/Web", "push", "g2")).toEqual([]);
  });

  it("refuses to listen to *, which no event is named, and asks GitHub nothing", async () => {
    const { connections, github } = await rome({ kind });
    const told: unknown[] = [];
    connections().listen(
      { service: "github", event: "*", args: WEB },
      { status: (status) => void told.push(status) },
    );
    await settle();
    expect(told).toEqual([
      { state: "broken", reason: expect.stringContaining('has no event "*"') as string },
    ]);
    expect(github.happens("Acme/Web", "push", "g1")).toEqual([]);
  });

  it("tells a listener by itself once GitHub no longer refuses its source", async () => {
    const { connections, happens, github } = await rome({ kind });
    const installed = github.app.installed.splice(0);
    github.instead = (call) =>
      call.includes("/hooks")
        ? Response.json({ message: "Not Found" }, { status: 404 })
        : undefined;
    const states: string[] = [];
    const got: string[] = [];
    connections().listen(
      { service: "github", event: "push", args: WEB },
      { event: ({ id }) => void got.push(id), status: ({ state }) => void states.push(state) },
    );
    await settle();
    expect(states).toEqual(["broken"]);
    github.app.installed.push(...installed);
    github.instead = () => undefined;
    await pass(5 * 60_000);
    expect(states).toEqual(["broken", "working"]);
    await happens("Acme/Web", "push", "g1");
    expect(got).toEqual(["github:octocat:g1"]);
  });

  it("tells of every event with *", async () => {
    const { subscribe, happens, ids } = await rome({ kind });
    expect(await subscribe(WEB, "*")).toMatchObject({ status: "ok", data: { topics: null } });
    await happens("Acme/Web", "star", "g1");
    expect(ids()).toEqual(["github:octocat:g1"]);
  });

  it("asks GitHub nothing at a restart, and compares after six hours", async () => {
    const { subscribe, reboot, happens, github, ids } = await rome({ kind });
    await subscribe(WEB, "push");
    const asked = github.calls.length;
    await reboot();
    expect(await happens("Acme/Web", "push", "g1")).toEqual([200]);
    expect(github.calls).toHaveLength(asked);
    github.app.follows.clear();
    github.hooksOf(HOOKS).splice(0);
    await pass(6 * HOUR);
    await happens("Acme/Web", "push", "g2");
    expect(ids()).toEqual(["github:octocat:g1", "github:octocat:g2"]);
  });

  it("asks GitHub again when someone subscribes after GitHub refused", async () => {
    const { subscribe, happens, github, ids } = await rome({ kind });
    await subscribe(WEB, "push", "issues");
    const installed = github.app.installed.splice(0);
    github.instead = (call) =>
      call.includes("/hooks")
        ? Response.json({ message: "Not Found" }, { status: 404 })
        : undefined;
    await pass(6 * HOUR);
    expect(await subscribe(WEB, "push")).toMatchObject({ status: "error" });
    expect(await subscribe(WEB, "star")).toMatchObject({ status: "error" });

    github.app.installed.push(...installed);
    github.instead = () => undefined;
    github.app.follows.clear();
    github.hooksOf(HOOKS).splice(0);
    expect(await subscribe(WEB, "push")).toMatchObject({ status: "ok" });
    await happens("Acme/Web", "push", "g1");
    expect(ids()).toEqual(["github:octocat:g1"]);
  });

  it("goes on when GitHub does not answer a comparison, and asks again in a minute", async () => {
    const { subscribe, happens, github, ids } = await rome({ kind });
    await subscribe(WEB, "push");
    github.instead = () => Response.json({ message: "down" }, { status: 503 });
    await pass(6 * HOUR);
    await happens("Acme/Web", "push", "g1");
    expect(ids()).toEqual(["github:octocat:g1"]);
    const asked = github.calls.length;
    await pass(60_000);
    expect(github.calls.length).toBeGreaterThan(asked);
  });

  it("tells of what happens while the sign-in is broken, also over a restart", async () => {
    const { subscribe, github, happens, reboot, state, ids } = await rome({ kind });
    await subscribe(WEB, "push");
    github.instead = () => Response.json({ message: "Bad credentials" }, { status: 401 });
    if (kind === "github_app")
      github.instead = (call) =>
        call.endsWith("/v1/watch")
          ? Response.json({ error: "bad_user_token" }, { status: 401 })
          : Response.json({ message: "Bad credentials" }, { status: 401 });
    await pass(6 * HOUR);
    expect(state()).toBe("needs_reconnect");
    const asked = github.calls.length;
    expect(await happens("Acme/Web", "push", "g1")).toEqual([200]);
    await reboot();
    expect(await happens("Acme/Web", "push", "g2")).toEqual([200]);
    expect(ids()).toEqual(["github:octocat:g1", "github:octocat:g2"]);
    expect(github.calls).toHaveLength(asked);
  });

  it("tells of nothing that was unsubscribed from while the sign-in is broken", async () => {
    const { subscribe, unsubscribe, other, github, happens, state, ids } = await rome({ kind });
    await subscribe(WEB, "issues");
    await other("mine", "push", "Acme/Web");
    github.instead = (call) =>
      Response.json(
        call.endsWith("/v1/watch") ? { error: "bad_user_token" } : { message: "Bad credentials" },
        { status: 401 },
      );
    await pass(6 * HOUR);
    expect(state()).toBe("needs_reconnect");
    expect(await unsubscribe(WEB)).toMatchObject({ status: "ok" });
    await settle();
    expect(await happens("Acme/Web", "issues", "g1")).toEqual([200]);
    expect(await happens("Acme/Web", "push", "g2")).toEqual([200]);
    expect(ids()).toEqual(["github:octocat:g2"]);
  });

  it("ends what GitHub may have taken although its answer was lost", async () => {
    const { subscribe, github, store } = await rome({ kind });
    let lost = true;
    github.after = (call) => {
      if (lost && call.startsWith("POST")) throw new TypeError("fetch failed");
      return undefined;
    };
    expect(await subscribe(WEB, "push")).toMatchObject({
      status: "error",
      error: expect.stringContaining("cannot be followed now"),
    });
    expect(store.subscriptionsTo("github")).toEqual([]);
    lost = false;
    await pass(60_000);
    expect(github.happens("Acme/Web", "push", "g1")).toEqual([]);
  });

  it("ends everything at GitHub in a disconnect, and follows the account again", async () => {
    const { subscribe, disconnect, connect, github } = await rome({ kind });
    await subscribe(WEB, "push");
    await disconnect();
    expect(github.happens("Acme/Web", "push", "g1")).toEqual([]);
    const again = await connect();
    await settle();
    expect(github.happens("Acme/Web", "push", "g2").map(({ url }) => url)).toEqual([
      kind === "github_app" ? `${MAILBOX}/github` : `${MAILBOX}/github/${again.id}`,
    ]);
  });

  it("moves to a new mailbox", async () => {
    const { subscribe, mailbox, github } = await rome({ kind });
    await subscribe(WEB, "push");
    mailbox.url = "https://relay.test/h/new.sig";
    await pass(6 * HOUR);
    const posts = github.happens("Acme/Web", "push", "g1");
    expect(posts.map(({ url }) => url.startsWith("https://relay.test/h/new.sig/"))).toEqual([true]);
  });
});

describe("webhooks", () => {
  it("go with their subscription although Rome's mailbox changed since", async () => {
    const { subscribe, unsubscribe, mailbox, github } = await rome();
    await subscribe(WEB, "push");
    mailbox.url = "https://relay.test/h/new.sig";
    await unsubscribe(WEB);
    await settle();
    expect(github.hooksOf(HOOKS)).toEqual([]);
  });

  it("are one for each repository and organization, and leave others' alone", async () => {
    const { subscribe, unsubscribe, github, happens, ids } = await rome();
    github.addHook(HOOKS, "https://ci.example/hook", ["push"]);
    await Promise.all([subscribe(WEB, "push"), subscribe({ repo: "acme/WEB" }, "issues")]);
    await subscribe({ org: "Acme" }, "star");
    expect(github.hooksOf(HOOKS).map(({ events }) => events)).toEqual([
      ["push"],
      ["issues", "push"],
    ]);
    expect(github.hooksOf("/orgs/acme")).toHaveLength(1);
    expect(await happens("Acme/Api", "star", "g1")).toEqual([200]);
    expect(ids()).toEqual(["github:octocat:g1"]);
    await unsubscribe(WEB);
    await unsubscribe({ org: "acme" });
    await settle();
    expect(github.hooksOf(HOOKS).map(({ config }) => config.url)).toEqual([
      "https://ci.example/hook",
    ]);
    expect(github.hooksOf("/orgs/acme")).toEqual([]);
  });

  it("tell of nothing more once unsubscribed from, although GitHub keeps them", async () => {
    const { subscribe, unsubscribe, github, deliver, happens, ids } = await rome();
    await subscribe(WEB, "push");
    await subscribe({ repo: "Acme/Api" }, "push");
    const late = github.happens("Acme/Web", "push", "g1");
    github.instead = (call) =>
      call.startsWith("DELETE") ? Response.json({ message: "no" }, { status: 403 }) : undefined;
    await unsubscribe(WEB);
    await settle();
    expect(await deliver(late)).toEqual([200]);
    expect(await happens("Acme/Web", "push", "g2")).toEqual([200]);
    expect(await happens("Acme/Api", "push", "g3")).toEqual([200]);
    expect(ids()).toEqual(["github:octocat:g3"]);
  });

  it.each(TWO_WAYS)("tell once of what is wanted, also one that ended (%s)", async (kind) => {
    const { subscribe, unsubscribe, github, deliver, ids } = await rome({ kind });
    await subscribe({ org: "Acme" }, "push", "issues");
    await subscribe(WEB, "push");
    const organization = { organization: { login: "Acme" } };
    const push = github.happens("Acme/Web", "push", "g1", organization);
    const issues = github.happens("Acme/Web", "issues", "g2", organization);
    expect(push).toHaveLength(2);
    await unsubscribe({ org: "Acme" });
    await settle();
    expect(new Set(await deliver([...push, ...issues]))).toEqual(new Set([200]));
    expect(ids()).toEqual(["github:octocat:g1"]);
  });

  it("tell of what they sent before another one took their place", async () => {
    const { subscribe, github, deliver, ids } = await rome();
    await subscribe(WEB, "push");
    const late = github.happens("Acme/Web", "push", "g1");
    github.hooksOf(HOOKS).splice(0);
    await pass(6 * HOUR);
    expect(github.hooksOf(HOOKS)).toHaveLength(1);
    expect(await deliver(late)).toEqual([200]);
    expect(ids()).toEqual(["github:octocat:g1"]);
  });

  it("are found past the first page", async () => {
    const { subscribe, github, url } = await rome({ older: true });
    for (let i = 0; i < 100; i++) github.addHook(HOOKS, `https://ci.example/${i}`, ["push"]);
    github.addHook(HOOKS, MAILBOX, ["push"]);
    await subscribe(WEB, "issues");
    expect(github.hooksOf(HOOKS)).toHaveLength(101);
    expect(github.hooksOf(HOOKS)[100].config.url).toBe(url);
  });

  it("stay as they are for the others when GitHub refuses one event", async () => {
    const { subscribe, github, store, other } = await rome();
    await subscribe(WEB, "push");
    // It is in no list of Rome's, so it never reaches GitHub.
    expect(await other("x", "nonsense", "Acme/Web")).toMatchObject({
      failure: { reason: "unknown_event" },
    });
    github.instead = (call) =>
      call.startsWith("PATCH")
        ? Response.json(
            { message: "Validation Failed", errors: [{ message: "Hook already exists" }] },
            { status: 422 },
          )
        : undefined;
    expect(await subscribe(WEB, "issues", "star")).toMatchObject({
      status: "error",
      // Code Review tells "it is there already" by GitHub's words in `errors`.
      error: expect.stringMatching(/Validation Failed: .*Hook already exists/),
    });
    expect(store.subscriptionsTo("github").map(({ event }) => event)).toEqual(["push"]);
    expect(github.hooksOf(HOOKS).map(({ events }) => events)).toEqual([["push"]]);
    github.instead = (call) =>
      call.startsWith("PATCH")
        ? Response.json({ message: "Forbidden" }, { status: 403 })
        : undefined;
    expect(await subscribe(WEB, "star")).toMatchObject({ status: "error" });
    expect(await subscribe(WEB, "push")).toMatchObject({ status: "ok" });
  });

  it("that one repository refuses hold back no other", async () => {
    const { subscribe, github, happens, ids } = await rome();
    github.instead = (call) =>
      call.includes("/Api/") ? Response.json({ message: "Not Found" }, { status: 404 }) : undefined;
    await subscribe(WEB, "push");
    expect(await subscribe({ repo: "Acme/Api" }, "push")).toEqual({
      status: "error",
      error: expect.stringContaining("a webhook on Acme/Api needs admin access"),
    });
    await happens("Acme/Web", "push", "g1");
    expect(ids()).toEqual(["github:octocat:g1"]);
  });

  it("are not written again while they are as they should be", async () => {
    const { subscribe, github } = await rome();
    await subscribe(WEB, "push");
    const asked = github.calls.length;
    await pass(6 * HOUR);
    expect(github.calls.slice(asked)).toEqual(["GET /repos/Acme/Web/hooks"]);
  });
});

describe("an older Rome's webhook", () => {
  const OLD_URLS = [MAILBOX, `${MAILBOX}/github`, `${MAILBOX}/apps/connector/github`];

  it("is taken at its URL, whoever asked for it", async () => {
    const { github, happens, ids } = await rome({ older: true });
    for (const url of OLD_URLS) github.addHook(HOOKS, url, ["push"], OLD_SECRET);
    expect(await happens("Acme/Web", "push", "g1")).toEqual([200, 200, 200]);
    expect(ids()).toEqual(["github:octocat:g1"]);
    github.addHook("/repos/acme/api", MAILBOX, ["push"], "guessed");
    expect(await happens("Acme/Api", "push", "g2")).toEqual([400]);
  });

  it("moves with the events it had once someone subscribes there, and tells nothing twice", async () => {
    for (const url of [...OLD_URLS, DIRECT]) {
      const { github, subscribe, happens, deliver, unsubscribe, ids, ...to } = await rome({
        older: true,
      });
      github.addHook(HOOKS, url, ["push"], OLD_SECRET);
      const [before] = github.happens("Acme/Web", "push", "g1");
      await subscribe(WEB, "issues");
      expect(github.hooksOf(HOOKS)).toMatchObject([
        { id: 1, events: ["issues", "push"], config: { url: to.url } },
      ]);
      await happens("Acme/Web", "push", "g1");
      if (url !== DIRECT) expect(await deliver([before])).toEqual([200]);
      expect(ids()).toEqual(["github:octocat:g1"]);

      await subscribe(WEB, "star");
      expect(github.hooksOf(HOOKS)[0].events).toEqual(["issues", "push", "star"]);
      await unsubscribe(WEB);
      await settle();
      expect(github.hooksOf(HOOKS)).toEqual([]);
    }
  });

  it("becomes one with its like, which delivers before another goes", async () => {
    const { github, subscribe } = await rome({ older: true });
    github.addHook(HOOKS, MAILBOX, ["push"]);
    github.addHook(HOOKS, `${MAILBOX}/github`, ["star"]);
    github.addHook(HOOKS, DIRECT, ["create"]);
    github.hooksOf(HOOKS)[2].active = false;
    await subscribe(WEB, "issues");
    expect(github.hooksOf(HOOKS).map(({ events }) => events)).toEqual([["issues", "push", "star"]]);
    const writes = github.calls.filter((call) => !call.startsWith("GET"));
    expect(writes.map((call) => call.split(" ")[0])).toEqual(["PATCH", "DELETE", "DELETE"]);
  });

  it("stays when the subscribe that touched it first fails", async () => {
    const down = () => Response.json({ message: "down" }, { status: 502 });
    const lose = () => {
      throw new TypeError("fetch failed");
    };
    for (const [when, how] of [
      ["GET", { instead: down }],
      ["PATCH", { instead: down }],
      ["PATCH", { instead: lose }],
    ] as const) {
      const { github, subscribe, happens, ids } = await rome({ older: true });
      github.addHook(HOOKS, MAILBOX, ["push"], OLD_SECRET);
      github.instead = (call) => (call.startsWith(when) ? how.instead() : undefined);
      expect(await subscribe(WEB, "issues")).toMatchObject({ status: "error" });
      github.instead = () => undefined;
      await pass(60_000);
      expect(github.hooksOf(HOOKS)).toMatchObject([{ events: ["push"], config: { url: MAILBOX } }]);
      await happens("Acme/Web", "push", "g1");
      expect(ids()).toEqual(["github:octocat:g1"]);
    }
  });

  it("keeps its events when the answer to its move, or to a deletion of its like, is lost", async () => {
    for (const lost of ["PATCH", "DELETE"]) {
      const { github, subscribe, url } = await rome({ older: true });
      github.addHook(HOOKS, MAILBOX, ["push"], OLD_SECRET);
      github.addHook(HOOKS, `${MAILBOX}/github`, ["star"], OLD_SECRET);
      let left = 1;
      github.after = (call) => {
        if (call.startsWith(lost) && left-- > 0) throw new TypeError("fetch failed");
        return undefined;
      };
      expect(await subscribe(WEB, "issues")).toMatchObject({ status: "ok" });
      await pass(60_000);
      expect(github.hooksOf(HOOKS)).toMatchObject([
        { events: ["issues", "push", "star"], config: { url } },
      ]);
    }
  });

  it("keeps its events when a later one of several is refused", async () => {
    const { github, subscribe, store } = await rome({ older: true });
    github.addHook(HOOKS, MAILBOX, ["push"], OLD_SECRET);
    let patches = 0;
    github.instead = (call) =>
      call.startsWith("PATCH") && ++patches === 2
        ? Response.json({ message: "Validation Failed" }, { status: 422 })
        : undefined;
    expect(await subscribe(WEB, "issues", "membership", "star")).toMatchObject({
      status: "error",
      error: expect.stringMatching(/^membership: .*until then: issues\. Not tried: star\.$/),
    });
    expect(store.subscriptionsTo("github").map(({ event }) => event)).toEqual([
      "issues",
      // The older Rome's, which is recorded from now on.
      "push",
    ]);
    expect(github.hooksOf(HOOKS).map(({ events }) => events)).toEqual([["issues", "push"]]);
  });

  it("outlives a wait there, with the events it had, until someone unsubscribes", async () => {
    const { github, defer, unsubscribe, happens, ids } = await rome({ older: true });
    github.addHook(HOOKS, MAILBOX, ["push"], OLD_SECRET);
    expect(await defer({ service: "github", event: "workflow_run", args: WEB })).toMatchObject({
      ok: true,
    });
    await happens("Acme/Web", "workflow_run", "g1");
    await settle();
    expect(github.hooksOf(HOOKS).map(({ events }) => events)).toEqual([["push"]]);
    await happens("Acme/Web", "push", "g2");
    expect(ids()).toEqual(["github:octocat:g1", "github:octocat:g2"]);
    await unsubscribe(WEB);
    await settle();
    expect(github.hooksOf(HOOKS)).toEqual([]);
  });

  it("delivers its earlier events no more after an unsubscribe, also while a wait goes on there", async () => {
    const { github, defer, unsubscribe, happens, ids } = await rome({ older: true });
    github.addHook(HOOKS, MAILBOX, ["push"], OLD_SECRET);
    await defer({ service: "github", event: "workflow_run", args: WEB });
    expect(github.hooksOf(HOOKS)[0].events).toEqual(["push", "workflow_run"]);
    await unsubscribe(WEB);
    await settle();
    expect(github.hooksOf(HOOKS).map(({ events }) => events)).toEqual([["workflow_run"]]);
    await happens("Acme/Web", "push", "g1");
    expect(ids()).toEqual([]);
  });

  it("stays the first account's when a second one subscribes and unsubscribes there", async () => {
    const { github, connect, subscribeAs, unsubscribe, happens, ids } = await rome({ older: true });
    await connect("mona");
    github.addHook(HOOKS, MAILBOX, ["push"], OLD_SECRET);
    await subscribeAs("mona", "issues");
    await unsubscribe(WEB, "mona");
    await settle();
    expect(github.hooksOf(HOOKS)).toMatchObject([{ events: ["push"], config: { url: MAILBOX } }]);
    await happens("Acme/Web", "push", "g1");
    expect(ids()).toEqual(["github:octocat:g1"]);
  });

  it("goes with github_unsubscribe although nobody recorded it", async () => {
    const { github, unsubscribe } = await rome({ older: true });
    github.addHook(HOOKS, MAILBOX, ["push"], OLD_SECRET);
    github.addHook(HOOKS, "https://ci.example/hook", ["push"]);
    expect(await unsubscribe(WEB)).toMatchObject({ status: "ok", data: { deleted: 1 } });
    expect(github.hooksOf(HOOKS)).toHaveLength(1);
  });
});

describe("Rome's GitHub App", () => {
  it("follows with the connection's token, and needs no webhook but an organization's", async () => {
    const { subscribe, github } = await rome({ kind: "github_app" });
    await subscribe(WEB, "push");
    expect(github.calls).toEqual(["POST /v1/watch"]);
    await subscribe({ org: "Acme" }, "push");
    expect(github.calls.filter((call) => call.startsWith("POST"))).toEqual([
      "POST /v1/watch",
      "POST /orgs/Acme/hooks",
    ]);
  });

  it("says where to install it", async () => {
    const { subscribe, store } = await rome({ kind: "github_app" });
    expect(await subscribe({ repo: "other/repo" }, "push")).toMatchObject({
      status: "error",
      error: expect.stringMatching(/github_app_not_installed: .*https:\/\/github.test\/install/),
    });
    expect(store.subscriptionsTo("github")).toEqual([]);
  });

  it("goes on with what an older Rome followed, every event of it", async () => {
    const { heard, github, deliver, happens, old, reboot, unsubscribe, store, cloudUrl } =
      await rome({
        kind: "github_app",
        watched: ["Acme/Web", "Acme/Api"],
      });
    expect(github.app.follows).toEqual(new Set(["acme/web", "acme/api"]));
    expect(github.app.deposit.url).toBe(cloudUrl);
    await happens("Acme/Web", "star", "g1");
    // On its way since before the upgrade.
    github.app.deposit = { url: `${MAILBOX}/github_app`, secret: OLD_SECRET };
    expect(await deliver(github.happens("Acme/Web", "star", "g1"))).toEqual([200]);
    expect(heard.map(({ id }) => id)).toEqual(["github:octocat:g1"]);

    expect(old().map(({ kind }) => kind)).toEqual(["github", "rome_cloud"]);
    await unsubscribe({ repo: "acme/web" });
    await reboot();
    expect(store.subscriptionsTo("github")).toMatchObject([{ args: { repo: "Acme/Api" } }]);
    expect(github.app.follows).toEqual(new Set(["acme/api"]));
  });
});

describe("Rome's GitHub App, by its one URL", () => {
  const APP = { kind: "github_app" as Kind };

  it("tells each account of the repositories it subscribed to, one of them renamed", async () => {
    const { github, connect, connections, happens, deliver, ids } = await rome(APP);
    await connect("mona");
    const subscribe = (account: string, repo: string) =>
      Effect.runPromise(
        connections().subscribe(repo, {
          service: "github",
          account,
          event: "push",
          args: { repo },
        }),
      );
    await subscribe("octocat", "Acme/Web");
    await subscribe("mona", "Acme/Api");
    await happens("Acme/Web", "push", "g1");
    await happens("Acme/Api", "push", "g2");
    expect(ids()).toEqual(["github:octocat:g1", "github:mona:g2"]);
    const renamed = { repository: { id: 2, full_name: "Acme/Service" } };
    expect(await deliver(github.happens("Acme/Api", "push", "g3", renamed))).toEqual([200]);
    const strange = { repository: { id: 9, full_name: "Acme/Other" } };
    await pass(2 * 60_000);
    expect(await deliver(github.happens("Acme/Api", "push", "g4", strange))).toEqual([400]);
    expect(ids().slice(2)).toEqual(["github:mona:g3"]);
  });

  it("tells of what is wanted under both names of a renamed repository, and no more", async () => {
    const { subscribe, github, deliver, ids } = await rome(APP);
    await subscribe({ repo: "Acme/Api" }, "push");
    github.app.renamed("Acme/Api", "Acme/Service");
    await subscribe({ repo: "Acme/Service" }, "issues");
    const renamed = { repository: { id: 2, full_name: "Acme/Service" } };
    for (const [event, id] of [
      ["issues", "g1"],
      ["push", "g2"],
      ["star", "g3"],
    ])
      expect(await deliver(github.happens("Acme/Service", event, id, renamed))).toEqual([200]);
    expect(ids()).toEqual(["github:octocat:g1", "github:octocat:g2"]);
  });

  it("tells a repository that took another's name from the one that had it", async () => {
    const { subscribe, github, deliver, ids } = await rome(APP);
    await subscribe(WEB, "push");
    await subscribe({ repo: "Acme/Api" }, "issues");
    const taken = { repository: { id: 2, full_name: "Acme/Web" } };
    expect(await deliver(github.happens("Acme/Api", "push", "g1", taken))).toEqual([200]);
    expect(await deliver(github.happens("Acme/Api", "issues", "g2", taken))).toEqual([200]);
    expect(ids()).toEqual(["github:octocat:g2"]);
    const isNew = { repository: { id: 3, full_name: "Acme/Web" } };
    expect(await deliver(github.happens("Acme/Web", "push", "g3", isNew))).toEqual([200]);
    expect(ids()).toEqual(["github:octocat:g2", "github:octocat:g3"]);
  });

  it("goes by a known id although the name is one whose id is not known", async () => {
    const { subscribe, github, reboot, deliver, ids, store, connection } = await rome(APP);
    await subscribe(WEB, "push");
    await subscribe({ repo: "Acme/Api" }, "issues");
    await reboot(() => {
      const state = store.syncStateOf(connection.id) as {
        data: { targets: Record<string, { repositoryId?: number }> };
      };
      delete state.data.targets["repo:acme/web"].repositoryId;
      store.putSyncState(connection.id, state);
    });
    const taken = { repository: { id: 2, full_name: "Acme/Web" } };
    expect(await deliver(github.happens("Acme/Api", "push", "g1", taken))).toEqual([200]);
    expect(ids()).toEqual([]);
    expect(await deliver(github.happens("Acme/Web", "push", "g2"))).toEqual([200]);
    expect(ids()).toEqual(["github:octocat:g2"]);
  });

  it("gives no account another's repository while it does not know the id of its own", async () => {
    const { github, connect, subscribeAs, restart, deliver, ids } = await before();
    await connect("mona");
    await subscribeAs("mona", "issues");
    github.instead = () => Response.json({}, { status: 503 });
    await restart(github.app.deposit);
    const strange = { repository: { id: 9, full_name: "Acme/Other" } };
    await pass(2 * 60_000);
    expect(await deliver(github.happens("Acme/Web", "push", "g1", strange))).toEqual([400]);
    expect(ids()).toEqual([]);
  });

  it("follows a repository until the last of its accounts ends", async () => {
    const { github, connection, connect, subscribeAs, unsubscribe, disconnect, ...to } =
      await rome(APP);
    await connect("mona");
    await subscribeAs("octocat", "push");
    await subscribeAs("mona", "push");
    await to.happens("Acme/Web", "push", "g1");
    expect(to.ids()).toEqual(["github:octocat:g1", "github:mona:g1"]);
    await unsubscribe(WEB, "mona");
    await settle();
    await to.happens("Acme/Web", "push", "g2");
    expect(to.ids().slice(2)).toEqual(["github:octocat:g2"]);

    await subscribeAs("mona", "push");
    await disconnect(connection.id);
    await to.happens("Acme/Web", "push", "g3");
    expect(to.ids().slice(3)).toEqual(["github:mona:g3"]);
    await unsubscribe(WEB);
    await settle();
    expect(github.app.follows).toEqual(new Set());
  });

  it("follows on for an account that subscribes while another ends", async () => {
    const { github, connect, subscribeAs, unsubscribe } = await rome(APP);
    await connect("mona");
    await subscribeAs("octocat", "push");
    const real = github.fetch;
    let release = () => {};
    rs.stubGlobal("fetch", async (input: URL | string, init: RequestInit = {}) => {
      if (init.method === "DELETE") await new Promise<void>((resolve) => (release = resolve));
      return real(input, init);
    });
    await unsubscribe(WEB, "octocat");
    await settle();
    const subscribed = subscribeAs("mona", "push");
    await settle();
    release();
    expect(await subscribed).toMatchObject({ status: "ok" });
    expect(github.app.follows).toEqual(new Set(["acme/web"]));
  });

  it("has an event sent again that comes before a new subscription is saved", async () => {
    const { subscribe, github, deliver, ids } = await rome(APP);
    await subscribe({ repo: "Acme/Api" }, "push");
    await pass(2 * 60_000);
    let early: Promise<number[]> | undefined;
    github.after = () => {
      early = deliver(github.happens("Acme/Web", "push", "g1"));
      return undefined;
    };
    await subscribe(WEB, "push");
    expect(await early).toEqual([503]);
    expect(await deliver(github.happens("Acme/Web", "push", "g1"))).toEqual([200]);
    expect(ids()).toEqual(["github:octocat:g1"]);
  });

  /** Rome as the version left it that gave the gateway a URL and a secret for each connection. */
  const before = async () => {
    const s = await rome(APP);
    await s.subscribe(WEB, "push");
    const old = { url: s.url, secret: OLD_SECRET };
    const state = s.store.syncStateOf(s.connection.id) as {
      data: { targets: Record<string, object> };
      [field: string]: unknown;
    };
    const targets = Object.fromEntries(
      Object.entries(state.data.targets).map(([key, each]) => [
        key,
        { ...each, repositoryId: undefined },
      ]),
    );
    const kept = { ...state, url: old.url, data: { ...old, targets } };
    return {
      ...s,
      old,
      /** The next start finds what that version kept. */
      restart: (told = old) =>
        s.reboot(() => {
          s.store.putSyncState(s.connection.id, kept);
          s.github.app.deposit = told;
        }),
    };
  };

  it("tells the gateway at the first start, and still takes what is on its way", async () => {
    const { github, old, cloudUrl, restart, deliver, happens, ids } = await before();
    await restart();
    expect(github.app.deposit.url).toBe(cloudUrl);
    expect(github.app.deposit.secret).not.toBe(OLD_SECRET);
    const now = github.app.deposit;
    github.app.deposit = old;
    const late = github.happens("Acme/Web", "push", "g1");
    const renamed = { repository: { id: 1, full_name: "Acme/Site" } };
    const lateRenamed = github.happens("Acme/Web", "push", "g2", renamed);
    github.app.deposit = now;
    expect(await happens("Acme/Web", "push", "g3")).toEqual([200]);
    expect(await deliver([...late, ...lateRenamed])).toEqual([200, 200]);
    expect(ids()).toEqual(["github:octocat:g3", "github:octocat:g1", "github:octocat:g2"]);
  });

  it("takes both while the gateway cannot be told, and after a stop in between", async () => {
    const { cloudUrl, restart, deliver, ids, ...s } = await before();
    const told = { ...s.github.app.deposit };
    expect(told.url).toBe(cloudUrl);
    s.github.instead = () => Response.json({}, { status: 503 });
    await restart(told);
    const isNew = s.github.happens("Acme/Web", "push", "g1");
    s.github.app.deposit = s.old;
    const isOld = s.github.happens("Acme/Web", "push", "g2");
    expect(await deliver([...isNew, ...isOld])).toEqual([200, 200]);
    expect(ids()).toEqual(["github:octocat:g1", "github:octocat:g2"]);
    s.github.instead = () => undefined;
    await pass(60_000);
    expect(s.github.app.deposit.url).toBe(cloudUrl);
  });

  it("asks GitHub nothing for a connection that keeps webhooks", async () => {
    const { subscribe, store, connection, url, reboot, happens, github, ids } = await rome();
    await subscribe(WEB, "push");
    const asked = github.calls.length;
    await reboot(() => {
      const state = store.syncStateOf(connection.id) as object;
      store.putSyncState(connection.id, { ...state, url });
    });
    expect(github.calls).toHaveLength(asked);
    expect(await happens("Acme/Web", "push", "g1")).toEqual([200]);
    expect(ids()).toEqual(["github:octocat:g1"]);
  });
});

describe("two accounts on one repository", () => {
  it("each get its events, and go on when the other ends", async () => {
    const { github, connection, connect, subscribeAs, unsubscribe, disconnect, ...to } =
      await rome();
    const mona = await connect("mona");
    await subscribeAs("octocat", "push");
    await subscribeAs("Mona", "push");
    const urls = () => github.happens("Acme/Web", "push", "g0").map(({ url }) => url);
    expect(urls()).toEqual([to.url, `${MAILBOX}/github/${mona.id}`]);
    expect(await to.happens("Acme/Web", "push", "g1")).toEqual([200, 200]);
    expect(to.ids()).toEqual(["github:octocat:g1", "github:mona:g1"]);

    await pass(6 * HOUR);
    expect(urls()).toHaveLength(2);
    expect(await unsubscribe(WEB, "mona")).toMatchObject({ data: { deleted: 1 } });
    await settle();
    expect(urls()).toEqual([to.url]);

    await subscribeAs("mona", "push");
    await disconnect(connection.id);
    expect(urls()).toEqual([`${MAILBOX}/github/${mona.id}`]);
    await to.happens("Acme/Web", "push", "g2");
    expect(to.ids().at(-1)).toBe("github:mona:g2");
  });

  it("have an event sent again that one of them could not take", async () => {
    const { github, connect, subscribeAs, unsubscribe, deliver, ids, connections, endOther } =
      await rome({ kind: "github_app" });
    await connect("mona");
    await subscribeAs("octocat", "push");
    await subscribeAs("mona", "push");
    await Effect.runPromise(
      connections().subscribe("more", {
        service: "github",
        account: "mona",
        event: "push",
        args: { repo: "Acme/Api" },
      }),
    );
    // Mona's connection compares with GitHub when the event comes, and starts over after it.
    const real = github.fetch;
    let goOn = () => {};
    const gate = new Promise<void>((resolve) => {
      goOn = resolve;
    });
    await unsubscribe(WEB, "octocat");
    await pass(HOUR);
    await subscribeAs("octocat", "push");
    rs.stubGlobal("fetch", async (input: URL | string, init: RequestInit = {}) => {
      await gate;
      return real(input, init);
    });
    await pass(5 * HOUR);
    const event = github.happens("Acme/Web", "push", "g1");
    const first = deliver(event);
    await settle();
    void endOther("more");
    await settle();
    goOn();
    expect(await first).toEqual([503]);
    expect(await deliver(event)).toEqual([200]);
    expect([...ids()].sort()).toEqual(["github:mona:g1", "github:octocat:g1"]);
  });

  it("get what the GitHub App delivers only when they follow through it", async () => {
    const { github, connect, subscribeAs, deliver, ids, cloudUrl, secret } = await rome();
    await connect("mona");
    await subscribeAs("mona", "push");
    github.app.follows.add("acme/web");
    github.app.deposit = { url: cloudUrl, secret: secret() };
    const viaApp = github.happens("Acme/Web", "push", "g1").slice(-1);
    await pass(2 * 60_000);
    expect(await deliver(viaApp)).toEqual([400]);
    expect(ids()).toEqual([]);
  });

  it("lose nothing when one subscribes while the other is being disconnected", async () => {
    const { github, connection, connect, subscribeAs, disconnect } = await rome();
    const mona = await connect("mona");
    await subscribeAs("octocat", "push");
    let subscribed: Promise<unknown> | undefined;
    const real = github.fetch;
    rs.stubGlobal("fetch", async (input: URL | string, init: RequestInit = {}) => {
      if (!subscribed && init.method === "DELETE") {
        subscribed = subscribeAs("mona", "issues");
        await subscribed;
      }
      return real(input, init);
    });
    await disconnect(connection.id);
    expect(await subscribed).toMatchObject({ status: "ok" });
    expect(github.hooksOf(HOOKS)).toMatchObject([
      // None of the events the other had.
      { events: ["issues"], config: { url: `${MAILBOX}/github/${mona.id}` } },
    ]);
  });

  it("keep what was subscribed to before the ids named an account", async () => {
    const { store, reboot, unsubscribe, github, happens, ids } = await rome();
    const id = "github_subscribe:repo:acme/web:push";
    store.putSubscription({ id, service: "github", account: "octocat", event: "push", args: WEB });
    await reboot();
    await happens("Acme/Web", "push", "g1");
    expect(ids()).toEqual(["github:octocat:g1"]);
    expect(await unsubscribe(WEB)).toMatchObject({ status: "ok", data: { deleted: 1 } });
    await settle();
    expect(github.hooksOf(HOOKS)).toEqual([]);
  });

  it("are asked which one is meant when none is named", async () => {
    const { connect, subscribe, subscribeAs, unsubscribe, routine, store } = await rome();
    await connect("mona");
    await subscribeAs("mona", "push");
    const which = expect.stringContaining("octocat, mona");
    expect(await subscribe(WEB, "push")).toEqual({ status: "error", error: which });
    expect(await unsubscribe(WEB)).toEqual({ status: "error", error: which });
    expect(await routine("push", { service: "github", event: "push", args: WEB })).toMatchObject({
      status: "error",
      error: which,
    });
    expect(store.subscriptionsTo("github")).toHaveLength(1);
  });

  it("keep what they subscribed to while the other one, alone, unsubscribes", async () => {
    const { connect, connection, disconnect, subscribeAs, unsubscribe, happens, ids } =
      await rome();
    const mona = await connect("mona");
    await subscribeAs("octocat", "push");
    await subscribeAs("mona", "push");
    await disconnect(connection.id);
    expect(await unsubscribe(WEB)).toMatchObject({ status: "ok", data: { deleted: 1 } });
    await connect("octocat");
    await settle();
    await happens("Acme/Web", "push", "g1");
    expect(ids()).toEqual(["github:octocat:g1"]);

    await disconnect(mona.id);
    await disconnect((await connect("octocat")).id);
    expect(await unsubscribe(WEB)).toMatchObject({ status: "ok", data: { deleted: 1 } });
  });

  it("have a routine run on the events of the one it names", async () => {
    const { connect, routine, happens, ran } = await rome();
    await connect("mona");
    for (const account of ["octocat", "mona"])
      await routine(account, { service: "github", event: "push", args: WEB, account });
    await happens("Acme/Web", "push", "g1");
    expect(ran.sort()).toEqual(["mona", "octocat"]);
  });
});

describe.each(TWO_WAYS)("a routine on an event of %s", (kind) => {
  const PUSH = { service: "github", event: "push", args: WEB };

  it("has GitHub send it while the routine is on, a restart included", async () => {
    const { routine, happens, github, reboot, endRoutine, ran, routines } = await rome({ kind });
    expect(github.happens("Acme/Web", "push", "g0")).toEqual([]);
    const made = await routine("deploy", PUSH);
    expect(made).toMatchObject({ status: "ok" });
    const [{ id, trigger }] = await routines.findAll();
    expect(trigger).toEqual({
      type: "event-bus",
      eventName: "provider:event:github.push",
      ...PUSH,
    });
    await happens("Acme/Web", "push", "g1");
    const calls = github.calls.length;
    await reboot();
    expect(github.calls.slice(calls).filter((call) => !call.startsWith("GET "))).toEqual([]);
    await happens("Acme/Web", "push", "g2");
    expect(ran).toEqual(["deploy", "deploy"]);

    await endRoutine(id);
    expect(github.happens("Acme/Web", "push", "g3")).toEqual([]);
  });

  it("has GitHub send it for a routine turned on from its card", async () => {
    const { routine, happens, ran } = await rome({ kind });
    const { service, event, args } = PUSH;
    const drafted = normalizeRoutineDraftForCard({
      kind: "event",
      sentence: "When someone pushes, Rome deploys.",
      name: "deploy",
      watchLabel: "GitHub · push",
      thenSummary: "deploy",
      source: { service, event, args },
      actionName: "noop",
      args: {},
    });
    if (!drafted.ok || drafted.draft.trigger.type !== "event-bus") throw new Error("no draft");
    expect(await routine("deploy", drafted.draft.trigger)).toMatchObject({ status: "ok" });
    await happens("Acme/Web", "push", "g1");
    expect(ran).toEqual(["deploy"]);
  });

  it("goes on for the others when one of two ends", async () => {
    const { routine, happens, endRoutine, ran, routines } = await rome({ kind });
    await routine("one", PUSH);
    await routine("two", { ...PUSH, args: { repo: "acme/web" } });
    const one = (await routines.findAll()).find(({ name }) => name === "one");
    await endRoutine(one!.id);
    await happens("Acme/Web", "push", "g1");
    expect(ran).toEqual(["two"]);
  });

  it("holds the event to the filter too", async () => {
    const { routine, happens, ran } = await rome({ kind });
    const onRef = (equals: string) => [{ field: "repository.name", equals }];
    await routine("no", { ...PUSH, filter: onRef("Api") });
    await routine("yes", { ...PUSH, filter: onRepo("Acme/Web") });
    await happens("Acme/Web", "push", "g1");
    expect(ran).toEqual(["yes"]);
  });

  it("runs however the repository is spelled, also where the filter names it again", async () => {
    const { routine, happens, ran } = await rome({ kind });
    const filter = onRepo("acme/web");
    await routine("older", { eventName: "provider:event:github.push", filter });
    await routine("twice", { ...PUSH, filter });
    expect(await routine("another", { ...PUSH, filter: onRepo("Acme/Api") })).toMatchObject({
      status: "error",
      error: expect.stringContaining("args and filter name different places"),
    });
    await happens("Acme/Web", "push", "g1");
    expect(ran.sort()).toEqual(["older", "twice"]);
  });

  it("is not made when GitHub does not send it, and says why", async () => {
    const { routine, defer, github, routines, store, disconnect } = await rome({ kind });
    const other = { service: "github", event: "push", args: { repo: "other/repo" } };
    github.instead = (call) =>
      call.includes("other/repo")
        ? Response.json({ message: "Not Found" }, { status: 404 })
        : undefined;
    const refused = await routine("deploy", other);
    expect(refused).toMatchObject({
      status: "error",
      error: expect.stringMatching(kind === "github" ? /Not Found/ : /github_app_not_installed/),
    });
    expect(await defer(other)).toMatchObject({ ok: false });
    expect(await routine("star", { ...PUSH, event: "*" })).toMatchObject({ status: "error" });
    await disconnect();
    expect(await routine("deploy", PUSH)).toMatchObject({
      status: "error",
      error: expect.stringContaining("github_not_connected"),
    });
    expect(await routines.findAll()).toEqual([]);
    expect(store.subscriptionsTo("github")).toEqual([]);
  });

  it("takes the older form, which names the repository in the filter", async () => {
    const { routine, happens, ran, routines } = await rome({ kind });
    const older = { eventName: RUN, filter: onRepo("Acme/Web") };
    expect(await routine("ci", older)).toMatchObject({ status: "ok" });
    const [{ trigger }] = await routines.findAll();
    expect(trigger).toEqual({
      type: "event-bus",
      ...older,
      service: "github",
      event: "workflow_run",
      args: WEB,
    });
    await happens("Acme/Web", "workflow_run", "g1");
    await happens("Acme/Web", "push", "g2");
    expect(ran).toEqual(["ci"]);
  });

  it("wakes the agent once, by the source or in the older form, and is then over", async () => {
    for (const event of [
      { service: "github", event: "workflow_run", args: WEB },
      // GitHub takes a name in any case.
      { eventName: RUN, filter: onRepo("acme/web") },
    ]) {
      const { defer, happens, github, ran } = await rome({ kind });
      expect(await defer(event)).toMatchObject({ ok: true });
      await happens("Acme/Web", "workflow_run", "g1");
      await settle();
      expect(ran).toEqual(["wake"]);
      expect(github.happens("Acme/Web", "workflow_run", "g2")).toEqual([]);
    }
  });

  it("asks an agent where, when the older form does not say", async () => {
    const { defer, routines } = await rome({ kind });
    expect(await defer({ eventName: RUN })).toEqual({
      ok: false,
      error: expect.stringContaining('service "github", event "workflow_run"'),
    });
    expect(await routines.findAll()).toEqual([]);
  });
});

describe("the routines of an older Rome", () => {
  const stored = { type: "event-bus", eventName: "provider:event:github.push" } as const;
  const save = { actionName: "noop", enabled: true };

  it("have GitHub send what they name, and what a defer once subscribed to ends", async () => {
    const { routines, store, github, happens, reboot, ran } = await rome();
    const wait = { service: "github", account: "octocat", event: "issues", args: WEB };
    store.putSubscription({ ...wait, id: "wait:octocat:repo:acme/web:issues" });
    await routines.create({
      ...save,
      name: "deploy",
      trigger: { ...stored, filter: onRepo("Acme/Web") },
      args: { name: "deploy" },
    });
    await reboot();
    expect(github.happens("Acme/Web", "issues", "g0")).toEqual([]);
    await happens("Acme/Web", "push", "g1");
    expect(ran).toEqual(["deploy"]);
    expect((await routines.findAll())[0].trigger).toEqual({
      ...stored,
      filter: onRepo("Acme/Web"),
      service: "github",
      event: "push",
      args: WEB,
    });
  });

  it("wait by name alone when they do not say where, for whatever others subscribe to", async () => {
    const { routines, store, happens, reboot, ran } = await rome();
    store.putSubscription({
      id: "wait:octocat:repo:acme/web:push",
      service: "github",
      account: "octocat",
      event: "push",
      args: WEB,
    });
    await routines.create({ ...save, name: "any", trigger: stored, args: { name: "any" } });
    await reboot();
    await happens("Acme/Web", "push", "g1");
    expect(ran).toEqual(["any"]);
    expect((await routines.findAll())[0].trigger).toMatchObject(stored);
    expect((await routines.findAll())[0].trigger).not.toHaveProperty("service");
  });
});

describe("a subscription", () => {
  it("says what is missing: a connection, or a mailbox", async () => {
    const { disconnect, subscribe } = await rome();
    await disconnect();
    expect(await subscribe(WEB, "push")).toMatchObject({
      error: expect.stringContaining("github_not_connected"),
    });
    const noRelay = await rome();
    noRelay.mailbox.url = null;
    expect(await noRelay.subscribe(WEB, "push")).toMatchObject({
      error: expect.stringContaining("no relay mailbox"),
    });
  });
});

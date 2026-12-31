// What `Connections` promises of events, on a made-up service. The registry, the
// store and Events run for real; only the service's client is a fake.

import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, beforeEach, expect, it, rs } from "@rstest/core";
import { Effect } from "effect";
import { EventSubscriptionsRepository } from "../../db/repositories/event-subscriptions.js";
import { searchEventCatalog } from "../../events/event-search.js";
import { Events } from "../../events/events.js";
import { createTestDb } from "../../test/db.js";
import { CredentialRejected } from "../errors.js";
import { heldConnections } from "../held-connections.js";
import { ConnectionRegistry } from "../registry.js";
import { DrizzleConnectionsRepository } from "../repository-db.js";
import type { EventSource, Progress, ServiceClient } from "../service-adapter.js";
import type { ConnectionDescriptor, Credential } from "../types.js";
import { type NotRun, RomeConnections, type Source, type Status } from "./connections.js";

type Ask = Parameters<ServiceClient["followEvents"]>[0];
interface Run extends Ask {
  token: string;
  connectionId: string;
  /** Whether it has ended. */
  over: boolean;
}

const push = (repo: string) => ({ service: "forge", event: "push", args: { repo } });
const source = (repo: string): EventSource => ({ event: "push", args: { repo } });
const nothing = (syncState: unknown): Progress => ({ events: [], syncState, refused: [] });
const settle = async () => {
  for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve));
};

const open: (() => void)[] = [];
beforeEach(() => {
  rs.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});
afterEach(async () => {
  rs.useRealTimers();
  for (const close of open.splice(0)) close();
});

function rome() {
  const { db, close } = createTestDb();
  const runs: Run[] = [];
  const steps: string[] = [];
  const service = {
    refuses: (_source: EventSource): string | undefined => undefined,
    /** What a client does. This one hands over once, and then nothing happens. */
    follow: (run: Run): Effect.Effect<never, CredentialRejected> =>
      run
        .save({
          events: [],
          syncState: { secret: "s3cret", follows: run.wanted.length },
          refused: run.wanted.flatMap((each) => {
            const message = service.refuses(each);
            return message ? [{ source: each, message }] : [];
          }),
        })
        .pipe(Effect.andThen(Effect.never)),
    renew: (credential: Credential): Effect.Effect<Credential, CredentialRejected> =>
      Effect.succeed({
        material: { token: `${credential.material.token}+` },
        expiresAt: "never" as const,
      }),
  };
  const descriptor: ConnectionDescriptor = {
    connectionKind: "forge",
    agentSummary: "A service for tests.",
    needsRomeCloud: false,
    label: "Forge",
    grant: "account",
    accountIdOf: ({ login }) => String(login),
    accountText: ({ login }) => String(login),
    address: "https://forge.example",
    serviceId: "forge",
    capabilities: {},
    adapter: {
      requestAccess: () => Effect.never,
      renewAccess: (_address, credential) => Effect.suspend(() => service.renew(credential)),
      revokeAccess: () => Effect.sync(() => void steps.push("access taken back")),
      tools: () => [],
      events: () => [
        {
          name: "push",
          description: "Somebody pushed.",
          inputSchema: {
            type: "object",
            properties: { repo: { type: "string" }, org: { type: "string" } },
            required: ["repo"],
            additionalProperties: false,
          },
          isOf: ({ repo }, args) => repo === args.repo,
        },
      ],
      createClient: (_address, { material }, connectionId) => ({
        callTool: () => Effect.die("not called"),
        followEvents: (ask) =>
          Effect.suspend(() => {
            const run = { ...ask, token: material.token, connectionId, over: false };
            runs.push(run);
            return service.follow(run).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  run.over = true;
                }),
              ),
            );
          }),
        close: Effect.void,
      }),
      followWhileBroken: (connectionId) => (ask) =>
        Effect.suspend(() => {
          const run = { ...ask, token: "none", connectionId, over: false };
          runs.push(run);
          return Effect.never.pipe(Effect.ensuring(Effect.sync(() => void (run.over = true))));
        }),
    },
  };
  const store = new EventSubscriptionsRepository(db);
  const events = new Events(db);
  const heard: { topic: string; id: string; data: unknown }[] = [];
  let publishes = true;
  events.listen("provider:event:forge.push", ({ topic, id, data }) => {
    heard.push({ topic, id, data });
  });
  /** Rome as it boots over the same database. */
  const boot = async () => {
    const registry = new ConnectionRegistry({
      repository: new DrizzleConnectionsRepository(db),
      backoff: { baseMs: 1, maxMs: 1 },
    });
    registry.register(descriptor);
    const connections = new RomeConnections({
      held: heldConnections(registry),
      claimApproval: async () => false,
      offersCard: () => false,
      events: {
        store,
        clients: registry,
        transaction: (write) => db.transaction(write),
        publish: ({ name, source, id, payload }) => {
          if (!publishes) throw new Error("the disk is full");
          events.publish(name, { id, publisher: source, data: payload });
        },
        listen: (topic, listener) => events.listen(topic, listener),
      },
    });
    open.push(() => void connections.stop());
    await registry.load();
    const connect = (login = "yu", over: { id?: string; token?: string } = {}) =>
      registry.giveGrant(
        "forge",
        over.id,
        "account",
        { material: { token: over.token ?? login }, expiresAt: "never" },
        { login },
        over.id ? {} : { newConnection: true },
      );
    const ask = async (id: string, to: Parameters<typeof connections.subscribe>[1]) => {
      const answer = Effect.runPromise(Effect.result(connections.subscribe(id, to)));
      await settle();
      return answer;
    };
    const end = async (id: string) => {
      await Effect.runPromise(connections.unsubscribe(id));
      await settle();
    };
    /** Listens, and keeps what the listener is told and gets. */
    const hear = async (to: Source) => {
      const told: Status[] = [];
      const got: string[] = [];
      const stop = connections.listen(to, {
        status: (status) => void told.push(status),
        event: ({ id }) => void got.push(id),
      });
      await settle();
      return { told, got, stop };
    };
    const stop = async () => {
      await connections.stop();
      await registry.stopAll();
    };
    return { registry, connections, connect, ask, end, hear, stop };
  };
  open.push(() => {
    void events.stop();
    close();
  });
  const now = () => runs.filter(({ over }) => !over);
  return {
    boot,
    descriptor,
    events,
    service,
    runs,
    now,
    steps,
    store,
    heard,
    ids: () => store.subscriptionsTo("forge").map(({ id }) => id),
    failPublishing: (fails: boolean) => {
      publishes = !fails;
    },
    tell: async (repo: string, id: string, syncState: unknown = { at: id }) => {
      const answer = await Effect.runPromiseExit(
        now()[0].save({ ...nothing(syncState), events: [{ name: "push", id, data: { repo } }] }),
      );
      await settle();
      return answer._tag;
    },
  };
}

async function started() {
  const world = rome();
  const booted = await world.boot();
  booted.connections.start();
  const { id } = await booted.connect();
  return { ...world, ...booted, id };
}

const failed = (answer: unknown) => (answer as { failure: NotRun }).failure;

it("lists what can happen at a service, with the accounts, connected or not", async () => {
  const { boot } = rome();
  const { connections, connect } = await boot();
  expect(connections.events()).toMatchObject([{ service: "forge", name: "push", accounts: [] }]);
  await connect("yu");
  await connect("li");
  expect(connections.events()).toMatchObject([{ name: "push", accounts: ["yu", "li"] }]);
});

it("gives the event catalog one answer, in which only the accounts follow what is connected", async () => {
  const { boot, tell, heard } = rome();
  const { connections, connect, ask, stop } = await boot();
  const search = (from = connections) => searchEventCatalog(from.events(), "push");
  const [unconnected] = search();
  expect(unconnected).toMatchObject({ service: "forge", name: "push", accounts: [] });

  connections.start();
  await connect("yu");
  const connected = [{ ...unconnected, accounts: ["yu"] }];
  expect(search()).toEqual(connected);

  await ask("a", push("rome"));
  await tell("rome", "1");
  expect(heard).toHaveLength(1);
  expect(search()).toEqual(connected);

  await stop();
  const next = await boot();
  expect(search(next.connections)).toEqual(connected);
});

it("follows once for a connection, and what two asked for once", async () => {
  const { ask, end, now, runs, store, id } = await started();
  expect(runs).toEqual([]);
  expect(await ask("one", push("a/b"))).toMatchObject({ _tag: "Success" });
  expect(await ask("two", push("a/b"))).toMatchObject({ _tag: "Success" });
  await ask("three", push("a/c"));
  expect(now()).toMatchObject([
    { connectionId: id, wanted: [source("a/b"), source("a/c")], syncState: { follows: 1 } },
  ]);
  await end("one");
  expect(now()).toMatchObject([{ wanted: [source("a/b"), source("a/c")] }]);
  await end("two");
  expect(now()).toMatchObject([{ wanted: [source("a/c")] }]);
  await end("three");
  expect(runs.at(-1)).toMatchObject({ wanted: [], syncState: { follows: 1 }, over: true });
  expect(now()).toEqual([]);
  expect(store.syncStateOf(id)).toBeNull();
  const before = runs.length;
  await end("three");
  expect(runs).toHaveLength(before);
});

it("publishes a happening once, with its account, under a name made from the service", async () => {
  const { ask, tell, heard, store, id } = await started();
  await ask("one", push("a/b"));
  await tell("a/b", "d1");
  await tell("a/b", "d1");
  expect(heard).toEqual([
    {
      topic: "provider:event:forge.push",
      id: "forge:yu:d1",
      data: { repo: "a/b", account: "yu" },
    },
  ]);
  expect(store.syncStateOf(id)).toEqual({ at: "d1" });
});

it("saves the events and the sync state together or not at all", async () => {
  const { ask, tell, heard, store, id, failPublishing } = await started();
  await ask("one", push("a/b"));
  failPublishing(true);
  expect(await tell("a/b", "d1")).toBe("Failure");
  expect(store.syncStateOf(id)).toEqual({ secret: "s3cret", follows: 1 });
  failPublishing(false);
  expect(await tell("a/b", "d1")).toBe("Success");
  expect(heard).toHaveLength(1);
});

it("does not carry the turn that subscribed on into what an event starts", async () => {
  const turn = new AsyncLocalStorage<string>();
  const { ask, runs, service, events } = await started();
  const seen: unknown[] = [];
  events.listen("provider:event:forge.push", () => void seen.push(turn.getStore()));
  service.follow = (run) =>
    Effect.andThen(
      run.save({ ...nothing({}), events: [{ name: "push", id: "d1", data: {} }] }),
      Effect.never,
    );
  await turn.run("an agent's turn", () => ask("one", push("a/b")));
  expect(runs).toHaveLength(1);
  expect(seen).toEqual([undefined]);
});

it("refuses what cannot be subscribed to, and keeps nothing of it", async () => {
  const { ask, ids, runs, connect } = await started();
  const why = async (to: Parameters<typeof ask>[1]) => failed(await ask("one", to)).reason;
  expect(await why({ ...push("a/b"), service: "smithy" })).toBe("not_connected");
  expect(await why({ ...push("a/b"), account: "li" })).toBe("not_connected");
  expect(await why({ ...push("a/b"), event: "pull" })).toBe("unknown_event");
  expect(await why({ ...push("a/b"), args: {} })).toBe("bad_arguments");
  await connect("li");
  expect(await why(push("a/b"))).toBe("which_account");
  expect(ids()).toEqual([]);
  expect(runs).toEqual([]);
});

it("tells only the caller whose subscription the service refuses, and forgets it", async () => {
  const { ask, ids, now, service } = await started();
  await ask("one", push("a/b"));
  service.refuses = ({ args }) => (args.repo === "a/none" ? "No such repository." : undefined);
  // An argument that is `undefined` is one that is left out.
  const none = { ...push("a/none"), args: { repo: "a/none", org: undefined } };
  const no = failed(await ask("two", none));
  expect(no).toMatchObject({ _tag: "NotRun", reason: "refused" });
  expect(no.message).toContain("No such repository.");
  expect(ids()).toEqual(["one"]);
  expect(now()).toMatchObject([{ wanted: [source("a/b")] }]);
});

it("keeps a subscription that the service refuses later", async () => {
  const { ask, ids, now } = await started();
  await ask("one", push("a/b"));
  await Effect.runPromise(
    now()[0].save({ ...nothing({}), refused: [{ source: source("a/b"), message: "Gone." }] }),
  );
  expect(ids()).toEqual(["one"]);
});

it("forgets a subscription the service does not answer in time, and ends it there", async () => {
  const { ask, ids, now, service, connections } = await started();
  await ask("one", push("a/b"));
  // A round that a stop does not cut short, and that ends late.
  const { follow } = service;
  service.follow = (run) =>
    Effect.andThen(Effect.uninterruptible(Effect.sleep("40 seconds")), follow(run));
  const answer = Effect.runPromise(Effect.result(connections.subscribe("two", push("a/slow"))));
  await settle();
  await rs.advanceTimersByTimeAsync(31_000);
  expect(await answer).toMatchObject({ _tag: "Failure", failure: { _tag: "NoAnswer" } });
  expect(ids()).toEqual(["one"]);
  service.follow = follow;
  await rs.advanceTimersByTimeAsync(10_000);
  await settle();
  expect(now()).toMatchObject([{ wanted: [source("a/b")] }]);
});

it("forgets a subscription whose caller stops waiting", async () => {
  const { ids, service, connections } = await started();
  service.follow = () => Effect.never;
  const caller = new AbortController();
  const answer = Effect.runPromiseExit(connections.subscribe("one", push("a/b")), caller);
  await settle();
  expect(ids()).toEqual(["one"]);
  caller.abort();
  expect(await answer).toMatchObject({ _tag: "Failure" });
  expect(ids()).toEqual([]);
});

it("takes the same id again as the same subscription, and keeps it when that fails", async () => {
  const { ask, ids, now, service, connections } = await started();
  await ask("one", push("a/b"));
  await ask("one", push("a/c"));
  expect(now()).toMatchObject([{ wanted: [source("a/c")] }]);
  const { follow } = service;
  service.follow = () => Effect.never;
  const answers = [push("a/c"), push("a/d")].map((to) =>
    Effect.runPromise(Effect.result(connections.subscribe("one", to))),
  );
  await settle();
  await rs.advanceTimersByTimeAsync(31_000);
  expect(await Promise.all(answers)).toMatchObject([{ _tag: "Failure" }, { _tag: "Failure" }]);
  expect(ids()).toEqual(["one"]);
  service.follow = follow;
  expect(await ask("two", push("a/b"))).toMatchObject({ _tag: "Success" });
  expect(now()).toMatchObject([{ wanted: [source("a/c"), source("a/b")] }]);
});

it("goes on from the sync state after a restart, once it is told to start", async () => {
  const { ask, tell, stop, boot, runs, now, service } = await started();
  let ended = false;
  const { follow } = service;
  // Stopped in the middle of a round, which ends first.
  service.follow = (run) =>
    Effect.andThen(
      follow(run).pipe(Effect.raceFirst(Effect.sleep(5))),
      Effect.uninterruptible(
        Effect.andThen(
          Effect.sleep(50),
          Effect.sync(() => {
            ended = true;
          }),
        ),
      ),
    ).pipe(Effect.andThen(Effect.never)) as never;
  await ask("one", push("a/b"));
  await tell("a/b", "d1");
  await rs.advanceTimersByTimeAsync(10);
  const stopped = stop();
  await settle();
  expect(ended).toBe(false);
  await rs.advanceTimersByTimeAsync(60);
  await stopped;
  expect(ended).toBe(true);
  expect(now()).toEqual([]);

  service.follow = follow;
  const before = runs.length;
  const next = await boot();
  await settle();
  expect(runs).toHaveLength(before);
  next.connections.start();
  await settle();
  expect(now()).toMatchObject([{ wanted: [source("a/b")], syncState: { at: "d1" } }]);
  await next.stop();
});

it("renews a refused sign-in, and follows again on the new one from the same place", async () => {
  const { ask, tell, now, service, registry, id } = await started();
  await ask("one", push("a/b"));
  await tell("a/b", "d1");
  const { follow } = service;
  service.follow = (run) =>
    run.token === "yu" ? Effect.fail(new CredentialRejected()) : follow(run);
  expect(await ask("two", push("a/c"))).toMatchObject({ _tag: "Success" });
  expect(registry.get(id).state()).toBe("working");
  expect(now()).toMatchObject([
    { token: "yu+", wanted: [source("a/b"), source("a/c")], syncState: { at: "d1" } },
  ]);
});

it("does not ask again on a sign-in that was refused while that is being renewed", async () => {
  const { ask, end, now, runs, service, connections } = await started();
  await ask("one", push("a/b"));
  await ask("gone", push("a/x"));
  const { follow, renew } = service;
  service.follow = (run) =>
    run.token === "yu" ? Effect.fail(new CredentialRejected()) : follow(run);
  service.renew = (credential) => Effect.andThen(Effect.sleep("1 second"), renew(credential));
  const answer = Effect.runPromise(Effect.result(connections.subscribe("two", push("a/c"))));
  await settle();
  const before = runs.length;
  await end("gone");
  expect(runs).toHaveLength(before);
  await rs.advanceTimersByTimeAsync(1_100);
  await settle();
  expect(await answer).toMatchObject({ _tag: "Success" });
  expect(now()).toMatchObject([{ token: "yu+", wanted: [source("a/b"), source("a/c")] }]);
});

it("ends the events in a disconnect while it leaves a service alone", async () => {
  const { ask, runs, service, registry, id, steps } = await started();
  await ask("one", push("a/b"));
  const { follow } = service;
  service.follow = (run) =>
    run.wanted.length ? Effect.fail(new CredentialRejected()) : follow(run);
  void ask("two", push("a/c"));
  await settle();
  const disconnected = registry.disconnect(id);
  await settle();
  await rs.advanceTimersByTimeAsync(1);
  await disconnected;
  expect(runs.at(-1)).toMatchObject({ wanted: [], over: true });
  expect(steps).toEqual(["access taken back"]);
});

it("does not ask a service that refuses each new sign-in without a pause", async () => {
  const { service, runs, ask, connections } = await started();
  await ask("one", push("a/b"));
  service.follow = () => Effect.fail(new CredentialRejected());
  const asked = () => runs.filter(({ token }) => token !== "none").length;
  const answer = Effect.runPromise(Effect.result(connections.subscribe("two", push("a/c"))));
  await settle();
  expect(asked()).toBeLessThanOrEqual(3);
  await rs.advanceTimersByTimeAsync(31_000);
  expect(await answer).toMatchObject({ failure: { _tag: "NoAnswer" } });
  const before = asked();
  await rs.advanceTimersByTimeAsync(61_000);
  await settle();
  expect(asked()).toBeGreaterThan(before);
  expect(asked()).toBeLessThanOrEqual(before + 2);
});

it("only takes what comes while the sign-in is broken, and goes on after a reconnect", async () => {
  const { ask, tell, end, now, ids, heard, service, registry, store, connect, id } =
    await started();
  await ask("one", push("a/b"));
  await tell("a/b", "d1");
  const { follow } = service;
  service.follow = () => Effect.fail(new CredentialRejected());
  service.renew = () => Effect.fail(new CredentialRejected());
  // Asked for when it is found broken: told so without waiting for the time limit.
  expect(failed(await ask("two", push("a/c"))).reason).toBe("needs_reconnect");
  expect(registry.get(id).state()).toBe("broken");
  expect(failed(await ask("two", push("a/c"))).reason).toBe("needs_reconnect");
  expect(ids()).toEqual(["one"]);
  // What the service sends by itself still arrives, and moves the place.
  expect(now()).toMatchObject([
    { token: "none", wanted: [source("a/b")], syncState: { at: "d1" } },
  ]);
  await tell("a/b", "d2");
  expect(heard.at(-1)).toMatchObject({ id: "forge:yu:d2" });

  await end("one");
  expect(now()).toEqual([]);
  expect(store.syncStateOf(id)).toEqual({ at: "d2" });
  service.follow = follow;
  await connect("yu", { id, token: "new" });
  await settle();
  // What ended meanwhile is ended at the service now.
  expect(store.syncStateOf(id)).toBeNull();
  await ask("one", push("a/b"));
  expect(now()).toMatchObject([{ token: "new", wanted: [source("a/b")], syncState: null }]);
});

it("ends what a disconnected service sends before it gives the access back", async () => {
  const { ask, runs, now, steps, ids, store, service, registry, connect, id } = await started();
  await ask("one", push("a/b"));
  const { follow } = service;
  service.follow = (run) => {
    steps.push(run.wanted.length ? "follows" : "ends");
    return follow(run);
  };
  const disconnected = registry.disconnect(id);
  await settle();
  await rs.advanceTimersByTimeAsync(1);
  await disconnected;
  expect(steps).toEqual(["ends", "access taken back"]);
  expect(runs.at(-1)).toMatchObject({ token: "yu", wanted: [], over: true });
  expect(store.syncStateOf(id)).toBeNull();
  // The subscription belongs to whoever made it, and starts from now on again.
  expect(ids()).toEqual(["one"]);
  const again = await connect();
  await settle();
  expect(now()).toMatchObject([
    { connectionId: again.id, wanted: [source("a/b")], syncState: null },
  ]);
});

it("ends the events of a disconnected service that cannot take access back", async () => {
  const { ask, runs, registry, id, descriptor } = await started();
  descriptor.adapter!.revokeAccess = undefined;
  await ask("one", push("a/b"));
  await registry.disconnect(id);
  expect(runs.at(-1)).toMatchObject({ wanted: [], over: true });
});

it("does not let a silent service hold up a disconnect", async () => {
  const { ask, steps, store, now, service, registry, id } = await started();
  await ask("one", push("a/b"));
  service.follow = () => Effect.never;
  const disconnected = registry.disconnect(id);
  await settle();
  expect(steps).toEqual([]);
  await rs.advanceTimersByTimeAsync(3_100);
  await disconnected;
  await settle();
  expect(steps).toEqual(["access taken back"]);
  expect(store.syncStateOf(id)).toBeNull();
  expect(now()).toEqual([]);
});

it("runs a client that broke down again after a minute", async () => {
  const { ask, tell, now, runs, service, stop } = await started();
  await ask("one", push("a/b"));
  await tell("a/b", "d1");
  const { follow } = service;
  service.follow = () => Effect.die(new Error("a fault in the client"));
  expect(await ask("two", push("a/c"))).toMatchObject({ failure: { _tag: "NoAnswer" } });
  service.follow = follow;
  await rs.advanceTimersByTimeAsync(61_000);
  await settle();
  expect(now()).toMatchObject([{ wanted: [source("a/b")], syncState: { at: "d1" } }]);
  await stop();
  const before = runs.length;
  await rs.advanceTimersByTimeAsync(600_000);
  expect(runs).toHaveLength(before);
});

const working = { state: "working" };

it("asks the service for what is listened to, until the last one stops", async () => {
  const { hear, now, runs, tell, store, id } = await started();
  const one = await hear(push("a/b"));
  const two = await hear({ ...push("a/b"), account: "YU" });
  expect(now()).toMatchObject([{ connectionId: id, wanted: [source("a/b")] }]);
  expect(runs).toHaveLength(1);
  expect([one.told, two.told]).toEqual([[working], [working]]);
  await tell("a/b", "d1");
  one.stop();
  one.stop();
  await settle();
  expect(runs).toHaveLength(1);
  await tell("a/b", "d2");
  expect(one.got).toEqual(["forge:yu:d1"]);
  expect(two.got).toEqual(["forge:yu:d1", "forge:yu:d2"]);
  two.stop();
  await settle();
  expect(now()).toEqual([]);
  expect(runs.at(-1)).toMatchObject({ wanted: [] });
  expect(store.syncStateOf(id)).toBeNull();
});

it("asks for one source once that is subscribed to and listened to, until both end", async () => {
  const { ask, end, hear, now } = await started();
  await ask("one", push("a/b"));
  const first = await hear(push("a/b"));
  expect(first.told).toEqual([working]);
  expect(now()).toMatchObject([{ wanted: [source("a/b")] }]);
  first.stop();
  await settle();
  expect(now()).toMatchObject([{ wanted: [source("a/b")] }]);
  const second = await hear(push("a/b"));
  await end("one");
  expect(now()).toMatchObject([{ wanted: [source("a/b")] }]);
  second.stop();
  await settle();
  expect(now()).toEqual([]);
});

it("gives a listener only the events of its own source and account", async () => {
  const { hear, tell, connect, events } = await started();
  await connect("li");
  const mine = await hear({ ...push("a/b"), account: "yu" });
  const other = await hear({ ...push("a/c"), account: "yu" });
  await tell("a/b", "d1");
  events.publish("provider:event:forge.push", {
    id: "forge:li:d2",
    publisher: "connector",
    data: { repo: "a/b", account: "li" },
  });
  await settle();
  expect(mine.got).toEqual(["forge:yu:d1"]);
  expect(other.got).toEqual([]);
});

it("gives nothing to a listener whose source cannot be had", async () => {
  const { hear, tell, descriptor } = await started();
  const types = descriptor.adapter!.events();
  descriptor.adapter!.events = () => types.map((type) => ({ ...type, isOf: undefined }));
  await hear(push("a/b"));
  const { told, got } = await hear({ ...push("a/b"), args: {} });
  expect(told).toMatchObject([{ state: "broken" }]);
  await tell("a/b", "d1");
  expect(got).toEqual([]);
});

it("goes on for the others when a listener fails, also when it is async", async () => {
  const { hear, tell, connections } = await started();
  const fails = async () => {
    throw new Error("a fault in the listener");
  };
  connections.listen(push("a/b"), { event: fails, status: fails });
  const { told, got } = await hear(push("a/b"));
  await tell("a/b", "d1");
  expect(told).toEqual([working]);
  expect(got).toEqual(["forge:yu:d1"]);
});

it("says at once why a source cannot be had, and asks the service nothing", async () => {
  const { hear, ask, connect, runs } = await started();
  /** What `subscribe` fails with is what the listener is told. */
  const same = async (to: Source, words: string) => {
    const { told, stop } = await hear(to);
    const { message } = failed(await ask("one", to));
    expect(message).toContain(words);
    expect(told).toEqual([{ state: "broken", reason: message }]);
    stop();
  };
  await same({ ...push("a/b"), service: "smithy" }, "not_connected");
  await same({ ...push("a/b"), account: "li" }, "not_connected");
  await same({ ...push("a/b"), event: "pull" }, 'no event "pull"');
  await same({ ...push("a/b"), event: "pu\nll" }, "no event");
  await same({ ...push("a/b"), args: {} }, "repo");
  await connect("li");
  await same(push("a/b"), "more than one account");
  expect(runs).toEqual([]);
});

it("tells the listeners of a refused source alone, and asks again for one that starts", async () => {
  const { hear, ask, tell, service } = await started();
  const good = await hear(push("a/b"));
  service.refuses = ({ args }) => (args.repo === "a/none" ? "No such repository." : undefined);
  const first = await hear(push("a/none"));
  const refused = { state: "broken", reason: "Forge refused: No such repository." };
  expect(first.told).toEqual([refused]);
  expect(failed(await ask("one", push("a/none"))).message).toBe(refused.reason);
  service.refuses = () => undefined;
  const second = await hear(push("a/none"));
  expect(second.told).toEqual([working]);
  expect(first.told).toEqual([refused, working]);
  await tell("a/none", "d1");
  expect(first.got).toEqual(["forge:yu:d1"]);
  expect(good.told).toEqual([working]);
});

it("asks again for a listener that starts over whenever it is refused", async () => {
  const { connections, service } = await started();
  let refusals = 0;
  service.refuses = () => (refusals++ === 0 ? "No such repository." : undefined);
  const told: Status["state"][] = [];
  const listen = () => {
    const stop = connections.listen(push("a/b"), {
      status: ({ state }) => {
        told.push(state);
        if (state === "working" || told.length > 5) return;
        stop();
        listen();
      },
    });
  };
  listen();
  await settle();
  expect(told).toEqual(["broken", "working"]);
});

it("tells of a refusal that comes later, and of its end", async () => {
  const { hear, now } = await started();
  const { told } = await hear(push("a/b"));
  const say = async (refused: Progress["refused"]) => {
    await Effect.runPromise(now()[0].save({ ...nothing({}), refused }));
    await settle();
  };
  await say([{ source: source("a/b"), message: "Gone." }]);
  await say([{ source: source("a/b"), message: "Gone." }]);
  await say([]);
  expect(told).toEqual([working, { state: "broken", reason: "Forge refused: Gone." }, working]);
});

it("asks for a source once its service is connected, and again when that comes back", async () => {
  const { boot, now } = rome();
  const { connections, connect, registry, hear } = await boot();
  connections.start();
  const { told, got } = await hear(push("a/b"));
  expect(told).toMatchObject([{ state: "broken" }]);
  const { id } = await connect("yu");
  await settle();
  expect(told.slice(1)).toEqual([working]);
  const disconnected = registry.disconnect(id);
  await settle();
  await rs.advanceTimersByTimeAsync(1);
  await disconnected;
  await settle();
  expect(told.slice(2)).toEqual([told[0]]);
  await connect("yu");
  await settle();
  expect(told.slice(3)).toEqual([working]);
  expect(now()).toMatchObject([{ wanted: [source("a/b")] }]);
  expect(got).toEqual([]);
});

it("says that a source without an account is unclear once there are two, and stops asking", async () => {
  const { hear, connect, now, registry } = await started();
  const { told } = await hear(push("a/b"));
  const { id } = await connect("li");
  await settle();
  expect(told).toMatchObject([working, { state: "broken" }]);
  expect(now()).toEqual([]);
  await registry.disconnect(id);
  await settle();
  expect(told.at(-1)).toEqual(working);
  expect(now()).toMatchObject([{ token: "yu", wanted: [source("a/b")] }]);
});

it("asks for a source once an account that made it unclear is gone, also a broken one", async () => {
  const { hear, connect, service, registry, now, ask } = await started();
  const { id } = await connect("li");
  const { follow, renew } = service;
  service.follow = () => Effect.fail(new CredentialRejected());
  service.renew = () => Effect.fail(new CredentialRejected());
  await ask("one", { ...push("a/c"), account: "li" });
  expect(registry.get(id).state()).toBe("broken");
  Object.assign(service, { follow, renew });
  const { told } = await hear(push("a/b"));
  expect(told).toMatchObject([{ state: "broken" }]);
  await registry.disconnect(id);
  await settle();
  expect(told.slice(1)).toEqual([working]);
  expect(now()).toMatchObject([{ token: "yu", wanted: [source("a/b")] }]);
});

it("says that a source which worked is not followed once its client keeps failing", async () => {
  const { hear, service } = await started();
  const { told } = await hear(push("a/b"));
  const { follow } = service;
  service.follow = () => Effect.die(new Error("a fault in the client"));
  await hear(push("a/c"));
  expect(told).toEqual([working]);
  await rs.advanceTimersByTimeAsync(31_000);
  expect(told.slice(1)).toMatchObject([{ state: "broken" }]);
  service.follow = follow;
  await rs.advanceTimersByTimeAsync(31_000);
  await settle();
  expect(told.slice(2)).toEqual([working]);
});

it("tells a listener of a broken sign-in, gives it what still comes, and goes on after", async () => {
  const { hear, tell, service, connect, id, now } = await started();
  const { told, got } = await hear(push("a/b"));
  const { follow, renew } = service;
  service.follow = () => Effect.fail(new CredentialRejected());
  service.renew = () => Effect.fail(new CredentialRejected());
  // It has the service asked again, which finds the sign-in refused.
  await hear(push("a/c"));
  expect(told).toHaveLength(2);
  expect(told[1]).toMatchObject({ state: "broken", reason: expect.stringContaining("Forge") });
  await tell("a/b", "d1");
  expect(got).toEqual(["forge:yu:d1"]);
  Object.assign(service, { follow, renew });
  await connect("yu", { id, token: "new" });
  await settle();
  expect(told.slice(2)).toEqual([working]);
  expect(now()).toMatchObject([{ token: "new", wanted: [source("a/b"), source("a/c")] }]);
});

it("says that a silent service did not answer, and that it works once it does", async () => {
  const { hear, service } = await started();
  const { follow } = service;
  service.follow = (run) => Effect.andThen(Effect.sleep("40 seconds"), follow(run));
  const { told } = await hear(push("a/b"));
  expect(told).toEqual([]);
  await rs.advanceTimersByTimeAsync(31_000);
  const silent = { state: "broken", reason: "Forge did not answer within 30 seconds." };
  expect(told).toEqual([silent]);
  await rs.advanceTimersByTimeAsync(10_000);
  await settle();
  expect(told).toEqual([silent, working]);
});

it("says of a source that worked that it does not while the service is silent about a change", async () => {
  const { hear, service } = await started();
  const { told } = await hear(push("a/b"));
  const { follow } = service;
  service.follow = (run) => Effect.andThen(Effect.sleep("40 seconds"), follow(run));
  await hear(push("a/c"));
  expect(told).toEqual([working]);
  await rs.advanceTimersByTimeAsync(31_000);
  expect(told.slice(1)).toMatchObject([{ state: "broken" }]);
  await rs.advanceTimersByTimeAsync(10_000);
  await settle();
  expect(told.slice(2)).toEqual([working]);
});

it("asks the service nothing when a listener stops and starts again in one turn", async () => {
  const { hear, connections, now, runs } = await started();
  const first = await hear(push("a/b"));
  await hear(push("a/c"));
  const before = runs.length;
  first.stop();
  await Promise.resolve();
  const told: Status[] = [];
  connections.listen(push("a/b"), { status: (status) => void told.push(status) });
  await settle();
  expect(told).toEqual([working]);
  expect(runs).toHaveLength(before);
  expect(now()).toMatchObject([{ wanted: [source("a/b"), source("a/c")] }]);
});

it("ends nothing at the service in a shutdown, and asks for the same after a restart", async () => {
  const { hear, tell, stop, boot, runs, now } = await started();
  const { told, stop: end } = await hear(push("a/b"));
  await tell("a/b", "d1");
  const before = runs.length;
  await stop();
  // One that stops this late is not taken for one who wants no more.
  end();
  await settle();
  expect(told).toEqual([working]);
  expect(runs).toHaveLength(before);

  const next = await boot();
  const again = await next.hear(push("a/b"));
  expect(again.told).toEqual([]);
  expect(runs).toHaveLength(before);
  next.connections.start();
  await settle();
  expect(runs).toHaveLength(before + 1);
  expect(now()).toMatchObject([{ wanted: [source("a/b")], syncState: { at: "d1" } }]);
  expect(again.told).toEqual([working]);
  await next.stop();
});

it("does not carry the turn that listens on into what the listener does", async () => {
  const turn = new AsyncLocalStorage<string>();
  const { connections, tell } = await started();
  const seen: unknown[] = [];
  const note = () => void seen.push(turn.getStore());
  turn.run("an agent's turn", () => connections.listen(push("a/b"), { event: note, status: note }));
  await settle();
  await tell("a/b", "d1");
  expect(seen).toEqual([undefined, undefined]);
});

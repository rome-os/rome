// What a service that posts to Rome gets from the shared part, on a made-up one. Its
// requests come through the relay's own router; only the service itself is a stand-in.

import { createHmac } from "node:crypto";
import { afterEach, beforeEach, expect, it, rs } from "@rstest/core";
import { Effect, Exit, Fiber } from "effect";
import { MailboxClaims } from "../relay/mailbox-claims.js";
import { type Receiver, routeByUrl } from "../relay/router.js";
import { CredentialRejected } from "../connections/errors.js";
import { type Known, PostedEvents, type PostingService } from "../connections/posted-events.js";
import { type EventSource, NoAnswer, type Progress } from "../connections/service-adapter.js";

const HOUR = 60 * 60_000;
const ID = "5a1c";
const push = (repo: string): EventSource => ({ event: "push", args: { repo } });
const sign = (secret: string, body: string) =>
  createHmac("sha256", secret).update(body).digest("hex");
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};
const pass = async (ms: number) => {
  await settle();
  await rs.advanceTimersByTimeAsync(ms);
  await settle();
};

beforeEach(() => {
  rs.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});
afterEach(() => {
  rs.useRealTimers();
});

interface Kept {
  secret: string;
  read: number;
}

/** A Rome that follows one connection of Forge. Forge posts what was pushed, or only
 *  says that something is new, and then Rome reads its log. */
function rome() {
  const forge = {
    hook: null as { url: string; secret: string; repos: string[] } | null,
    log: [] as string[],
    rounds: 0,
    /** What a round meets. */
    meets: Effect.void as Effect.Effect<void, CredentialRejected | NoAnswer>,
    /** Runs once the hook stands. */
    then: Effect.void as Effect.Effect<void, CredentialRejected | NoAnswer>,
  };
  const service: PostingService<Kept> = {
    read({ headers, body }, known) {
      const text = Buffer.from(body ?? []).toString();
      if (headers["x-signature"] !== sign(known.data.secret, text)) return null;
      const { id, look } = JSON.parse(text);
      if (look) return { ...known, events: [], syncBy: Date.now() };
      return { ...known, events: [{ name: "push", id, data: {} }] };
    },
    sync: ({ wanted, url, known }) =>
      Effect.gen(function* () {
        forge.rounds++;
        yield* forge.meets;
        const repos = wanted.map(({ args }) => String(args.repo));
        const secret = known?.data.secret ?? `secret ${forge.rounds}`;
        const good = repos.filter((repo) => repo !== "a/none");
        forge.hook = good.length > 0 ? { url, secret, repos: good } : null;
        yield* forge.then;
        const from = known?.data.read ?? forge.log.length;
        return {
          events: forge.log.slice(from).map((id) => ({ name: "push", id, data: {} })),
          refused: wanted
            .filter(({ args }) => args.repo === "a/none")
            .map((source) => ({ source, message: "No such repository." })),
          data: { secret, read: forge.log.length },
          syncBy: Date.now() + 6 * HOUR,
        };
      }),
  };
  const world = { mailbox: "https://relay.example/h/box.sig" as string | null, held: [ID] };
  const claims = new MailboxClaims(() => {});
  /** Rome's own process: a restart makes these anew. */
  const boot = () => {
    const posted = new PostedEvents({
      mailboxUrl: async () => world.mailbox,
      claimMailbox: () => claims.claim(),
      holds: (name, id) => name === "forge" && world.held.includes(id),
    });
    const deliver = routeByUrl({
      byHeaders: async () => ({ status: 404 }),
      kinds: new Map<string, Receiver>([["forge", posted.receiver("forge")]]),
      app: () => null,
    });
    return { posted, deliver };
  };
  let process = boot();
  const kept = { state: null as string | null, saves: [] as Progress[], fails: false };
  let running: Fiber.Fiber<never, CredentialRejected> | undefined;
  const stop = () => (running ? Effect.runPromise(Fiber.interrupt(running)) : undefined);
  return {
    forge,
    world,
    claims,
    saves: kept.saves,
    ids: () => kept.saves.flatMap(({ events }) => events.map(({ id }) => id)),
    known: () => JSON.parse(kept.state ?? "null") as Known<Kept> | null,
    stop,
    exit: () => Effect.runPromise(Fiber.await(running!)),
    failSaves: (fails: boolean) => {
      kept.fails = fails;
    },
    /** Starts again, as Connections does, from what was saved. */
    async follow(...wanted: EventSource[]) {
      await stop();
      running = Effect.runFork(
        process.posted.follow(
          "forge",
          ID,
          service,
        )({
          wanted,
          syncState: JSON.parse(kept.state ?? "null"),
          save: (progress) =>
            Effect.sync(() => {
              if (kept.fails) throw new Error("the disk is full");
              kept.state = JSON.stringify(progress.syncState);
              kept.saves.push(progress);
            }),
        }),
      );
      await settle();
    },
    async reboot() {
      await stop();
      process = boot();
    },
    /** The status the relay gets: 200 taken, 400 rejected, 503 not yet. */
    async post(body: object, { url = forge.hook?.url, secret = forge.hook?.secret } = {}) {
      const text = JSON.stringify(body);
      const event = {
        seq: 1,
        method: "POST",
        path: new URL(url!).pathname,
        headers: { "x-signature": sign(secret!, text) },
        body: new TextEncoder().encode(text),
      };
      const drain = { connectUrl: "", drainKey: "", targetAppId: "", targetPath: [] };
      const { status } = await process.deliver(drain, event, new AbortController().signal);
      return status;
    },
  };
}

it("has the service post to the connection's own URL, and hands over what it posts", async () => {
  const { follow, forge, post, ids, claims } = rome();
  await follow(push("a/b"));
  expect(forge.hook?.url).toBe(`https://relay.example/h/box.sig/forge/${ID}`);
  expect(claims.any).toBe(true);
  expect(await post({ id: "p1" })).toBe(200);
  expect(ids()).toEqual(["p1"]);
});

it("rejects a request the service did not send, and one for no connection", async () => {
  const { follow, post, world, forge, ids } = rome();
  await follow(push("a/b"));
  expect(await post({ id: "p1" }, { secret: "guessed" })).toBe(400);
  const { url } = forge.hook!;
  expect(await post({ id: "p1" }, { url: url.replace(ID, "other") })).toBe(400);
  expect(await post({ id: "p1" }, { url: `${url}/below` })).toBe(400);
  expect(await post({ id: "p1" }, { url: url.replace(`/${ID}`, "") })).toBe(400);
  world.held = [];
  expect(await post({ id: "p1" })).toBe(400);
  expect(ids()).toEqual([]);
});

it("has a request sent again while nothing follows", async () => {
  const { follow, stop, reboot, post, ids, claims } = rome();
  await follow(push("a/b"));
  await stop();
  expect(claims.any).toBe(false);
  expect(await post({ id: "p1" })).toBe(503);
  await reboot();
  expect(await post({ id: "p1" })).toBe(503);
  await follow(push("a/b"));
  expect(await post({ id: "p1" })).toBe(200);
  expect(ids()).toEqual(["p1"]);
});

it("takes a request only once its events are saved", async () => {
  const { follow, failSaves, post, ids } = rome();
  await follow(push("a/b"));
  failSaves(true);
  await expect(post({ id: "p1" })).rejects.toThrow("the disk is full");
  failSaves(false);
  expect(await post({ id: "p1" })).toBe(200);
  expect(ids()).toEqual(["p1"]);
});

it("goes on after a request it cannot read", async () => {
  const { follow, post } = rome();
  await follow(push("a/b"));
  await expect(post(null as never)).rejects.toThrow();
  expect(await post({ id: "p2" })).toBe(200);
});

it("reads the service when a request says that something is new, also after a restart", async () => {
  const { follow, reboot, forge, post, ids } = rome();
  await follow(push("a/b"));
  forge.log.push("p1");
  expect(await post({ look: true })).toBe(200);
  await settle();
  expect(ids()).toEqual(["p1"]);

  forge.log.push("p2");
  forge.meets = Effect.fail(new NoAnswer({}));
  expect(await post({ look: true })).toBe(200);
  await reboot();
  forge.meets = Effect.void;
  await follow(push("a/b"));
  expect(ids()).toEqual(["p1", "p2"]);
});

it("asks the service nothing when it only starts again", async () => {
  const { follow, forge, world, saves, known } = rome();
  await follow(push("a/b"), push("a/c"));
  const before = known();
  await follow(push("a/c"), push("a/b"));
  expect(forge.rounds).toBe(1);
  // Whoever subscribed waits for this.
  expect(saves).toHaveLength(2);
  expect(known()).toEqual(before);

  await follow(push("a/b"));
  expect(forge.hook?.repos).toEqual(["a/b"]);
  world.mailbox = "https://relay.example/h/new.sig";
  await follow(push("a/b"));
  expect(forge.hook?.url).toBe(`https://relay.example/h/new.sig/forge/${ID}`);
});

it("compares with the service when it is time, counted over a restart", async () => {
  const { follow, forge, ids } = rome();
  await follow(push("a/b"));
  await pass(5 * HOUR);
  await follow(push("a/b"));
  forge.log.push("p1");
  await pass(HOUR - 1);
  expect(forge.rounds).toBe(1);
  await pass(1);
  expect(forge.rounds).toBe(2);
  expect(ids()).toEqual(["p1"]);
});

it("asks again about what the service refused when it starts again", async () => {
  const { follow, forge, saves } = rome();
  await follow(push("a/b"), push("a/none"));
  expect(saves[0]?.refused).toEqual([{ source: push("a/none"), message: "No such repository." }]);
  await follow(push("a/b"), push("a/none"));
  expect(forge.rounds).toBe(2);
  expect(saves[1]?.refused).toHaveLength(1);
});

it("tries again in a minute, and takes requests meanwhile", async () => {
  const { follow, forge, post, saves, ids } = rome();
  await follow(push("a/b"));
  forge.meets = Effect.fail(new NoAnswer({ cause: new Error("down") }));
  await follow(push("a/b"), push("a/c"));
  expect(saves).toHaveLength(1);
  expect(await post({ id: "p1" })).toBe(200);
  // Of all that say something is new, only the first has it asked before the minute is over.
  for (let i = 0; i < 3; i++) {
    expect(await post({ look: true })).toBe(200);
    await pass(10_000);
  }
  expect(forge.rounds).toBe(3);
  await pass(29_000);
  expect(forge.rounds).toBe(3);
  forge.meets = Effect.void;
  await pass(1_000);
  expect(forge.hook?.repos).toEqual(["a/b", "a/c"]);
  expect(ids()).toEqual(["p1"]);
});

it("holds a request that comes before the first round is through", async () => {
  const { follow, forge, post } = rome();
  forge.then = Effect.sleep("2 seconds");
  await follow(push("a/b"));
  const early = post({ id: "p1" });
  await pass(2_000);
  expect(await early).toBe(200);
});

it("ends when the sign-in is refused, and has waiting requests sent again", async () => {
  const { follow, forge, post, exit, claims } = rome();
  await follow(push("a/b"));
  forge.meets = Effect.andThen(Effect.sleep("1 second"), Effect.fail(new CredentialRejected()));
  await post({ look: true });
  await settle();
  const waiting = post({ id: "p1" });
  await pass(1_000);
  expect(await waiting).toBe(503);
  expect(await exit()).toEqual(Exit.fail(new CredentialRejected()));
  expect(claims.any).toBe(false);
});

it("finishes and saves a round that is interrupted", async () => {
  const { follow, stop, forge, known } = rome();
  forge.then = Effect.sleep("2 seconds");
  await follow(push("a/b"));
  const stopped = stop();
  await settle();
  expect(known()).toBeNull();
  await pass(2_000);
  await stopped;
  expect(known()?.data.secret).toBe(forge.hook?.secret);
});

it("ends everything at the service when nothing is wanted, also without a mailbox", async () => {
  const { follow, forge, world, saves } = rome();
  await follow(push("a/b"));
  world.mailbox = null;
  await follow();
  expect(forge.hook).toBeNull();
  expect(saves).toHaveLength(2);
});

it("says why nothing can arrive without a mailbox, and starts once there is one", async () => {
  const { follow, forge, world, saves, known } = rome();
  world.mailbox = null;
  await follow(push("a/b"));
  await pass(3 * 60_000);
  expect(saves).toEqual([
    {
      events: [],
      syncState: null,
      refused: [
        { source: push("a/b"), message: expect.stringContaining("no relay mailbox") as string },
      ],
    },
  ]);
  world.mailbox = "https://relay.example/h/box.sig";
  await pass(60_000);
  expect(forge.hook?.repos).toEqual(["a/b"]);
  expect(known()?.data.secret).toBe(forge.hook?.secret);
});

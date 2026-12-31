import { createHmac } from "node:crypto";
import { describe, expect, it, rs } from "@rstest/core";
import { Deferred, Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { CredentialRejected } from "../../errors.js";
import { accessOf } from "../../access.js";
import { heldAccount, runSetup, driven, fakeKit } from "../../test-fixtures.js";
import type { SecretRecord } from "../../types.js";
import {
  ADD_TO_SERVER,
  createDiscordAppDescriptor,
  discordAppMessaging,
  makeDiscordAppSetup,
  SERVER_NAMES_TIMEOUT_MS,
  SERVERS_RECHECK_MS,
  SERVERS_REREAD_MS,
  type DiscordAppDescriptorDeps,
} from "./descriptor.js";
import { SPACES_WAIT_MS } from "../../messaging/spaces.js";
import { refusal } from "./errors.js";
import type { DiscordAppCloud } from "./worker.js";
import { describeMessagingAdapter } from "../../../test/messaging-adapter-suite.js";
import type { ChatId } from "@rome-os/app-runtime";

const people = { nameOf: async () => undefined };

function cloud(over: Partial<DiscordAppCloud> = {}): DiscordAppCloud {
  return {
    connect: () => Effect.succeed({ botId: "1", botUsername: "Rome", depositKey: "key-1" }),
    disconnect: () => Effect.void,
    bindings: () => Effect.succeed({ servers: [], users: [] }),
    servers: () => Effect.succeed([]),
    removeServer: () => Effect.succeed({ removed: true, left: true }),
    send: () => Effect.succeed({ id: "9" }),
    typing: () => Effect.void,
    react: () => Effect.void,
    unreact: () => Effect.void,
    installUrl: () => Effect.succeed("https://discord.com/oauth2/authorize"),
    accountLinkUrl: () => Effect.succeed("https://discord.com/oauth2/authorize"),
    removeUser: () => Effect.succeed({ removed: true }),
    openDirect: () => Effect.succeed("8"),
    api: () => Effect.succeed({ status: 200, headers: {}, data: null }),
    get: () => Effect.succeed(null),
    ...over,
  };
}

type Bindings = Effect.Success<ReturnType<DiscordAppCloud["bindings"]>>;
const WALL_STREET: Bindings = {
  servers: [{ serverId: "5", serverName: "Wall Street", createdAt: 1 }],
  users: [],
};

/** A started connection whose Worker answers as `cloud` says. */
function running(options: {
  cloud?: Partial<DiscordAppCloud>;
  depositUrl?: () => Promise<string | null>;
  /** What the connection kept in its private state last time. */
  kept?: SecretRecord;
  onFault?: (fault: unknown) => void;
  clock?: TestClock.TestClock;
}) {
  const { kit, saved, reader } = fakeKit({ kept: options.kept });
  const deps = {
    cloud: cloud(options.cloud),
    depositUrl: options.depositUrl ?? (async () => "https://ingest.test/h/a.b"),
    ...(options.clock ? { clock: options.clock } : {}),
    ...people,
  };
  const messaging = discordAppMessaging(deps);
  const talker = driven(
    messaging.createClient(
      heldAccount({
        material: { depositKey: "key-1", botId: "1", botUsername: "Rome" },
        expiresAt: "never",
      }),
      kit,
    ),
  );
  talker.start(
    () => Promise.resolve(),
    (fault) => options.onFault?.(fault),
  );
  return { talker, reader, saved, messaging };
}

function testClock(): TestClock.TestClock {
  return Effect.runSync(TestClock.make().pipe(Scope.provide(Scope.makeUnsafe())));
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Moves `clock` on by `ms`, letting the talker's work run before and after. */
async function advance(clock: TestClock.TestClock, ms: number): Promise<void> {
  await settled();
  await Effect.runPromise(clock.adjust(ms));
  await settled();
}

describe("Rome's Discord bot connection", () => {
  it("connects with no form, keeping the Worker's key and the bot it answers as", async () => {
    const setup = makeDiscordAppSetup({
      cloud: cloud(),
      depositUrl: async () => "https://ingest.test/h/a.b",
      ...people,
    });
    const grant = await runSetup(setup);
    expect(grant.credential.material).toEqual({
      depositKey: "key-1",
      botId: "1",
      botUsername: "Rome",
    });
    expect(grant.account).toEqual({ id: "1", name: "Rome", displayName: "Rome" });
    expect(grant.noSignIn).toBe(true);
  });

  it("says why it cannot connect yet, in the guardian's words", async () => {
    await expect(
      runSetup(makeDiscordAppSetup({ cloud: cloud(), depositUrl: async () => null, ...people })),
    ).rejects.toThrow("Rome can't receive Discord messages yet");
    const refusing = cloud({
      connect: () => Effect.fail(refusal("discord_unavailable", 503)),
    });
    await expect(
      runSetup(
        makeDiscordAppSetup({
          cloud: refusing,
          depositUrl: async () => "https://ingest.test/h/a.b",
          ...people,
        }),
      ),
    ).rejects.toThrow("Discord is unavailable right now.");
  });

  it("offers no chat rules, and lets go at the Worker on disconnect", async () => {
    const disconnect = rs.fn(() => Effect.void);
    const deps = {
      cloud: cloud({ disconnect }),
      depositUrl: async () => null,
      ...people,
    };
    const descriptor = createDiscordAppDescriptor(deps);
    expect(descriptor).toMatchObject({ connectionKind: "discord_app", label: "Discord" });
    expect(discordAppMessaging(deps).chatRules).toEqual({ offers: [] });
    await Effect.runPromise(
      accessOf(descriptor).revokeAccess!(heldAccount({ material: {}, expiresAt: "never" })),
    );
    expect(disconnect).toHaveBeenCalled();
  });

  it("reads a chat's history through the Worker, and reads a refused Rome as a refused grant", async () => {
    const credential = {
      material: { depositKey: "key-1", botId: "1", botUsername: "Rome" },
      expiresAt: "never" as const,
    };
    const { kit } = fakeKit();
    const refused = driven(
      discordAppMessaging({
        cloud: cloud({
          get: () => Effect.fail(refusal("invalid_token", 401)),
        }),
        depositUrl: async () => null,
        ...people,
      }).createClient(heldAccount(credential), kit),
    );
    await expect(refused.history?.read("4" as never, { limit: 15 })).rejects.toBeInstanceOf(
      CredentialRejected,
    );
    const gone = driven(
      discordAppMessaging({
        cloud: cloud({
          get: () => Effect.fail(refusal("http_404", 404)),
        }),
        depositUrl: async () => null,
        ...people,
      }).createClient(heldAccount(credential), kit),
    );
    await expect(gone.history?.read("4" as never, { limit: 15 })).rejects.toThrow(
      "This Discord account sees no chat 4",
    );
  });

  it("reads its requests from the mailbox, and keeps a key the Worker made anew on start", async () => {
    const { talker, reader, saved, messaging } = running({
      cloud: {
        connect: () => Effect.succeed({ botId: "1", botUsername: "Rome", depositKey: "key-2" }),
      },
    });
    // Typing, by the dashboard's rule, and reactions, through the Worker.
    expect(talker.typing).toBeDefined();
    expect(talker.reactions).toBeDefined();
    // A chat's history, read from Discord.
    expect(talker.history).toBeDefined();
    expect(messaging.features).toEqual(["spaces", "typing", "reactions", "history"]);
    expect(reader()).toBeDefined();
    await settled();
    expect(saved).toEqual([{ depositKey: "key-2", botId: "1", botUsername: "Rome" }]);
    // A frame not signed with the key is not this connection's.
    const unsigned = { body: new Uint8Array(), headers: { "x-rome-discord-signature": "00" } };
    expect(await reader()?.(unsigned)).toBe("not_mine");
    await talker.stop();
    expect(reader()).toBeUndefined();
  });

  it("checks the first request with the key it kept, without waiting for the Worker", async () => {
    const { talker, reader } = running({
      cloud: { connect: () => Effect.never },
      kept: { depositKey: "key-2", botId: "1", botUsername: "Rome" },
    });
    const body = new TextEncoder().encode("{}");
    const signature = createHmac("sha256", "key-2").update(body).digest("hex");
    // Signed with the kept key, so read: the body itself is no deposit.
    expect(await reader()?.({ body, headers: { "x-rome-discord-signature": signature } })).toBe(
      "rejected",
    );
    await talker.stop();
  });

  it("asks nothing of the Worker once it stopped, also when stopped right after starting", async () => {
    const connect = rs.fn(() => Effect.never);
    const bindings = rs.fn(() => Effect.never);
    const { talker } = running({ cloud: { connect, bindings } });
    await talker.stop();
    talker.status?.neededSettings?.();
    await settled();
    expect(connect).not.toHaveBeenCalled();
    expect(bindings).not.toHaveBeenCalled();
  });

  it("ends the request in flight when it stops, and drops its answer", async () => {
    const ended: string[] = [];
    const pending = (name: string) => () =>
      Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => ended.push(name))));
    const connecting = running({ cloud: { connect: pending("connect") } });
    await settled();
    await connecting.talker.stop();
    const reading = running({ cloud: { bindings: pending("bindings") } });
    await settled();
    await reading.talker.stop();
    expect(ended).toEqual(["connect", "bindings"]);
    expect(reading.talker.status?.checking?.()).toBe(false);
  });

  it("reports a refused Rome once on start, also when Connections stops it on hearing so", async () => {
    const faults: unknown[] = [];
    const bindings = rs.fn(() => Effect.never);
    const { talker } = running({
      cloud: { connect: () => Effect.fail(refusal("invalid_token", 401)), bindings },
      onFault: (fault) => {
        faults.push(fault);
        void talker.stop();
      },
    });
    await settled();
    expect(faults).toHaveLength(1);
    expect(faults[0]).toBeInstanceOf(CredentialRejected);
    expect(bindings).not.toHaveBeenCalled();
  });

  it("reads its mailbox after a refusal until Connections stops it", async () => {
    const { talker, reader } = running({
      cloud: { connect: () => Effect.fail(refusal("invalid_token", 401)) },
    });
    await settled();
    expect(reader()).toBeDefined();
    await talker.stop();
    expect(reader()).toBeUndefined();
  });

  it("reads where it is bound also when connecting on start fails", async () => {
    const faults: unknown[] = [];
    for (const options of [
      { cloud: { connect: () => Effect.fail(refusal("discord_unavailable", 503)) } },
      { depositUrl: () => Promise.reject(new Error("no mailbox")) },
    ]) {
      const { talker } = running({ ...options, onFault: (fault) => faults.push(fault) });
      await settled();
      expect(talker.status?.neededSettings?.()).toEqual([ADD_TO_SERVER]);
      await talker.stop();
    }
    expect(faults).toEqual([]);
  });

  it("needs adding to a server while it is bound nowhere, and works once it is in one", async () => {
    const clock = testClock();
    let bound: Bindings = { servers: [], users: [] };
    let down = false;
    const bindings = rs.fn(() =>
      down ? Effect.fail(refusal("discord_unavailable", 503)) : Effect.succeed(bound),
    );
    const { talker } = running({ cloud: { bindings }, clock });
    const recheck = async (expected: unknown) => {
      await advance(clock, SERVERS_RECHECK_MS + 1);
      const before = bindings.mock.calls.length;
      talker.status?.neededSettings?.();
      await settled();
      expect(bindings).toHaveBeenCalledTimes(before + 1);
      expect(talker.status?.neededSettings?.()).toEqual(expected);
    };
    await settled();
    expect(talker.status?.neededSettings?.()).toEqual([ADD_TO_SERVER]);
    // Within the recheck window a status read asks the Worker nothing more.
    expect(bindings).toHaveBeenCalledTimes(1);
    // A person's direct messages are enough to hear something.
    bound = { servers: [], users: [{ userId: "7", createdAt: 1 }] };
    await recheck([]);
    bound = { servers: [], users: [] };
    await recheck([ADD_TO_SERVER]);
    bound = WALL_STREET;
    await recheck([]);
    // The last server removed shows within the recheck, not the reread.
    bound = { servers: [], users: [] };
    await recheck([ADD_TO_SERVER]);
    // A Worker that cannot say keeps the last answer.
    down = true;
    await recheck([ADD_TO_SERVER]);
    await talker.stop();
  });

  it("asks where it is bound again on time, also after a read that failed", async () => {
    const clock = testClock();
    const bindings = rs.fn(() => Effect.die(new Error("unreadable")));
    const { talker } = running({ cloud: { bindings }, clock });
    await advance(clock, 0);
    expect(bindings).toHaveBeenCalledTimes(1);
    await advance(clock, SERVERS_REREAD_MS);
    await advance(clock, SERVERS_REREAD_MS);
    expect(bindings).toHaveBeenCalledTimes(3);
    await talker.stop();
    await advance(clock, SERVERS_REREAD_MS);
    expect(bindings).toHaveBeenCalledTimes(3);
  });

  it("names the servers it is in as Discord shows them, else as the Worker stored them", async () => {
    const bindings = () =>
      Effect.succeed({
        servers: [
          { serverId: "5", serverName: "Old name", createdAt: 1 },
          { serverId: "6", serverName: "Rome Lab", createdAt: 2 },
          { serverId: "7", serverName: "", createdAt: 3 },
        ],
        users: [],
      });
    const named = running({
      cloud: {
        bindings,
        servers: () => Effect.succeed([{ id: "5", name: "Wall Street", icon: null }]),
      },
    });
    expect(named.talker.status?.communities?.()).toEqual([]);
    await settled();
    expect(named.talker.status?.communities?.()).toEqual([
      { id: "5", name: "Wall Street" },
      { id: "6", name: "Rome Lab" },
      { id: "7", name: "7" },
    ]);
    await named.talker.stop();

    const unnamed = running({
      cloud: { bindings, servers: () => Effect.fail(refusal("discord_unavailable", 503)) },
    });
    await settled();
    expect(unnamed.talker.status?.communities?.()[0]).toEqual({ id: "5", name: "Old name" });
    expect(unnamed.talker.status?.neededSettings?.()).toEqual([]);
    await unnamed.talker.stop();
  });

  it("says its spaces are each server, by the name Discord shows, and the direct messages", async () => {
    const { talker } = running({
      cloud: {
        bindings: () =>
          Effect.succeed({
            servers: [
              { serverId: "5", serverName: "Old name", createdAt: 1 },
              { serverId: "6", serverName: "Rome Lab", createdAt: 2 },
            ],
            users: [],
          }),
        servers: () => Effect.succeed([{ id: "5", name: "Wall Street", icon: null }]),
      },
    });
    expect(await talker.spaces!.list()).toEqual([
      { id: "5", name: "Wall Street" },
      { id: "6", name: "Rome Lab" },
      { id: "direct", name: "Direct messages" },
    ]);
    await talker.stop();
  });

  it("says its spaces by the stored names within the wait for one app, while Discord names none", async () => {
    const messaging = discordAppMessaging({
      cloud: cloud({ bindings: () => Effect.succeed(WALL_STREET), servers: () => Effect.never }),
      depositUrl: async () => null,
      ...people,
    });
    const client = messaging.createClient(
      heldAccount({
        material: { depositKey: "key-1", botId: "1", botUsername: "Rome" },
        expiresAt: "never",
      }),
      fakeKit({}).kit,
    );
    const listed = await Effect.runPromise(
      Effect.gen(function* () {
        const asking = yield* Effect.forkChild(client.spaces!.list());
        yield* TestClock.adjust(SPACES_WAIT_MS - 1);
        return asking.pollUnsafe();
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(listed).toEqual(
      Exit.succeed([
        { id: "5", name: "Wall Street" },
        { id: "direct", name: "Direct messages" },
      ]),
    );
  });

  it("cannot say its spaces while the Worker does not answer, and says a refused token is refused", async () => {
    const failing = async (error: ReturnType<typeof refusal>) => {
      const { talker } = running({ cloud: { bindings: () => Effect.fail(error) } });
      const failure = await talker.spaces!.list().catch((error: unknown) => error);
      await talker.stop();
      return failure;
    };
    expect(await failing(refusal("discord_unavailable", 503))).toMatchObject({
      message: expect.stringContaining("unavailable"),
    });
    expect(await failing(refusal("invalid_token", 401))).toBeInstanceOf(CredentialRejected);
  });

  it("settles its status without waiting for Discord to name the servers", async () => {
    const { talker } = running({
      cloud: { bindings: () => Effect.succeed(WALL_STREET), servers: () => Effect.never },
    });
    await settled();
    expect(talker.status?.communities?.()).toEqual([{ id: "5", name: "Wall Street" }]);
    expect(talker.status?.neededSettings?.()).toEqual([]);
    expect(talker.status?.checking?.()).toBe(false);
    await talker.stop();
  });

  it("keeps a name Discord gave while the next lookup is pending, and stops waiting for it in time", async () => {
    const clock = testClock();
    let lookups = 0;
    const { talker } = running({
      cloud: {
        bindings: () => Effect.succeed(WALL_STREET),
        servers: () =>
          ++lookups === 1
            ? Effect.succeed([{ id: "5", name: "Main Street", icon: null }])
            : Effect.never,
      },
      clock,
    });
    await advance(clock, SERVERS_RECHECK_MS + 1);
    expect(talker.status?.communities?.()).toEqual([{ id: "5", name: "Main Street" }]);
    talker.status?.neededSettings?.();
    await settled();
    expect(lookups).toBe(2);
    expect(talker.status?.communities?.()).toEqual([{ id: "5", name: "Main Street" }]);
    await advance(clock, SERVER_NAMES_TIMEOUT_MS);
    expect(talker.status?.communities?.()).toEqual([{ id: "5", name: "Wall Street" }]);
    await talker.stop();
  });

  it("is being checked until the Worker first says where it is bound", async () => {
    const clock = testClock();
    const answer = Deferred.makeUnsafe<Bindings>();
    const { talker } = running({ cloud: { bindings: () => Deferred.await(answer) }, clock });
    expect(talker.status?.checking?.()).toBe(false);
    await settled();
    expect(talker.status?.checking?.()).toBe(true);
    Effect.runSync(Deferred.succeed(answer, { servers: [], users: [] }));
    await settled();
    expect(talker.status?.checking?.()).toBe(false);
    expect(talker.status?.neededSettings?.()).toEqual([ADD_TO_SERVER]);
    await talker.stop();
  });

  it("is being checked as soon as a status read asks again", async () => {
    const clock = testClock();
    const { talker } = running({
      cloud: { bindings: () => Effect.sleep(1).pipe(Effect.as({ servers: [], users: [] })) },
      clock,
    });
    await advance(clock, SERVERS_RECHECK_MS + 2);
    expect(talker.status?.checking?.()).toBe(false);
    talker.status?.neededSettings?.();
    expect(talker.status?.checking?.()).toBe(true);
    await talker.stop();
  });

  it("never faults the grant from a status read the Worker refuses", async () => {
    const faults: unknown[] = [];
    const bindings = rs.fn(() => Effect.fail(refusal("not_enrolled", 401)));
    const { talker } = running({
      cloud: { bindings },
      depositUrl: async () => null,
      onFault: (fault) => faults.push(fault),
    });
    await settled();
    expect(bindings).toHaveBeenCalledTimes(1);
    expect(faults).toEqual([]);
    expect(talker.status?.neededSettings?.()).toEqual([]);
    await talker.stop();
  });
});

describeMessagingAdapter("discord_app", () => {
  const sent: { to: string; text: string }[] = [];
  let id = 0;
  const deps: DiscordAppDescriptorDeps = {
    cloud: cloud({
      send: (input) =>
        Effect.sync(() => {
          sent.push({ to: input.channelId, text: input.content });
          return { id: "9" };
        }),
    }),
    depositUrl: async () => null,
    ...people,
  };
  return {
    descriptor: createDiscordAppDescriptor(deps),
    messaging: discordAppMessaging(deps),
    credential: {
      material: { depositKey: "key-1", botId: "1", botUsername: "Rome" },
      expiresAt: "never",
    },
    account: { id: "1", name: "Rome", handle: "Rome" },
    chatId: "444444444444444444" as ChatId,
    heardIn: { chatId: "444444444444444444", accountId: "222222222222222222" },
    say: (text, { registry, connectionId }) => {
      const deposit = {
        id: `${++id}`,
        channelId: "444444444444444444",
        serverName: "",
        channelName: "Direct message",
        sender: { id: "222222222222222222", username: "ray", globalName: "Ray" },
        content: text,
        ts: "2026-11-20T10:00:00.000Z",
      };
      const body = new TextEncoder().encode(JSON.stringify(deposit));
      const signature = createHmac("sha256", "key-1").update(body).digest("hex");
      return registry.receive(connectionId, {
        headers: { "x-rome-discord-signature": signature },
        body,
      });
    },
    sent: () => sent,
  };
});

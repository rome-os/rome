import { createHmac } from "node:crypto";
import { describe, expect, it, rs } from "@rstest/core";
import { Deferred, Effect, Scope } from "effect";
import { TestClock } from "effect/testing";
import { CredentialRejected } from "../../errors.js";
import { acting, driven } from "../../test-fixtures.js";
import type { MailboxDelivery, MailboxRead, RuntimeKit } from "../../types.js";
import {
  ADD_TO_SERVER,
  createDiscordAppDescriptor,
  makeDiscordAppSetup,
  SERVER_NAMES_TIMEOUT_MS,
  SERVERS_RECHECK_MS,
  SERVERS_REREAD_MS,
} from "./descriptor.js";
import { refusal } from "./errors.js";
import type { DiscordAppCloud } from "./worker.js";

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
    api: () => Effect.succeed({ response: { status: 200, headers: {}, body: null } }),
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
  privateState?: RuntimeKit["privateState"];
  onFault?: (fault: unknown) => void;
  clock?: TestClock.TestClock;
}) {
  const mailbox: { reader?: (request: MailboxDelivery) => Promise<MailboxRead> } = {};
  const kit = {
    connectionId: "conn-1",
    privateState: options.privateState ?? { load: async () => null, save: async () => {} },
    registerMailboxReader: (read: (request: MailboxDelivery) => Promise<MailboxRead>) => {
      mailbox.reader = read;
      return () => {
        mailbox.reader = undefined;
      };
    },
    registerIngress: () => () => {},
  } as unknown as RuntimeKit;
  const descriptor = createDiscordAppDescriptor({
    cloud: cloud(options.cloud),
    depositUrl: options.depositUrl ?? (async () => "https://ingest.test/h/a.b"),
    ...(options.clock ? { clock: options.clock } : {}),
    ...people,
  });
  const talker = driven(
    descriptor.capabilities.talker!.build(
      { material: { depositKey: "key-1", botId: "1", botUsername: "Rome" }, expiresAt: "never" },
      kit,
    ),
  );
  talker.start(
    () => Promise.resolve(),
    (fault) => options.onFault?.(fault),
  );
  return { talker, mailbox, descriptor };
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

const ctx = {
  step: <T>(_label: string, fn: () => Promise<T>) => fn(),
  signal: new AbortController().signal,
} as never;

describe("Rome's Discord bot connection", () => {
  it("connects with no form, keeping the Worker's key and the bot it answers as", async () => {
    const setup = makeDiscordAppSetup({
      cloud: cloud(),
      depositUrl: async () => "https://ingest.test/h/a.b",
      ...people,
    });
    const grant = await setup({} as never, ctx);
    expect(grant.credential.material).toEqual({
      depositKey: "key-1",
      botId: "1",
      botUsername: "Rome",
    });
    expect(grant.profile).toEqual({ botId: "1", botUsername: "Rome" });
  });

  it("says why it cannot connect yet, in the guardian's words", async () => {
    await expect(
      makeDiscordAppSetup({ cloud: cloud(), depositUrl: async () => null, ...people })(
        {} as never,
        ctx,
      ),
    ).rejects.toThrow("Rome can't receive Discord messages yet");
    const refusing = cloud({
      connect: () => Effect.fail(refusal("discord_unavailable", 503)),
    });
    await expect(
      makeDiscordAppSetup({
        cloud: refusing,
        depositUrl: async () => "https://ingest.test/h/a.b",
        ...people,
      })({} as never, ctx),
    ).rejects.toThrow("Discord is unavailable right now.");
  });

  it("answers as the guardian's Concierge with no chat rules, and lets go at the Worker on disconnect", async () => {
    const disconnect = rs.fn(() => Effect.void);
    const descriptor = createDiscordAppDescriptor({
      cloud: cloud({ disconnect }),
      depositUrl: async () => null,
      ...people,
    });
    expect(descriptor).toMatchObject({
      connectionKind: "discord_app",
      label: "Discord",
      link: "own_account",
      startsWithConcierge: true,
      chatRules: { offers: [] },
    });
    expect(descriptor.accountIdOf?.({ botId: "1", botUsername: "Rome" })).toBe("1");
    await Effect.runPromise(descriptor.onDisconnect!({ material: {}, profile: {} }));
    expect(disconnect).toHaveBeenCalled();
  });

  it("acts for the discord CLI through the Worker, and reads a refused Rome as a refused grant", async () => {
    const api = rs.fn(() =>
      Effect.succeed({
        response: { status: 200, headers: {}, body: [{ id: "9", content: "hello" }] },
      }),
    );
    const descriptor = createDiscordAppDescriptor({
      cloud: cloud({ api }),
      depositUrl: async () => null,
      ...people,
    });
    const credential = {
      material: { depositKey: "key-1", botId: "1", botUsername: "Rome" },
      expiresAt: "never" as const,
    };
    const actor = acting(descriptor.capabilities.actor!.build(credential, {} as RuntimeKit));
    expect(actor.operations().map((operation) => operation.name)).toEqual(["discord.api.request"]);
    const input = {
      method: "GET",
      path: "/channels/4/messages",
      query: [],
      headers: {},
      body: null,
      timeoutMs: 5000,
    };
    expect(await actor.invoke({ operation: "discord.api.request", input })).toEqual({
      response: { status: 200, headers: {}, body: [{ id: "9", content: "hello" }] },
    });
    expect(api).toHaveBeenCalledWith(input);
    await expect(actor.invoke({ operation: "other" })).rejects.toThrow("Unknown Discord operation");

    const refused = acting(
      createDiscordAppDescriptor({
        cloud: cloud({
          api: () => Effect.fail(refusal("invalid_token", 401)),
        }),
        depositUrl: async () => null,
        ...people,
      }).capabilities.actor!.build(credential, {} as RuntimeKit),
    );
    await expect(
      refused.invoke({ operation: "discord.api.request", input }),
    ).rejects.toBeInstanceOf(CredentialRejected);
  });

  it("reads a chat's history through the Worker, and reads a refused Rome as a refused grant", async () => {
    const credential = {
      material: { depositKey: "key-1", botId: "1", botUsername: "Rome" },
      expiresAt: "never" as const,
    };
    const kit = { registerIngress: () => () => {} } as unknown as RuntimeKit;
    const refused = driven(
      createDiscordAppDescriptor({
        cloud: cloud({
          get: () => Effect.fail(refusal("invalid_token", 401)),
        }),
        depositUrl: async () => null,
        ...people,
      }).capabilities.talker!.build(credential, kit),
    );
    await expect(refused.history?.read("4" as never, { limit: 15 })).rejects.toBeInstanceOf(
      CredentialRejected,
    );
    const gone = driven(
      createDiscordAppDescriptor({
        cloud: cloud({
          get: () => Effect.fail(refusal("http_404", 404)),
        }),
        depositUrl: async () => null,
        ...people,
      }).capabilities.talker!.build(credential, kit),
    );
    await expect(gone.history?.read("4" as never, { limit: 15 })).rejects.toThrow(
      "This Discord account sees no chat 4",
    );
  });

  it("reads its requests from the mailbox, and keeps a key the Worker made anew on start", async () => {
    const persisted: unknown[] = [];
    const { talker, mailbox, descriptor } = running({
      cloud: {
        connect: () => Effect.succeed({ botId: "1", botUsername: "Rome", depositKey: "key-2" }),
      },
      privateState: {
        load: async () => null,
        save: async (state) => {
          persisted.push(state);
        },
      },
    });
    // Typing, by the dashboard's rule, and reactions, through the Worker.
    expect(talker.typing).toBeDefined();
    expect(talker.reactions).toBeDefined();
    // A chat's history, read from Discord.
    expect(talker.history).toBeDefined();
    expect(descriptor.capabilities.talker?.reads).toBe(true);
    expect(mailbox.reader).toBeDefined();
    await settled();
    expect(persisted).toEqual([{ depositKey: "key-2", botId: "1", botUsername: "Rome" }]);
    // A frame not signed with the key is not this connection's.
    const unsigned = { body: new Uint8Array(), headers: { "x-rome-discord-signature": "00" } };
    expect(await mailbox.reader?.(unsigned)).toBe("not_mine");
    await talker.stop();
    expect(mailbox.reader).toBeUndefined();
  });

  it("checks the first request with the key it kept, without waiting for the Worker", async () => {
    const { talker, mailbox } = running({
      cloud: { connect: () => Effect.never },
      privateState: {
        load: async () => ({ depositKey: "key-2", botId: "1", botUsername: "Rome" }),
        save: async () => {},
      },
    });
    const body = new TextEncoder().encode("{}");
    const signature = createHmac("sha256", "key-2").update(body).digest("hex");
    // Signed with the kept key, so read: the body itself is no deposit.
    expect(
      await mailbox.reader?.({ body, headers: { "x-rome-discord-signature": signature } }),
    ).toBe("rejected");
    await talker.stop();
  });

  it("asks nothing of the Worker once it stopped, also when stopped right after starting", async () => {
    const connect = rs.fn(() => Effect.never);
    const bindings = rs.fn(() => Effect.never);
    const { talker } = running({ cloud: { connect, bindings } });
    await talker.stop();
    talker.neededSettings?.();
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
    expect(reading.talker.checking?.()).toBe(false);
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
    const { talker, mailbox } = running({
      cloud: { connect: () => Effect.fail(refusal("invalid_token", 401)) },
    });
    await settled();
    expect(mailbox.reader).toBeDefined();
    await talker.stop();
    expect(mailbox.reader).toBeUndefined();
  });

  it("reads where it is bound also when connecting on start fails", async () => {
    const faults: unknown[] = [];
    for (const options of [
      { cloud: { connect: () => Effect.fail(refusal("discord_unavailable", 503)) } },
      { depositUrl: () => Promise.reject(new Error("no mailbox")) },
    ]) {
      const { talker } = running({ ...options, onFault: (fault) => faults.push(fault) });
      await settled();
      expect(talker.neededSettings?.()).toEqual([ADD_TO_SERVER]);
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
      talker.neededSettings?.();
      await settled();
      expect(bindings).toHaveBeenCalledTimes(before + 1);
      expect(talker.neededSettings?.()).toEqual(expected);
    };
    await settled();
    expect(talker.neededSettings?.()).toEqual([ADD_TO_SERVER]);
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
    expect(named.talker.communities?.()).toEqual([]);
    await settled();
    expect(named.talker.communities?.()).toEqual([
      { id: "5", name: "Wall Street" },
      { id: "6", name: "Rome Lab" },
      { id: "7", name: "7" },
    ]);
    await named.talker.stop();

    const unnamed = running({
      cloud: { bindings, servers: () => Effect.fail(refusal("discord_unavailable", 503)) },
    });
    await settled();
    expect(unnamed.talker.communities?.()[0]).toEqual({ id: "5", name: "Old name" });
    expect(unnamed.talker.neededSettings?.()).toEqual([]);
    await unnamed.talker.stop();
  });

  it("settles its status without waiting for Discord to name the servers", async () => {
    const { talker } = running({
      cloud: { bindings: () => Effect.succeed(WALL_STREET), servers: () => Effect.never },
    });
    await settled();
    expect(talker.communities?.()).toEqual([{ id: "5", name: "Wall Street" }]);
    expect(talker.neededSettings?.()).toEqual([]);
    expect(talker.checking?.()).toBe(false);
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
    expect(talker.communities?.()).toEqual([{ id: "5", name: "Main Street" }]);
    talker.neededSettings?.();
    await settled();
    expect(lookups).toBe(2);
    expect(talker.communities?.()).toEqual([{ id: "5", name: "Main Street" }]);
    await advance(clock, SERVER_NAMES_TIMEOUT_MS);
    expect(talker.communities?.()).toEqual([{ id: "5", name: "Wall Street" }]);
    await talker.stop();
  });

  it("is being checked until the Worker first says where it is bound", async () => {
    const clock = testClock();
    const answer = Deferred.makeUnsafe<Bindings>();
    const { talker } = running({ cloud: { bindings: () => Deferred.await(answer) }, clock });
    expect(talker.checking?.()).toBe(false);
    await settled();
    expect(talker.checking?.()).toBe(true);
    Effect.runSync(Deferred.succeed(answer, { servers: [], users: [] }));
    await settled();
    expect(talker.checking?.()).toBe(false);
    expect(talker.neededSettings?.()).toEqual([ADD_TO_SERVER]);
    await talker.stop();
  });

  it("is being checked as soon as a status read asks again", async () => {
    const clock = testClock();
    const { talker } = running({
      cloud: { bindings: () => Effect.sleep(1).pipe(Effect.as({ servers: [], users: [] })) },
      clock,
    });
    await advance(clock, SERVERS_RECHECK_MS + 2);
    expect(talker.checking?.()).toBe(false);
    talker.neededSettings?.();
    expect(talker.checking?.()).toBe(true);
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
    expect(talker.neededSettings?.()).toEqual([]);
    await talker.stop();
  });
});

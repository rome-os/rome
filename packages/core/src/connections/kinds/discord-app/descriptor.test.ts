import { createHmac } from "node:crypto";
import { describe, expect, it, rs } from "@rstest/core";
import { CredentialRejected } from "../../errors.js";
import type { MailboxDelivery, MailboxRead, RuntimeKit, Talker } from "../../types.js";
import {
  ADD_TO_SERVER,
  createDiscordAppDescriptor,
  KEY_RETRY_MS,
  makeDiscordAppSetup,
  SERVERS_RECHECK_MS,
} from "./descriptor.js";
import type { DiscordAppCloud } from "./worker.js";
import { DiscordAppRefused } from "./worker.js";

const people = { nameOf: async () => undefined };

function cloud(over: Partial<DiscordAppCloud> = {}): DiscordAppCloud {
  return {
    connect: async () => ({ botId: "1", botUsername: "Rome", depositKey: "key-1" }),
    disconnect: async () => {},
    bindings: async () => ({ servers: [], users: [] }),
    servers: async () => [],
    removeServer: async () => ({ removed: true, left: true }),
    send: async () => ({ id: "9" }),
    typing: async () => {},
    react: async () => {},
    unreact: async () => {},
    installUrl: async () => "https://discord.com/oauth2/authorize",
    accountLinkUrl: async () => "https://discord.com/oauth2/authorize",
    removeUser: async () => ({ removed: true }),
    openDirect: async () => "8",
    api: async () => ({ response: { status: 200, headers: {}, body: null } }),
    get: async () => null,
    ...over,
  };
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
      connect: async () => {
        throw new DiscordAppRefused(
          "discord_unavailable",
          "Discord is unavailable right now.",
          503,
        );
      },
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
    const disconnect = rs.fn(async () => {});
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
    await descriptor.onDisconnect?.(
      { material: {}, profile: {} },
      { signal: new AbortController().signal },
    );
    expect(disconnect).toHaveBeenCalled();
  });

  it("acts for the discord CLI through the Worker, and reads a refused Rome as a refused grant", async () => {
    const api = rs.fn(async () => ({
      response: { status: 200, headers: {}, body: [{ id: "9", content: "hello" }] },
    }));
    const descriptor = createDiscordAppDescriptor({
      cloud: cloud({ api }),
      depositUrl: async () => null,
      ...people,
    });
    const credential = {
      material: { depositKey: "key-1", botId: "1", botUsername: "Rome" },
      expiresAt: "never" as const,
    };
    const actor = descriptor.capabilities.actor!.build(credential, {} as RuntimeKit);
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

    const refused = createDiscordAppDescriptor({
      cloud: cloud({
        api: async () => {
          throw new DiscordAppRefused("invalid_token", "refused", 401);
        },
      }),
      depositUrl: async () => null,
      ...people,
    }).capabilities.actor!.build(credential, {} as RuntimeKit);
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
    const refused = createDiscordAppDescriptor({
      cloud: cloud({
        get: async () => {
          throw new DiscordAppRefused("invalid_token", "refused", 401);
        },
      }),
      depositUrl: async () => null,
      ...people,
    }).capabilities.talker?.build(credential, kit) as Talker;
    await expect(refused.history?.read("4" as never, { limit: 15 })).rejects.toBeInstanceOf(
      CredentialRejected,
    );
    const gone = createDiscordAppDescriptor({
      cloud: cloud({
        get: async () => {
          throw new DiscordAppRefused("http_404", "gone", 404);
        },
      }),
      depositUrl: async () => null,
      ...people,
    }).capabilities.talker?.build(credential, kit) as Talker;
    await expect(gone.history?.read("4" as never, { limit: 15 })).rejects.toThrow(
      "This Discord account sees no chat 4",
    );
  });

  it("reads its requests from the mailbox, and keeps a key the Worker made anew on start", async () => {
    const persisted: unknown[] = [];
    let reader: ((request: MailboxDelivery) => Promise<MailboxRead>) | undefined;
    const kit = {
      connectionId: "conn-1",
      privateState: {
        load: async () => null,
        save: async (state: unknown) => {
          persisted.push(state);
        },
      },
      registerMailboxReader: (read: (request: MailboxDelivery) => Promise<MailboxRead>) => {
        reader = read;
        return () => {
          reader = undefined;
        };
      },
      registerIngress: () => () => {},
    } as unknown as RuntimeKit;
    const descriptor = createDiscordAppDescriptor({
      cloud: cloud({
        connect: async () => ({ botId: "1", botUsername: "Rome", depositKey: "key-2" }),
      }),
      depositUrl: async () => "https://ingest.test/h/a.b",
      ...people,
    });
    const talker = descriptor.capabilities.talker?.build(
      { material: { depositKey: "key-1", botId: "1", botUsername: "Rome" }, expiresAt: "never" },
      kit,
    ) as Talker;
    // Typing, by the dashboard's rule, and reactions, through the Worker.
    expect(talker.typing).toBeDefined();
    expect(talker.reactions).toBeDefined();
    // A chat's history, read from Discord.
    expect(talker.history).toBeDefined();
    expect(descriptor.capabilities.talker?.reads).toBe(true);
    talker.start(
      () => Promise.resolve(),
      () => {},
    );
    expect(reader).toBeDefined();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(persisted).toEqual([{ depositKey: "key-2", botId: "1", botUsername: "Rome" }]);
    // A frame not signed with the key is not this connection's.
    const unsigned = { body: new Uint8Array(), headers: { "x-rome-discord-signature": "00" } };
    expect(await reader?.(unsigned)).toBe("not_mine");
    await talker.stop();
    expect(reader).toBeUndefined();
  });

  it("checks the first request with the key it kept, without waiting for the Worker", async () => {
    let reader: ((request: MailboxDelivery) => Promise<MailboxRead>) | undefined;
    const kit = {
      connectionId: "conn-1",
      privateState: {
        load: async () => ({ depositKey: "key-2", botId: "1", botUsername: "Rome" }),
        save: async () => {},
      },
      registerMailboxReader: (read: (request: MailboxDelivery) => Promise<MailboxRead>) => {
        reader = read;
        return () => {};
      },
      registerIngress: () => () => {},
    } as unknown as RuntimeKit;
    const talker = createDiscordAppDescriptor({
      cloud: cloud({ connect: () => new Promise<never>(() => {}) }),
      depositUrl: async () => "https://ingest.test/h/a.b",
      ...people,
    }).capabilities.talker?.build(
      { material: { depositKey: "key-1", botId: "1", botUsername: "Rome" }, expiresAt: "never" },
      kit,
    ) as Talker;
    talker.start(
      () => Promise.resolve(),
      () => {},
    );
    const body = new TextEncoder().encode("{}");
    const signature = createHmac("sha256", "key-2").update(body).digest("hex");
    if (!reader) throw new Error("no mailbox reader");
    // Signed with the kept key, so read: the body itself is no deposit.
    expect(await reader({ body, headers: { "x-rome-discord-signature": signature } })).toBe(
      "rejected",
    );
    await talker.stop();
  });

  it("keeps a request signed with another key in the mailbox until the Worker has answered", async () => {
    let reader: ((request: MailboxDelivery) => Promise<MailboxRead>) | undefined;
    let answer: (connected: { botId: string; botUsername: string; depositKey: string }) => void =
      () => {};
    const kit = {
      connectionId: "conn-1",
      privateState: {
        load: async () => {
          throw new Error("store unavailable");
        },
        save: async () => {},
      },
      registerMailboxReader: (read: (request: MailboxDelivery) => Promise<MailboxRead>) => {
        reader = read;
        return () => {};
      },
      registerIngress: () => () => {},
    } as unknown as RuntimeKit;
    const talker = createDiscordAppDescriptor({
      cloud: cloud({
        connect: () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      }),
      depositUrl: async () => "https://ingest.test/h/a.b",
      ...people,
    }).capabilities.talker?.build(
      { material: { depositKey: "key-1", botId: "1", botUsername: "Rome" }, expiresAt: "never" },
      kit,
    ) as Talker;
    talker.start(
      () => Promise.resolve(),
      () => {},
    );
    const body = new TextEncoder().encode("{}");
    const signed = (key: string) => ({
      body,
      headers: {
        "x-rome-discord-signature": createHmac("sha256", key).update(body).digest("hex"),
      },
    });
    expect(await reader?.(signed("key-2"))).toBe("not_yet");

    answer({ botId: "1", botUsername: "Rome", depositKey: "key-2" });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(await reader?.(signed("key-2"))).toBe("rejected");
    expect(await reader?.(signed("key-3"))).toBe("not_mine");
    await talker.stop();
  });

  it("asks the Worker again until it says the key, and stops asking once it stops", async () => {
    rs.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let reader: ((request: MailboxDelivery) => Promise<MailboxRead>) | undefined;
      let calls = 0;
      const kit = {
        connectionId: "conn-1",
        privateState: { load: async () => null, save: async () => {} },
        registerMailboxReader: (read: (request: MailboxDelivery) => Promise<MailboxRead>) => {
          reader = read;
          return () => {};
        },
        registerIngress: () => () => {},
      } as unknown as RuntimeKit;
      const talker = createDiscordAppDescriptor({
        cloud: cloud({
          connect: async () => {
            calls += 1;
            if (calls === 1) throw new DiscordAppRefused("http_503", "unavailable", 503);
            return { botId: "1", botUsername: "Rome", depositKey: "key-2" };
          },
        }),
        depositUrl: async () => "https://ingest.test/h/a.b",
        ...people,
      }).capabilities.talker?.build(
        { material: { depositKey: "key-1", botId: "1", botUsername: "Rome" }, expiresAt: "never" },
        kit,
      ) as Talker;
      talker.start(
        () => Promise.resolve(),
        () => {},
      );
      const body = new TextEncoder().encode("{}");
      const signed = {
        body,
        headers: {
          "x-rome-discord-signature": createHmac("sha256", "key-2").update(body).digest("hex"),
        },
      };
      await rs.advanceTimersByTimeAsync(0);
      expect(await reader?.(signed)).toBe("not_yet");

      await rs.advanceTimersByTimeAsync(KEY_RETRY_MS);

      expect(calls).toBe(2);
      expect(await reader?.(signed)).toBe("rejected");
      await talker.stop();
      await rs.advanceTimersByTimeAsync(60 * 60_000);
      expect(calls).toBe(2);
    } finally {
      rs.useRealTimers();
    }
  });

  it("asks nothing of the Worker once it stopped, also when stopped right after starting", async () => {
    const connect = rs.fn(async () => ({ botId: "1", botUsername: "Rome", depositKey: "key-1" }));
    const bindings = rs.fn(async () => ({ servers: [], users: [] }));
    const talker = createDiscordAppDescriptor({
      cloud: cloud({ connect, bindings }),
      depositUrl: async () => "https://ingest.test/h/a.b",
      ...people,
    }).capabilities.talker?.build(
      { material: { depositKey: "key-1", botId: "1", botUsername: "Rome" }, expiresAt: "never" },
      {
        connectionId: "conn-1",
        privateState: { load: async () => null, save: async () => {} },
        registerMailboxReader: () => () => {},
        registerIngress: () => () => {},
      } as unknown as RuntimeKit,
    ) as Talker;
    talker.start(
      () => Promise.resolve(),
      () => {},
    );
    await talker.stop();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(connect).not.toHaveBeenCalled();
    expect(bindings).not.toHaveBeenCalled();
  });

  it("keeps a request checked before the Worker's answer landed, though it lands while reading", async () => {
    let reader: ((request: MailboxDelivery) => Promise<MailboxRead>) | undefined;
    let answer: (connected: { botId: string; botUsername: string; depositKey: string }) => void =
      () => {};
    const talker = createDiscordAppDescriptor({
      cloud: cloud({
        connect: () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      }),
      depositUrl: async () => "https://ingest.test/h/a.b",
      ...people,
    }).capabilities.talker?.build(
      { material: { depositKey: "key-1", botId: "1", botUsername: "Rome" }, expiresAt: "never" },
      {
        connectionId: "conn-1",
        privateState: { load: async () => null, save: async () => {} },
        registerMailboxReader: (read: (request: MailboxDelivery) => Promise<MailboxRead>) => {
          reader = read;
          return () => {};
        },
        registerIngress: () => () => {},
      } as unknown as RuntimeKit,
    ) as Talker;
    talker.start(
      () => Promise.resolve(),
      () => {},
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (!reader) throw new Error("no mailbox reader");
    const body = new TextEncoder().encode("{}");
    const read = reader({
      body,
      headers: {
        "x-rome-discord-signature": createHmac("sha256", "key-2").update(body).digest("hex"),
      },
    });
    answer({ botId: "1", botUsername: "Rome", depositKey: "key-2" });
    expect(await read).toBe("not_yet");
    await talker.stop();
  });

  it("needs adding to a server while it is bound nowhere, and works once it is in one", async () => {
    const kit = {
      connectionId: "conn-1",
      privateState: { load: async () => null, save: async () => {} },
      registerMailboxReader: () => () => {},
      registerIngress: () => () => {},
    } as unknown as RuntimeKit;
    let servers: Array<{ serverId: string; serverName: string; createdAt: number }> = [];
    let users: Array<{ userId: string; createdAt: number }> = [];
    let down = false;
    const bindings = rs.fn(async () => {
      if (down) throw new Error("Worker unreachable");
      return { servers, users };
    });
    const talker = createDiscordAppDescriptor({
      cloud: cloud({ bindings }),
      depositUrl: async () => "https://ingest.test/h/a.b",
      ...people,
    }).capabilities.talker?.build(
      { material: { depositKey: "key-1", botId: "1", botUsername: "Rome" }, expiresAt: "never" },
      kit,
    ) as Talker;
    let now = 1_000_000;
    const clock = rs.spyOn(Date, "now").mockImplementation(() => now);
    const recheck = async (expected: unknown) => {
      now += SERVERS_RECHECK_MS + 1;
      const before = bindings.mock.calls.length;
      talker.neededSettings?.();
      await rs.waitFor(() => expect(bindings.mock.calls.length).toBe(before + 1));
      await rs.waitFor(() => expect(talker.neededSettings?.()).toEqual(expected));
    };
    try {
      talker.start(
        () => Promise.resolve(),
        () => {},
      );
      await rs.waitFor(() => expect(bindings).toHaveBeenCalledTimes(1));
      await rs.waitFor(() => expect(talker.neededSettings?.()).toEqual([ADD_TO_SERVER]));
      // Within the recheck window a status read asks the Worker nothing more.
      expect(bindings).toHaveBeenCalledTimes(1);
      // A person's direct messages are enough to hear something.
      users = [{ userId: "7", createdAt: 1 }];
      await recheck([]);
      users = [];
      servers = [{ serverId: "5", serverName: "Wall Street", createdAt: 1 }];
      await recheck([]);
      // The last server removed shows within the recheck, not the reread.
      servers = [];
      await recheck([ADD_TO_SERVER]);
      // A Worker that cannot say keeps the last answer.
      down = true;
      await recheck([ADD_TO_SERVER]);
    } finally {
      clock.mockRestore();
      await talker.stop();
    }
  });

  it("names the servers it is in as Discord shows them, else as the Worker stored them", async () => {
    const kit = {
      connectionId: "conn-1",
      privateState: { load: async () => null, save: async () => {} },
      registerMailboxReader: () => () => {},
      registerIngress: () => () => {},
    } as unknown as RuntimeKit;
    const talker = createDiscordAppDescriptor({
      cloud: cloud({
        bindings: async () => ({
          servers: [
            { serverId: "5", serverName: "Old name", createdAt: 1 },
            { serverId: "6", serverName: "Rome Lab", createdAt: 2 },
            { serverId: "7", serverName: "", createdAt: 3 },
          ],
          users: [],
        }),
        servers: async () => [{ id: "5", name: "Wall Street", icon: null }],
      }),
      depositUrl: async () => "https://ingest.test/h/a.b",
      ...people,
    }).capabilities.talker?.build(
      { material: { depositKey: "key-1", botId: "1", botUsername: "Rome" }, expiresAt: "never" },
      kit,
    ) as Talker;
    try {
      expect(talker.communities?.()).toEqual([]);
      talker.start(
        () => Promise.resolve(),
        () => {},
      );
      await rs.waitFor(() =>
        expect(talker.communities?.()).toEqual([
          { id: "5", name: "Wall Street" },
          { id: "6", name: "Rome Lab" },
          { id: "7", name: "7" },
        ]),
      );
    } finally {
      await talker.stop();
    }
  });

  it("still names its servers when Discord cannot say", async () => {
    const kit = {
      connectionId: "conn-1",
      privateState: { load: async () => null, save: async () => {} },
      registerMailboxReader: () => () => {},
      registerIngress: () => () => {},
    } as unknown as RuntimeKit;
    const talker = createDiscordAppDescriptor({
      cloud: cloud({
        bindings: async () => ({
          servers: [{ serverId: "5", serverName: "Wall Street", createdAt: 1 }],
          users: [],
        }),
        servers: async () => {
          throw new Error("Discord unreachable");
        },
      }),
      depositUrl: async () => "https://ingest.test/h/a.b",
      ...people,
    }).capabilities.talker?.build(
      { material: { depositKey: "key-1", botId: "1", botUsername: "Rome" }, expiresAt: "never" },
      kit,
    ) as Talker;
    try {
      talker.start(
        () => Promise.resolve(),
        () => {},
      );
      await rs.waitFor(() =>
        expect(talker.communities?.()).toEqual([{ id: "5", name: "Wall Street" }]),
      );
      expect(talker.neededSettings?.()).toEqual([]);
    } finally {
      await talker.stop();
    }
  });

  it("settles its status without waiting for Discord to name the servers", async () => {
    const kit = {
      connectionId: "conn-1",
      privateState: { load: async () => null, save: async () => {} },
      registerMailboxReader: () => () => {},
      registerIngress: () => () => {},
    } as unknown as RuntimeKit;
    let name: (value: Array<{ id: string; name: string; icon: null }>) => void = () => {};
    const talker = createDiscordAppDescriptor({
      cloud: cloud({
        bindings: async () => ({
          servers: [{ serverId: "5", serverName: "Wall Street", createdAt: 1 }],
          users: [],
        }),
        servers: () => new Promise((resolve) => (name = resolve)),
      }),
      depositUrl: async () => "https://ingest.test/h/a.b",
      ...people,
    }).capabilities.talker?.build(
      { material: { depositKey: "key-1", botId: "1", botUsername: "Rome" }, expiresAt: "never" },
      kit,
    ) as Talker;
    try {
      talker.start(
        () => Promise.resolve(),
        () => {},
      );
      await rs.waitFor(() =>
        expect(talker.communities?.()).toEqual([{ id: "5", name: "Wall Street" }]),
      );
      expect(talker.neededSettings?.()).toEqual([]);
      expect(talker.checking?.()).toBe(false);
      name([]);
    } finally {
      await talker.stop();
    }
  });

  it("keeps a name Discord gave while the next lookup is pending", async () => {
    const kit = {
      connectionId: "conn-1",
      privateState: { load: async () => null, save: async () => {} },
      registerMailboxReader: () => () => {},
      registerIngress: () => () => {},
    } as unknown as RuntimeKit;
    let lookups = 0;
    const talker = createDiscordAppDescriptor({
      cloud: cloud({
        bindings: async () => ({
          servers: [{ serverId: "5", serverName: "Old name", createdAt: 1 }],
          users: [],
        }),
        servers: () =>
          ++lookups === 1
            ? Promise.resolve([{ id: "5", name: "Wall Street", icon: null }])
            : new Promise(() => {}),
      }),
      depositUrl: async () => "https://ingest.test/h/a.b",
      ...people,
    }).capabilities.talker?.build(
      { material: { depositKey: "key-1", botId: "1", botUsername: "Rome" }, expiresAt: "never" },
      kit,
    ) as Talker;
    let now = 1_000_000;
    const clock = rs.spyOn(Date, "now").mockImplementation(() => now);
    try {
      talker.start(
        () => Promise.resolve(),
        () => {},
      );
      await rs.waitFor(() =>
        expect(talker.communities?.()).toEqual([{ id: "5", name: "Wall Street" }]),
      );
      now += SERVERS_RECHECK_MS + 1;
      talker.neededSettings?.();
      await rs.waitFor(() => expect(lookups).toBe(2));
      expect(talker.communities?.()).toEqual([{ id: "5", name: "Wall Street" }]);
    } finally {
      clock.mockRestore();
      await talker.stop();
    }
  });

  it("is being checked until the Worker first says where it is bound", async () => {
    const kit = {
      connectionId: "conn-1",
      privateState: { load: async () => null, save: async () => {} },
      registerMailboxReader: () => () => {},
      registerIngress: () => () => {},
    } as unknown as RuntimeKit;
    let answer: (value: { servers: never[]; users: never[] }) => void = () => {};
    const bindings = rs.fn(
      () => new Promise<{ servers: never[]; users: never[] }>((resolve) => (answer = resolve)),
    );
    const talker = createDiscordAppDescriptor({
      cloud: cloud({ bindings }),
      depositUrl: async () => null,
      ...people,
    }).capabilities.talker?.build(
      { material: { depositKey: "key-1", botId: "1", botUsername: "Rome" }, expiresAt: "never" },
      kit,
    ) as Talker;
    expect(talker.checking?.()).toBe(false);
    talker.start(
      () => Promise.resolve(),
      () => {},
    );
    await rs.waitFor(() => expect(bindings).toHaveBeenCalledTimes(1));
    expect(talker.checking?.()).toBe(true);
    answer({ servers: [], users: [] });
    await rs.waitFor(() => expect(talker.checking?.()).toBe(false));
    expect(talker.neededSettings?.()).toEqual([ADD_TO_SERVER]);
    await talker.stop();
  });

  it("never faults the grant from a status read the Worker refuses", async () => {
    const kit = {
      connectionId: "conn-1",
      privateState: { load: async () => null, save: async () => {} },
      registerMailboxReader: () => () => {},
      registerIngress: () => () => {},
    } as unknown as RuntimeKit;
    const faults: unknown[] = [];
    const bindings = rs.fn(async () => {
      throw new DiscordAppRefused("not_enrolled", "This Rome is not enrolled.", 401);
    });
    const talker = createDiscordAppDescriptor({
      cloud: cloud({ bindings }),
      depositUrl: async () => null,
      ...people,
    }).capabilities.talker?.build(
      { material: { depositKey: "key-1", botId: "1", botUsername: "Rome" }, expiresAt: "never" },
      kit,
    ) as Talker;
    talker.start(
      () => Promise.resolve(),
      (fault) => faults.push(fault),
    );
    await rs.waitFor(() => expect(bindings).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(faults).toEqual([]);
    expect(talker.neededSettings?.()).toEqual([]);
    await talker.stop();
  });
});

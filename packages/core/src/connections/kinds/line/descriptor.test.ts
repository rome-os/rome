import { createHmac } from "node:crypto";
import QRCode from "qrcode";
import { describe, expect, it, rs } from "@rstest/core";
import { driven } from "../../test-fixtures.js";
import type { SetupContext, SetupInteraction } from "../../setup/types.js";
import type { MailboxDelivery, MailboxRead } from "../../types.js";
import { Effect, Scope } from "effect";
import { TestClock } from "effect/testing";
import type { LineApi, LineCredentials } from "./api.js";
import { refusal } from "./errors.js";
import {
  WEBHOOK_RECHECK_MS,
  WEBHOOK_REREAD_MS,
  addFriendUrl,
  createLineDescriptor,
  managerPage,
  directChatOf,
  makeLineSetup,
  qrSvg,
} from "./descriptor.js";

const BOT = { userId: "Ubot", basicId: "@rome", displayName: "Rome" };

/** LINE for one id and secret: only "right" is the right secret. */
function fakeApi(credentials: LineCredentials) {
  const unused = () => Effect.die(new Error("not asked in this test"));
  const api: LineApi & { endpoint: string | null; active: boolean; set: string[]; hangs: boolean } =
    {
      endpoint: null as string | null,
      /** Whether Use webhook is on in LINE. */
      active: false,
      /** Every endpoint Rome set, in order. */
      set: [] as string[],
      /** When set, reading the webhook never answers. */
      hangs: false,
      botInfo: () =>
        credentials.channelSecret === "right"
          ? Effect.succeed(BOT)
          : Effect.fail(refusal(400, "/oauth2/v3/token", '{"error":"invalid_client"}')),
      setWebhookEndpoint: (endpoint: string) =>
        Effect.sync(() => {
          api.set.push(endpoint);
          api.endpoint = endpoint;
        }),
      webhookEndpoint: () =>
        Effect.suspend(() =>
          api.hangs
            ? Effect.never
            : Effect.succeed(api.endpoint ? { endpoint: api.endpoint, active: api.active } : null),
        ),
      testWebhook: () => Effect.succeed({ success: true }),
      reply: unused,
      push: unused,
      showLoading: unused,
      content: unused,
    };
  return api;
}
type FakeApi = ReturnType<typeof fakeApi>;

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

function run(
  answers: Record<string, string>[],
  webhookUrl: string | null = "https://relay.test/h/a.b/line",
  options: { hangs?: boolean } = {},
) {
  const cancel = new AbortController();
  const apis: FakeApi[] = [];
  const errors: (string | undefined)[] = [];
  const interact = {
    async prompt(form: { error?: string }) {
      errors.push(form.error);
      const next = answers.shift();
      if (!next) throw new Error("no more answers");
      return next;
    },
  } as unknown as SetupInteraction;
  const ctx = {
    signal: cancel.signal,
    step: (_label: string, fn: (signal: AbortSignal) => Promise<unknown>) => fn(cancel.signal),
  } as unknown as SetupContext;
  const setup = makeLineSetup({
    webhookUrl: async () => webhookUrl,
    apiOf: (credentials) => {
      const api = fakeApi(credentials);
      api.hangs = options.hangs === true;
      apis.push(api);
      return api;
    },
  });
  return { result: setup(interact, ctx), apis, errors, cancel: () => cancel.abort() };
}

describe("LINE setup", () => {
  it("asks again when LINE refuses the id and secret, then points the webhook at the account's path", async () => {
    const { result, apis, errors } = run([
      { channelId: "123", channelSecret: "wrong" },
      { channelId: " 123 ", channelSecret: "right" },
    ]);
    const grant = await result;
    expect(errors).toEqual([undefined, "LINE didn't accept this Channel ID and secret."]);
    expect(apis[1]?.endpoint).toBe("https://relay.test/h/a.b/line/Ubot");
    expect(grant.credential.material).toEqual({
      channelId: "123",
      channelSecret: "right",
      botUserId: "Ubot",
    });
    expect(grant.profile).toEqual({ botUserId: "Ubot", basicId: "@rome", displayName: "Rome" });
  });

  it("says which steps are left once connected", async () => {
    const { result } = run([{ channelId: "123", channelSecret: "right" }]);
    const { summary } = await result;
    expect(summary?.steps).toEqual([
      { text: "Use webhook is on", done: false },
      {
        text: "In Response settings, make sure Greeting message and Auto-response are off",
        link: {
          label: "Response settings",
          url: "https://manager.line.biz/account/@rome/setting/response",
        },
      },
      {
        text: "In Account settings, make sure the account can join group chats",
        link: { label: "Account settings", url: "https://manager.line.biz/account/@rome/setting" },
      },
    ]);
  });

  it("links to the Manager's home for an id LINE would not write into a link", () => {
    expect(managerPage("@rome", "response")).toBe(
      "https://manager.line.biz/account/@rome/setting/response",
    );
    expect(managerPage("@a/../b", "response")).toBe("https://manager.line.biz/");
    expect(managerPage(null, "account")).toBe("https://manager.line.biz/");
    expect(addFriendUrl("@rome")).toBe("https://line.me/R/ti/p/@rome");
    expect(addFriendUrl("rome")).toBeNull();
  });

  it("stops checking the account at once when the setup is cancelled", async () => {
    const { result, cancel } = run([{ channelId: "123", channelSecret: "right" }], undefined, {
      hangs: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    cancel();
    await expect(result).rejects.toBeDefined();
  });

  it("refuses to start while the instance has no public mailbox", async () => {
    await expect(run([], null).result).rejects.toThrow("can't receive LINE messages yet");
  });
});

describe("directChatOf", () => {
  const user = `U${"0123456789abcdef".repeat(2)}`;

  it("takes a LINE user's id as the one-to-one chat with them", () => {
    expect(directChatOf(` ${user} `)).toBe(user);
  });

  it("refuses a group's or room's id, and anything else", () => {
    expect(directChatOf(`C${"0123456789abcdef".repeat(2)}`)).toBeNull();
    expect(directChatOf(`R${"0123456789abcdef".repeat(2)}`)).toBeNull();
    expect(directChatOf("Uabc")).toBeNull();
    expect(directChatOf("")).toBeNull();
  });
});

describe("the LINE kind", () => {
  it("holds one account per Rome, so it offers no other account", () => {
    expect(createLineDescriptor({ webhookUrl: async () => null }).severalAccounts).toBeFalsy();
  });
  it("is finished on the dashboard, whose form asks for the channel's id and secret", () => {
    expect(createLineDescriptor({ webhookUrl: async () => null }).finishesOn).toBe("web");
  });
});

describe("the LINE talker", () => {
  it("reads its account's calls from the mailbox while it runs", async () => {
    const material = { channelId: "123", channelSecret: "right", botUserId: "Ubot" };
    let reader: ((request: MailboxDelivery) => Promise<MailboxRead>) | null = null;
    const talker = driven(
      createLineDescriptor({
        webhookUrl: async () => null,
        apiOf: (credentials) => fakeApi(credentials),
      }).capabilities.talker!.build({ material, expiresAt: "never" }, {
        connectionId: "c1",
        privateState: { load: async () => null, save: async () => {} },
        registerMailboxReader: (read: (request: MailboxDelivery) => Promise<MailboxRead>) => {
          reader = read;
          return () => {
            reader = null;
          };
        },
        registerIngress: () => () => {},
      } as never),
    );
    talker?.start(
      () => {},
      () => {},
    );
    const body = new TextEncoder().encode(
      JSON.stringify({
        destination: "Ubot",
        events: [
          {
            type: "message",
            timestamp: Date.now(),
            source: { type: "group", groupId: "Cgroup" },
            message: { id: "m1", type: "text", text: "hi" },
          },
        ],
      }),
    );
    const sign = (secret: string) => createHmac("sha256", secret).update(body).digest("base64");
    const call = (secret: string) =>
      (reader as unknown as (request: MailboxDelivery) => Promise<MailboxRead>)({
        body,
        headers: { "x-line-signature": sign(secret) },
      });
    const read = await call("right");
    expect(typeof read === "object" && read.messages.map((m) => m.id)).toEqual(["m1"]);
    expect(await call("another-secret")).toBe("not_mine");
    await talker?.stop();
    expect(reader).toBeNull();
  });
});

describe("what a LINE account's page shows besides its status", () => {
  const descriptor = createLineDescriptor({ webhookUrl: async () => null });
  const profile = { botUserId: "Ubot", basicId: "@rome", displayName: "Rome" };

  it("names the settings Rome cannot read, each with its page of the Manager", () => {
    expect(descriptor.settingsToCheck?.(profile).map(({ page, url }) => ({ page, url }))).toEqual([
      {
        page: "Response settings",
        url: "https://manager.line.biz/account/@rome/setting/response",
      },
      { page: "Account settings", url: "https://manager.line.biz/account/@rome/setting" },
    ]);
  });

  it("gives the add-friend link with its QR code, from the stored profile alone", () => {
    expect(descriptor.chatLinkOf?.(profile)).toEqual({
      url: "https://line.me/R/ti/p/@rome",
      qr: expect.stringMatching(/^data:image\/svg\+xml;base64,/),
    });
  });

  it("draws the QR code in the matrix's own orientation, not mirrored", () => {
    const url = "https://line.me/R/ti/p/@rome";
    const svg = Buffer.from(qrSvg(url).split(",")[1] ?? "", "base64").toString();
    const drawn = new Set([...svg.matchAll(/M(\d+) (\d+)/g)].map((m) => `${m[1]},${m[2]}`));
    const { modules } = QRCode.create(url, { errorCorrectionLevel: "M" });
    const expected = new Set<string>();
    for (let row = 0; row < modules.size; row++) {
      for (let col = 0; col < modules.size; col++) {
        if (modules.get(row, col)) expected.add(`${col + 4},${row + 4}`);
      }
    }
    expect(drawn).toEqual(expected);
  });

  it("gives no link for a profile that no longer parses, and links the Manager's home", () => {
    expect(descriptor.chatLinkOf?.({ basicId: 1 })).toBeNull();
    expect(descriptor.settingsToCheck?.({ basicId: 1 })[0]?.url).toBe("https://manager.line.biz/");
  });
});

describe("a running LINE connection", () => {
  it("needs setup while Use webhook is off in LINE, and reads it again from time to time", async () => {
    const clock = testClock();
    const apis: FakeApi[] = [];
    const talker = driven(
      createLineDescriptor({
        clock,
        webhookUrl: async () => "https://relay.test/h/a.b/line",
        apiOf: (credentials) => {
          const api = fakeApi(credentials);
          apis.push(api);
          return api;
        },
      }).capabilities.talker!.build(
        {
          material: { channelId: "123", channelSecret: "right", botUserId: "Ubot" },
          expiresAt: "never",
        },
        {
          connectionId: "c1",
          privateState: { load: async () => null, save: async () => {} },
          registerMailboxReader: () => () => {},
          registerIngress: () => () => {},
        } as never,
      ),
    );
    talker?.start(
      () => {},
      () => {},
    );
    await advance(clock, 0);
    expect(talker?.neededSettings?.()).toEqual([
      {
        id: "line.webhook",
        params: {},
        text: "In Response settings, turn on Webhook",
        page: "Response settings",
        url: "https://manager.line.biz/account/@rome/setting/response",
      },
    ]);

    for (const api of apis) api.active = true;
    await advance(clock, WEBHOOK_REREAD_MS);
    expect(talker?.neededSettings?.()).toEqual([]);
    await talker?.stop();
  });

  it("reads Use webhook again soon after a status read finds it off", async () => {
    const clock = testClock();
    const apis: FakeApi[] = [];
    const talker = driven(
      createLineDescriptor({
        clock,
        webhookUrl: async () => "https://relay.test/h/a.b/line",
        apiOf: (credentials) => {
          const api = fakeApi(credentials);
          apis.push(api);
          return api;
        },
      }).capabilities.talker!.build(
        {
          material: { channelId: "123", channelSecret: "right", botUserId: "Ubot" },
          expiresAt: "never",
        },
        {
          connectionId: "c1",
          privateState: { load: async () => null, save: async () => {} },
          registerMailboxReader: () => () => {},
          registerIngress: () => () => {},
        } as never,
      ),
    );
    talker?.start(
      () => {},
      () => {},
    );
    await advance(clock, 0);
    expect(talker?.neededSettings?.()).toHaveLength(1);

    for (const api of apis) api.active = true;
    await advance(clock, WEBHOOK_RECHECK_MS + 1);
    // The first read after the wait still answers what was known, and asks LINE.
    expect(talker?.neededSettings?.()).toHaveLength(1);
    await advance(clock, 0);
    expect(talker?.neededSettings?.()).toEqual([]);
    await talker?.stop();
  });

  it("moves an account set up on the kind's endpoint to its own path once", async () => {
    const clock = testClock();
    const apis: FakeApi[] = [];
    const talker = driven(
      createLineDescriptor({
        clock,
        webhookUrl: async () => "https://relay.test/h/a.b/line",
        apiOf: (credentials) => {
          const api = fakeApi(credentials);
          // Where a setup from before accounts had their own path pointed it.
          api.endpoint = "https://relay.test/h/a.b/line";
          api.active = true;
          apis.push(api);
          return api;
        },
      }).capabilities.talker!.build(
        {
          material: { channelId: "123", channelSecret: "right", botUserId: "Ubot" },
          expiresAt: "never",
        },
        {
          connectionId: "c1",
          privateState: { load: async () => null, save: async () => {} },
          registerMailboxReader: () => () => {},
          registerIngress: () => () => {},
        } as never,
      ),
    );
    talker?.start(
      () => {},
      () => {},
    );
    await advance(clock, WEBHOOK_REREAD_MS * 2);
    expect(apis.map((api) => api.set)).toEqual([["https://relay.test/h/a.b/line/Ubot"]]);
    await talker?.stop();
  });

  it("leaves an endpoint pointed elsewhere after start until the next start", async () => {
    const clock = testClock();
    const apis: FakeApi[] = [];
    const talker = driven(
      createLineDescriptor({
        clock,
        webhookUrl: async () => "https://relay.test/h/a.b/line",
        apiOf: (credentials) => {
          const api = fakeApi(credentials);
          api.active = true;
          apis.push(api);
          return api;
        },
      }).capabilities.talker!.build(
        {
          material: { channelId: "123", channelSecret: "right", botUserId: "Ubot" },
          expiresAt: "never",
        },
        {
          connectionId: "c1",
          privateState: { load: async () => null, save: async () => {} },
          registerMailboxReader: () => () => {},
          registerIngress: () => () => {},
        } as never,
      ),
    );
    talker?.start(
      () => {},
      () => {},
    );
    await advance(clock, 0);
    // The guardian points the webhook at their own server.
    for (const api of apis) api.endpoint = "https://elsewhere.test/hook";
    await advance(clock, WEBHOOK_REREAD_MS * 2);
    expect(apis.map((api) => api.endpoint)).toEqual(["https://elsewhere.test/hook"]);
    expect(apis.map((api) => api.set)).toEqual([["https://relay.test/h/a.b/line/Ubot"]]);
    await talker?.stop();
  });

  it("keeps reading Use webhook after an answer it could not make sense of", async () => {
    const clock = testClock();
    const apis: FakeApi[] = [];
    let garbled = false;
    const talker = driven(
      createLineDescriptor({
        clock,
        webhookUrl: async () => "https://relay.test/h/a.b/line",
        apiOf: (credentials) => {
          const api = fakeApi(credentials);
          api.endpoint = "https://relay.test/h/a.b/line/Ubot";
          api.active = true;
          const read = api.webhookEndpoint;
          api.webhookEndpoint = () =>
            garbled ? Effect.die(new TypeError("not an answer")) : read();
          apis.push(api);
          return api;
        },
      }).capabilities.talker!.build(
        {
          material: { channelId: "123", channelSecret: "right", botUserId: "Ubot" },
          expiresAt: "never",
        },
        {
          connectionId: "c1",
          privateState: { load: async () => null, save: async () => {} },
          registerMailboxReader: () => () => {},
          registerIngress: () => () => {},
        } as never,
      ),
    );
    talker?.start(
      () => {},
      () => {},
    );
    await advance(clock, 0);
    garbled = true;
    await advance(clock, WEBHOOK_REREAD_MS);
    garbled = false;
    for (const api of apis) api.active = false;
    await advance(clock, WEBHOOK_REREAD_MS);
    expect(talker?.neededSettings?.()).toHaveLength(1);
    await talker?.stop();
  });

  it("keeps going when the mailbox's address cannot be read", async () => {
    const clock = testClock();
    let reads = 0;
    const talker = driven(
      createLineDescriptor({
        clock,
        webhookUrl: async () => {
          reads++;
          throw new Error("settings store unavailable");
        },
        apiOf: (credentials) => fakeApi(credentials),
      }).capabilities.talker!.build(
        {
          material: { channelId: "123", channelSecret: "right", botUserId: "Ubot" },
          expiresAt: "never",
        },
        {
          connectionId: "c1",
          privateState: { load: async () => null, save: async () => {} },
          registerMailboxReader: () => () => {},
          registerIngress: () => () => {},
        } as never,
      ),
    );
    talker?.start(
      () => {},
      () => {},
    );
    await advance(clock, WEBHOOK_REREAD_MS);
    expect(reads).toBe(2);
    expect(talker?.neededSettings?.()).toEqual([]);
    await talker?.stop();
  });
});

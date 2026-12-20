// The registry-native connection management surface.
//
// Black-box through the routes: a real ConnectionRegistry over a drizzle-backed
// ledger, fake descriptors from the shared fixtures, requests through a Hono app
// mounting only this route module. The projection must speak registry
// vocabulary (GrantState / CapabilityStatus) and only ever surface identity
// through the descriptor's reviveProfile hook — raw profile records never cross
// to this generic surface.

import { Hono } from "hono";
import { resetFeatureGates, setGateOverride } from "@rome-os/libs/feature-flags";
import { KIND_GATES } from "../kinds-on-trial.js";
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { DrizzleConnectionsRepository } from "../../connections/repository-db.js";
import { ConnectionRegistry } from "../../connections/registry.js";
import { tokenPaste } from "../../connections/schemes.js";
import {
  makeBotAll,
  makeCustodyGrant,
  makeGatedWatch,
  makePasteTalk,
  makeRenewableAct,
  updateGrant,
} from "../../connections/test-fixtures.js";
import type { Credential, ProfileRecord } from "../../connections/types.js";
import { domainOf } from "../../connections/platform.js";
import { ChannelRecordsRepository } from "../../db/repositories/channel-records.js";
import { ConnectedAccountsRepository } from "../../db/repositories/connected-accounts.js";
import { createIdentity } from "../../identity/identity.js";
import {
  createTestDb,
  grantReaching,
  identityConnectionKindOf,
  testAccountLinkOf,
} from "../../test/helpers.js";
import type { ApiDeps } from "../deps.js";
import { connectionsRoutes } from "./connections.js";
import type { KindEntry } from "@rome/api-types/connection-kinds";
import { SetupManager } from "../../connections/setup/manager.js";
import type { SetupFn } from "../../connections/setup/types.js";

const openDbs: Array<() => void> = [];
function makeLedger(): DrizzleConnectionsRepository {
  const { db, close } = createTestDb();
  openDbs.push(close);
  return new DrizzleConnectionsRepository(db);
}

afterEach(() => {
  while (openDbs.length) openDbs.pop()?.();
});

function makeApp(registry: ConnectionRegistry, overrides: Partial<ApiDeps> = {}): Hono {
  const { db, close } = createTestDb();
  openDbs.push(close);
  return new Hono().route(
    "/",
    connectionsRoutes({
      db,
      connectionRegistry: registry,
      ...overrides,
    } as ApiDeps),
  );
}

const SAME_ORIGIN = { "sec-fetch-site": "same-origin" };

/** The pasteTalk (telegram-like) fixture plus a reviveProfile hook, so the
 *  route's display projection has a service-owned schema to go through. */
function makePasteTalkWithProfile() {
  const fixture = makePasteTalk();
  fixture.descriptor.reviveProfile = (record: ProfileRecord) => ({
    displayName: record.name as string | undefined,
    handle: record.login as string | undefined,
    email: undefined,
    avatarUrl: undefined,
  });
  return fixture;
}

describe("GET /connections", () => {
  it("reports act by the grant for a talker agents act through, connected or not", async () => {
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    const telegram = makePasteTalkWithProfile();
    telegram.descriptor.actsWithGrant = true;
    registry.register(telegram.descriptor);

    const before = await (await makeApp(registry).request("/connections")).json();
    const placeholder = before.connections.find(
      (c: { connectionKind: string }) => c.connectionKind === "fake-telegram",
    );
    expect(placeholder.capabilities.act).toEqual(placeholder.capabilities.chat);

    const tg = await registry.connect("fake-telegram", "Telegram");
    await registry.giveGrant(tg.connectionKind, tg.id, "bot", telegram.validCredential(), {
      name: "Rome Bot",
    });
    const { connections } = await (await makeApp(registry).request("/connections")).json();
    expect(connections[0].capabilities.chat).toEqual({ state: "unlocked" });
    expect(connections[0].capabilities.act).toEqual({ state: "unlocked" });
  });

  it("lists every connection with grants, capabilities, and revived display", async () => {
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    const telegram = makePasteTalkWithProfile();
    const discord = makeBotAll();
    registry.register(telegram.descriptor);
    registry.register(discord.descriptor);

    const tg = await registry.connect("fake-telegram", "Telegram");
    await registry.connect("fake-discord", "Discord");
    await registry.giveGrant(tg.connectionKind, tg.id, "bot", telegram.validCredential(), {
      name: "Rome Bot",
      login: "rome_bot",
    });

    const res = await makeApp(registry).request("/connections");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const { connections } = await res.json();

    // Stable ordering: sorted by service.
    expect(connections.map((c: { service: string }) => c.service)).toEqual([
      "fake-discord",
      "fake-telegram",
    ]);

    const [d, t] = connections;
    expect(t).toEqual({
      id: tg.id,
      connectionKind: "fake-telegram",
      service: "fake-telegram",
      label: "Telegram",
      kindLabel: "fake-telegram",
      state: "working",
      grants: { bot: "authorized" },
      display: {
        bot: { displayName: "Rome Bot", handle: "rome_bot", email: null, avatarUrl: null },
      },
      capabilities: {
        chat: { state: "unlocked" },
        talk: { state: "unlocked" },
        act: { state: "unsupported" },
        watch: { state: "unsupported" },
      },
      connect: null,
      connectsThrough: "setup",
      setups: {},
      channel: null,
      platform: null,
      account: null,
      // The fake bot declares itself a kind whose accounts take an agent,
      // so main answers on it.
      agent: "core:main",
      link: "own_account",
      severalAccounts: false,
      status: { state: "working" },
      chatRules: ["session.reset"],
      chatRuleDefaults: expect.objectContaining({
        activation: { mode: "all", botMessages: "all", whenOthersMentioned: "respond" },
      }),
    });

    // Nothing granted on discord yet: its grant unauthorized, everything
    // locked, and no display (no profile AND no reviveProfile).
    expect(d.label).toBe("Discord");
    expect(d.grants).toEqual({ bot: "unauthorized" });
    expect(d.display).toEqual({ bot: null });
    expect(d.capabilities.chat).toEqual({ state: "needs-auth", missingGrants: ["bot"] });
    expect(d.capabilities.act).toEqual({ state: "needs-auth", missingGrants: ["bot"] });
  });

  it("needs setup while the talker reads a setting missing on the platform, on the list and the connection", async () => {
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    const fixture = makePasteTalkWithProfile();
    const talker = fixture.descriptor.capabilities.talker;
    const setting = {
      id: "fake.webhook",
      params: {},
      text: "Turn on the webhook",
      url: "https://platform.test/settings",
    };
    let missing = [setting];
    registry.register({
      ...fixture.descriptor,
      capabilities: {
        ...fixture.descriptor.capabilities,
        talker: talker && {
          ...talker,
          build: (cred, kit) => ({ ...talker.build(cred, kit), neededSettings: () => missing }),
        },
      },
    });
    const conn = await registry.connect("fake-telegram", "Telegram");
    await registry.giveGrant(conn.connectionKind, conn.id, "bot", fixture.validCredential(), {
      name: "Rome Bot",
      login: "rome_bot",
    });
    const app = makeApp(registry);
    const statusOf = async () => ({
      listed: (await (await app.request("/connections")).json()).connections[0].status,
      shown: (await (await app.request(`/connections/${conn.id}`)).json()).connection.status,
    });

    expect(await statusOf()).toEqual({
      listed: { state: "needs-setup", settings: [setting] },
      shown: { state: "needs-setup", settings: [setting] },
    });
    missing = [];
    expect(await statusOf()).toEqual({
      listed: { state: "working" },
      shown: { state: "working" },
    });
  });

  it("lists the communities the talker last read the account in, on the list and its kind's account", async () => {
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    const fixture = makePasteTalkWithProfile();
    const talker = fixture.descriptor.capabilities.talker;
    let communities = [{ id: "5", name: "Wall Street" }];
    registry.register({
      ...fixture.descriptor,
      capabilities: {
        ...fixture.descriptor.capabilities,
        talker: talker && {
          ...talker,
          build: (cred, kit) => ({ ...talker.build(cred, kit), communities: () => communities }),
        },
      },
    });
    const conn = await registry.connect("fake-telegram", "Telegram");
    await registry.giveGrant(conn.connectionKind, conn.id, "bot", fixture.validCredential(), {
      name: "Rome Bot",
      login: "rome_bot",
    });
    const app = makeApp(registry);
    const read = async () => (await app.request("/connections")).json();
    const accountOf = (body: { kinds: KindEntry[] }) =>
      body.kinds.find((kind) => kind.kind === conn.connectionKind)!.accounts[0]!;

    const listed = await read();
    expect(listed.connections[0].communities).toEqual(communities);
    expect(accountOf(listed)).toMatchObject({ id: conn.id, communities });
    communities = [];
    const none = await read();
    expect(none.connections[0]).not.toHaveProperty("communities");
    expect(accountOf(none)).not.toHaveProperty("communities");
  });

  it("lists the settings Rome cannot read and the chat link the kind reads from the profile, apart from the status", async () => {
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    const fixture = makePasteTalkWithProfile();
    const toCheck = {
      id: "fake.replies",
      params: {},
      text: "In Settings, make sure auto-replies are off",
      page: "Settings",
      url: "https://platform.test/settings",
    };
    const chatLink = { url: "https://platform.test/chat", qr: "data:image/png;base64,AA" };
    registry.register({
      ...fixture.descriptor,
      settingsToCheck: () => [toCheck],
      chatLinkOf: (record) => (record.login === "rome_bot" ? chatLink : null),
    });
    const conn = await registry.connect("fake-telegram", "Telegram");
    await registry.giveGrant(conn.connectionKind, conn.id, "bot", fixture.validCredential(), {
      name: "Rome Bot",
      login: "rome_bot",
    });
    const [listed] = (await (await makeApp(registry).request("/connections")).json()).connections;

    expect(listed.status).toEqual({ state: "working" });
    expect(listed.settingsToCheck).toEqual([toCheck]);
    expect(listed.chatLink).toEqual(chatLink);
  });

  it("shows a degraded grant as broken, with every capability locked", async () => {
    const ledger = makeLedger();
    {
      const setup = new ConnectionRegistry({ repository: ledger });
      const fixture = makeBotAll();
      setup.register(fixture.descriptor);
      const conn = await setup.connect("fake-discord", "Discord");
      await setup.giveGrant(conn.connectionKind, conn.id, "bot", fixture.botCredential());
      await updateGrant(ledger, conn.id, (current) => ({
        ...current,
        state: "degraded",
        degraded: { at: new Date("2026-07-13T00:00:00Z"), reason: "token revoked upstream" },
      }));
    }
    // Fresh registry over the same ledger — the boot-shaped path to a degraded grant.
    const registry = new ConnectionRegistry({ repository: ledger });
    registry.register(makeBotAll().descriptor);
    await registry.load();

    const res = await makeApp(registry).request("/connections");
    const { connections } = await res.json();
    const [d] = connections;

    expect(d.state).toBe("broken");
    expect(d.status).toEqual({ state: "broken", reason: "access-refused" });
    expect(d.grants).toEqual({ bot: "degraded" });
    expect(d.capabilities.chat).toEqual({ state: "needs-auth", missingGrants: ["bot"] });
    expect(d.capabilities.act).toEqual({ state: "needs-auth", missingGrants: ["bot"] });
  });

  it("surfaces needs-subscription for a gated watch with no active subscription", async () => {
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    const gated = makeGatedWatch();
    registry.register(gated.descriptor);
    const conn = await registry.connect("fake-github-watch");
    await registry.giveGrant(conn.connectionKind, conn.id, "user", gated.userCredential());

    const app = makeApp(registry);
    let res = await app.request("/connections");
    let body = await res.json();
    expect(body.connections[0].capabilities.watch).toEqual({ state: "needs-subscription" });

    // The detail view carries the same needs-subscription context.
    const detail = await (await app.request(`/connections/${conn.id}`)).json();
    expect(detail.connection.capabilities.watch).toEqual({ state: "needs-subscription" });

    await registry.setWatchSubscribed(conn.id, true);
    res = await app.request("/connections");
    body = await res.json();
    expect(body.connections[0].capabilities.watch).toEqual({ state: "unlocked" });
  });

  it("lists an offerable placeholder for a registered service with no connection row", async () => {
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    const telegram = makePasteTalkWithProfile();
    const discord = makeBotAll();
    registry.register(telegram.descriptor);
    registry.register(discord.descriptor);
    // Only telegram is connected; discord stays an offerable placeholder.
    const tg = await registry.connect("fake-telegram", "Telegram");

    const res = await makeApp(registry).request("/connections");
    const { connections } = await res.json();

    expect(
      connections.map((c: { service: string; id: string | null }) => [c.service, c.id]),
    ).toEqual([
      ["fake-discord", null],
      ["fake-telegram", tg.id],
    ]);

    const [placeholder] = connections;
    expect(placeholder).toEqual({
      id: null,
      connectionKind: "fake-discord",
      service: "fake-discord",
      label: "fake-discord",
      // The fixture kind declares no display label, so the kind id stands in.
      kindLabel: "fake-discord",
      state: null,
      grants: { bot: "unauthorized" },
      display: { bot: null },
      capabilities: {
        chat: { state: "needs-auth", missingGrants: ["bot"] },
        talk: { state: "needs-auth", missingGrants: ["bot"] },
        act: { state: "needs-auth", missingGrants: ["bot"] },
        watch: { state: "needs-auth", missingGrants: ["bot"] },
      },
      connect: null,
      connectsThrough: "setup",
      setups: {},
      channel: null,
      platform: null,
      account: null,
      link: null,
      severalAccounts: false,
      status: null,
      // A kind that declares no chat rules offers the session reset alone.
      chatRules: ["session.reset"],
      chatRuleDefaults: expect.objectContaining({
        activation: { mode: "all", botMessages: "all", whenOthersMentioned: "respond" },
      }),
    });
  });

  it("lists the chat rules each kind offers, in the dashboard's order, and none for a kind with no chats", async () => {
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    const telegram = makePasteTalkWithProfile();
    telegram.descriptor.chatRules = { offers: ["session.reset", "enabled"] };
    const discord = makeBotAll();
    discord.descriptor.chatRules = { offers: [] };
    delete (discord.descriptor.capabilities as { talker?: unknown }).talker;
    registry.register(telegram.descriptor);
    registry.register(discord.descriptor);

    const res = await makeApp(registry).request("/connections");
    const { connections } = await res.json();

    expect(
      connections.map((c: { connectionKind: string; chatRules: string[] }) => [
        c.connectionKind,
        c.chatRules,
      ]),
    ).toEqual([
      ["fake-discord", []],
      ["fake-telegram", ["enabled", "session.reset"]],
    ]);
    // A kind that fixes nothing runs its group chats on Core's defaults.
    const byKind = new Map(
      connections.map((c: { connectionKind: string; chatRuleDefaults: unknown }) => [
        c.connectionKind,
        c.chatRuleDefaults,
      ]),
    );
    expect(byKind.get("fake-discord")).toBeNull();
    expect(byKind.get("fake-telegram")).toMatchObject({
      enabled: true,
      activation: { mode: "mention", botMessages: "ignore", whenOthersMentioned: "ignore" },
      replies: { placement: "thread" },
      routing: { agentName: null },
    });
  });

  it("offers no placeholder for a deprecated kind, and still lists one already connected", async () => {
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    const telegram = makePasteTalkWithProfile();
    registry.register({ ...telegram.descriptor, deprecated: true, severalAccounts: true });
    registry.register({ ...makeBotAll().descriptor, deprecated: true });
    const tg = await registry.connect("fake-telegram", "Telegram");

    const res = await makeApp(registry).request("/connections");
    const { connections } = await res.json();

    expect(
      connections.map((c: { service: string; id: string | null }) => [c.service, c.id]),
    ).toEqual([["fake-telegram", tg.id]]);
    // Nor another account of it.
    expect(connections[0].severalAccounts).toBe(false);
  });

  it("says what each kind does in the language the request asks for", async () => {
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    const fixture = makePasteTalkWithProfile();
    registry.register({ ...fixture.descriptor, connectionKind: "telegram" });
    const tg = await registry.connect("telegram", "Telegram");
    await registry.giveGrant("telegram", tg.id, "bot", fixture.validCredential(), {
      name: "Rome Bot",
    });
    const guardianSays = (language: string | null) =>
      makeApp(registry, { settingsRepo: { get: async () => language } } as never);
    const telegramOf = async (app: Hono, headers: Record<string, string> = {}) => {
      const { kinds } = await (await app.request("/connections", { headers })).json();
      return kinds.find((k: KindEntry) => k.kind === "telegram") as KindEntry;
    };

    const zh = await telegramOf(guardianSays("en"), { "accept-language": "zh-CN,zh;q=0.9" });
    expect(zh.about?.lines).toEqual(["有人给这个账号发消息时自动回复", "收到新消息时启动任务"]);
    expect(zh.accounts[0]?.about?.lines[0]).toBe("有人给 Rome Bot 发消息时自动回复");

    // No language the request names: the guardian's, then English.
    const tw = await telegramOf(guardianSays("zh-TW"), { "accept-language": "fr" });
    expect(tw.about?.lines[1]).toBe("收到新訊息時啟動任務");
    const en = await telegramOf(guardianSays(null));
    expect(en.about?.lines[0]).toBe("Reply when people message this account");
  });

  it("lists no kind for an unlisted kind, connected or not, and keeps its connection", async () => {
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    const telegram = makePasteTalkWithProfile();
    registry.register({ ...telegram.descriptor, unlisted: true });
    registry.register({ ...makeBotAll().descriptor, unlisted: true });
    const tg = await registry.connect("fake-telegram", "Telegram");

    const { kinds, connections } = await (await makeApp(registry).request("/connections")).json();

    expect(kinds.map((k: { kind: string }) => k.kind)).toEqual([]);
    expect(
      connections.map((c: { service: string; id: string | null }) => [c.service, c.id]),
    ).toEqual([
      ["fake-discord", null],
      ["fake-telegram", tg.id],
    ]);
  });

  it("says a kind Rome Cloud connects cannot be connected on a Rome not linked to it", async () => {
    const prev = process.env.PANTHEON_BASE_ORIGIN;
    const prevDomain = process.env.PANTHEON_DOMAIN;
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    registry.register({ ...makeBotAll().descriptor, needsRomeCloud: true });
    const app = makeApp(registry);
    const kindOf = async () => {
      const { kinds } = await (await app.request("/connections")).json();
      return kinds.find((k: { kind: string }) => k.kind === "fake-discord");
    };
    try {
      delete process.env.PANTHEON_BASE_ORIGIN;
      delete process.env.PANTHEON_DOMAIN;
      expect((await kindOf()).connect).toEqual({
        unavailable: "This Rome is not connected to Rome Cloud, which connects this service.",
      });
      process.env.PANTHEON_BASE_ORIGIN = "https://rome-cloud.example";
      expect((await kindOf()).connect).toEqual({
        start: "/api/connections/fake-discord/start",
      });
    } finally {
      if (prev === undefined) delete process.env.PANTHEON_BASE_ORIGIN;
      else process.env.PANTHEON_BASE_ORIGIN = prev;
      if (prevDomain === undefined) delete process.env.PANTHEON_DOMAIN;
      else process.env.PANTHEON_DOMAIN = prevDomain;
    }
  });

  it("offers OAuth placeholders only for host-enabled providers", async () => {
    const prev = process.env.SHOW_GOOGLE_OAUTH;
    delete process.env.SHOW_GOOGLE_OAUTH;
    try {
      const registry = new ConnectionRegistry({ repository: makeLedger() });
      // Both descriptors register unconditionally (existing accounts must
      // import regardless), but only enabled providers are connect invitations.
      for (const provider of ["github", "google"]) {
        registry.register({
          connectionKind: provider,
          grant: "user",
          auth: tokenPaste({ label: "token", validate: async () => {} }),
          capabilities: {},
        });
      }

      const res = await makeApp(registry).request("/connections");
      const { connections } = await res.json();
      expect(connections.map((c: { service: string }) => c.service)).toEqual(["github"]);
      expect(connections[0].id).toBeNull();
    } finally {
      if (prev !== undefined) process.env.SHOW_GOOGLE_OAUTH = prev;
    }
  });

  it("offers a kind on trial only where its feature gate is on", async () => {
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    registry.register({
      connectionKind: "line",
      grant: "bot",
      auth: tokenPaste({ label: "token", validate: async () => {} }),
      capabilities: {},
    });
    const offered = async () => {
      const { connections } = await (await makeApp(registry).request("/connections")).json();
      return connections.map((c: { service: string }) => c.service);
    };
    try {
      expect(await offered()).toEqual([]);
      setGateOverride(KIND_GATES.line as string, true);
      expect(await offered()).toEqual(["line"]);
    } finally {
      resetFeatureGates();
    }
  });

  it("says a kind connects through a sign-in on the platform or through Rome's setup", async () => {
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    for (const connectionKind of ["github", "telegram"]) {
      registry.register({
        connectionKind,
        grant: "bot",
        auth: tokenPaste({ label: "token", validate: async () => {} }),
        capabilities: {},
      });
    }
    await registry.connect("github", "GitHub");

    const { connections } = await (await makeApp(registry).request("/connections")).json();
    const through = Object.fromEntries(
      connections.map((c: { service: string; connectsThrough: string }) => [
        c.service,
        c.connectsThrough,
      ]),
    );
    expect(through).toEqual({ github: "sign-in", telegram: "setup" });
  });

  it("resolves the Rome Cloud connect hint for OAuth-brokered services", async () => {
    const prev = process.env.PANTHEON_BASE_ORIGIN;
    process.env.PANTHEON_BASE_ORIGIN = "https://rome-cloud.example";
    try {
      const registry = new ConnectionRegistry({ repository: makeLedger() });
      registry.register({
        connectionKind: "github",
        grant: "user",
        auth: tokenPaste({ label: "token", validate: async () => {} }),
        capabilities: {},
      });
      await registry.connect("github", "GitHub");

      const res = await makeApp(registry).request("/connections");
      const { connections } = await res.json();
      expect(connections[0].connect).toEqual({
        url: "/api/oauth/github/start",
        available: true,
        unavailableReason: null,
      });
    } finally {
      if (prev === undefined) delete process.env.PANTHEON_BASE_ORIGIN;
      else process.env.PANTHEON_BASE_ORIGIN = prev;
    }
  });

  it("makes the connect link of a broken OAuth connection a reconnect", async () => {
    const prev = process.env.PANTHEON_BASE_ORIGIN;
    process.env.PANTHEON_BASE_ORIGIN = "https://rome-cloud.example";
    try {
      const ledger = makeLedger();
      const fixture = makeBotAll();
      const descriptor = { ...fixture.descriptor, connectionKind: "github" };
      {
        const setup = new ConnectionRegistry({ repository: ledger });
        setup.register(descriptor);
        const conn = await setup.connect("github", "GitHub");
        await setup.giveGrant(conn.connectionKind, conn.id, "bot", fixture.botCredential());
        await updateGrant(ledger, conn.id, (current) => ({
          ...current,
          state: "degraded",
          degraded: { at: new Date("2026-07-13T00:00:00Z"), reason: "token revoked upstream" },
        }));
      }
      const registry = new ConnectionRegistry({ repository: ledger });
      registry.register(descriptor);
      await registry.load();

      const { connections } = await (await makeApp(registry).request("/connections")).json();

      expect(connections[0].state).toBe("broken");
      expect(connections[0].connect).toEqual({
        url: "/api/oauth/github/start?reconnect=1",
        available: true,
        unavailableReason: null,
      });
    } finally {
      if (prev === undefined) delete process.env.PANTHEON_BASE_ORIGIN;
      else process.env.PANTHEON_BASE_ORIGIN = prev;
    }
  });
});

describe("GET /connections, Rome's GitHub App", () => {
  it("shows the install page and the installations on the github_app connection only", async () => {
    const ledger = makeLedger();
    const fixture = makeBotAll();
    const registry = new ConnectionRegistry({ repository: ledger });
    registry.register({ ...fixture.descriptor, connectionKind: "github_app" });
    registry.register({ ...fixture.descriptor, connectionKind: "github" });
    const conn = await registry.connect("github_app", "GitHub");
    await registry.giveGrant("github_app", conn.id, "bot", fixture.botCredential());
    const asked: boolean[] = [];
    const githubAppInstall = async (connected: boolean) => {
      asked.push(connected);
      return {
        url: "https://github.com/apps/rome-os/installations/new",
        installations: 0,
        accounts: [],
        accountPermissions: ["emails"],
      };
    };

    const res = await makeApp(registry, { githubAppInstall }).request("/connections");
    const { connections } = await res.json();

    const byKind = (kind: string) =>
      connections.find((c: { connectionKind: string }) => c.connectionKind === kind);
    expect(byKind("github_app").install).toEqual({
      url: "https://github.com/apps/rome-os/installations/new",
      installations: 0,
      accounts: [],
      accountPermissions: ["emails"],
    });
    expect(byKind("github").install).toBeUndefined();
    // Asked once, for the working connection.
    expect(asked).toEqual([true]);
    expect(byKind("github_app").status).toEqual({
      state: "needs-setup",
      settings: [
        {
          id: "github-app.install",
          params: {},
          text: "Install Rome's GitHub App on a repository",
          url: "https://github.com/apps/rome-os/installations/new",
        },
      ],
    });
    // A placeholder: nothing connected, so nothing stands.
    expect(byKind("github").status).toBeNull();
  });

  it("needs setup on the list and on the connection while installations have not approved the app's new permissions", async () => {
    const fixture = makeBotAll();
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    registry.register({ ...fixture.descriptor, connectionKind: "github_app" });
    const conn = await registry.connect("github_app", "GitHub");
    await registry.giveGrant("github_app", conn.id, "bot", fixture.botCredential());
    const githubAppInstall = async () => ({
      url: "https://github.com/apps/rome-os/installations/new",
      installations: 3,
      accounts: [
        {
          login: "acme",
          allRepositories: true,
          repositories: null,
          repositoryCount: null,
          organization: true,
          settingsUrl: "https://github.com/organizations/acme/settings/installations/1",
          newPermissions: ["actions"],
        },
        {
          login: "ouou",
          allRepositories: true,
          repositories: null,
          repositoryCount: null,
          organization: false,
          settingsUrl: null,
          newPermissions: ["actions"],
        },
        {
          login: "quiet",
          allRepositories: true,
          repositories: null,
          repositoryCount: null,
          organization: false,
          settingsUrl: null,
          newPermissions: [],
        },
      ],
      accountPermissions: [],
    });

    const app = makeApp(registry, { githubAppInstall });
    const [listed] = (await (await app.request("/connections")).json()).connections;
    const { connection } = await (await app.request(`/connections/${conn.id}`)).json();

    for (const view of [listed, connection]) {
      expect(view.state).toBe("working");
      expect(view.status).toEqual({
        state: "needs-setup",
        settings: [
          {
            id: "github-app.permissions.organization",
            params: { login: "acme" },
            text: "Approve the new permissions for acme",
            url: "https://github.com/organizations/acme/settings/installations/1",
          },
          {
            id: "github-app.permissions.personal",
            params: { login: "ouou" },
            text: "Approve the new permissions for ouou",
            url: null,
          },
        ],
      });
    }
  });

  it("says Rome is still checking while GitHub has not told the installations", async () => {
    const fixture = makeBotAll();
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    registry.register({ ...fixture.descriptor, connectionKind: "github_app" });
    const conn = await registry.connect("github_app", "GitHub");
    await registry.giveGrant("github_app", conn.id, "bot", fixture.botCredential());
    let installations: number | null = null;
    const githubAppInstall = async () => ({
      url: "https://github.com/apps/rome-os/installations/new",
      installations,
      accounts: null,
      accountPermissions: [],
    });
    const app = makeApp(registry, { githubAppInstall });
    const read = async () => (await app.request("/connections")).json();
    const accountOf = (body: { kinds: KindEntry[] }) =>
      body.kinds.find((kind) => kind.kind === "github_app")!.accounts[0]!;

    const unknown = await read();
    expect(unknown.connections[0].checking).toBe(true);
    expect(accountOf(unknown)).toMatchObject({ id: conn.id, checking: true });

    installations = 1;
    const answered = await read();
    expect(answered.connections[0]).not.toHaveProperty("checking");
    expect(accountOf(answered)).not.toHaveProperty("checking");
  });

  it("needs setup on the connection while the app is installed nowhere", async () => {
    const fixture = makeBotAll();
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    registry.register({ ...fixture.descriptor, connectionKind: "github_app" });
    const conn = await registry.connect("github_app", "GitHub");
    await registry.giveGrant("github_app", conn.id, "bot", fixture.botCredential());
    const githubAppInstall = async () => ({
      url: "https://github.com/apps/rome-os/installations/new",
      installations: 0,
      accounts: [],
      accountPermissions: [],
    });

    const res = await makeApp(registry, { githubAppInstall }).request(`/connections/${conn.id}`);
    const { connection } = await res.json();

    expect(connection.status).toEqual({
      state: "needs-setup",
      settings: [
        {
          id: "github-app.install",
          params: {},
          text: "Install Rome's GitHub App on a repository",
          url: "https://github.com/apps/rome-os/installations/new",
        },
      ],
    });
  });
});

describe("GET /connections/:id", () => {
  it("returns the list shape plus per-grant detail, normalized to ISO strings", async () => {
    const registry = new ConnectionRegistry({
      repository: makeLedger(),
      clock: () => new Date("2026-07-13T12:00:00Z"),
    });
    const fixture = makeBotAll();
    registry.register(fixture.descriptor);
    const conn = await registry.connect("fake-discord", "Discord");
    const expiring: Credential = {
      material: { token: "fake-discord-bot-token" },
      expiresAt: new Date("2026-08-01T00:00:00Z"),
    };
    await registry.giveGrant(conn.connectionKind, conn.id, "bot", expiring);

    const res = await makeApp(registry).request(`/connections/${conn.id}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const { connection } = await res.json();

    expect(connection.id).toBe(conn.id);
    expect(connection.grants).toEqual({ bot: "authorized" });
    expect(connection.grantDetails).toEqual({
      bot: {
        grantedAt: "2026-07-13T12:00:00.000Z",
        lastRenewedAt: null,
        degraded: null,
        tokenExpiresAt: "2026-08-01T00:00:00.000Z",
      },
    });
  });

  it("carries the degraded reason in grant detail", async () => {
    const ledger = makeLedger();
    const registry = new ConnectionRegistry({ repository: ledger });
    const fixture = makeBotAll();
    registry.register(fixture.descriptor);
    const conn = await registry.connect("fake-discord", "Discord");
    await registry.giveGrant(conn.connectionKind, conn.id, "bot", fixture.botCredential());
    await updateGrant(ledger, conn.id, (current) => ({
      ...current,
      state: "degraded",
      degraded: { at: new Date("2026-07-13T00:00:00Z"), reason: "token revoked upstream" },
    }));

    const res = await makeApp(registry).request(`/connections/${conn.id}`);
    const { connection } = await res.json();
    expect(connection.grantDetails.bot.degraded).toEqual({
      at: "2026-07-13T00:00:00.000Z",
      reason: "token revoked upstream",
    });
  });

  it("404s an unknown connection id", async () => {
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    const res = await makeApp(registry).request("/connections/nope");
    expect(res.status).toBe(404);
  });
});

describe("DELETE /connections/:id/grants/:name", () => {
  it("revokes the grant, stops its capabilities and ends the connection", async () => {
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    const fixture = makeBotAll();
    registry.register(fixture.descriptor);
    const conn = await registry.connect("fake-discord", "Discord");
    await registry.giveGrant(conn.connectionKind, conn.id, "bot", fixture.botCredential());

    const res = await makeApp(registry).request(`/connections/${conn.id}/grants/bot`, {
      method: "DELETE",
      headers: SAME_ORIGIN,
    });
    expect(res.status).toBe(200);
    expect((await res.json()).connection).toBeNull();
    expect(fixture.talkerFactory.instances[0].state.stopCount).toBe(1);
    expect(registry.find("fake-discord")).toHaveLength(0);
  });

  it("removes an account once it holds no grant, and releases its channel", async () => {
    const { db, close } = createTestDb();
    openDbs.push(close);
    const records = new ChannelRecordsRepository(db, testAccountLinkOf);
    const ledger = new DrizzleConnectionsRepository(db);
    const registry = new ConnectionRegistry({
      repository: ledger,
      onEvent: (tx, event) => {
        if (event.kind === "connected")
          records.claim(tx, event.connection, event.connection.createdAt);
        if (event.kind === "disconnected") records.vacate(tx, event.connection.id);
      },
    });
    const fixture = makePasteTalk();
    registry.register(fixture.descriptor);
    const conn = await registry.connect("fake-telegram");
    await registry.giveGrant(conn.connectionKind, conn.id, "bot", fixture.validCredential());

    const res = await makeApp(registry, { db }).request(`/connections/${conn.id}/grants/bot`, {
      method: "DELETE",
      headers: SAME_ORIGIN,
    });

    expect(res.status).toBe(200);
    expect((await res.json()).connection).toBeNull();
    expect(registry.find("fake-telegram")).toEqual([]);
    expect(await ledger.all()).toEqual([]);
    expect(records.idOf(conn.id)).toBeNull();
  });

  it("answers a second disconnect of the same account as done", async () => {
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    const fixture = makePasteTalk();
    registry.register(fixture.descriptor);
    const conn = await registry.connect("fake-telegram");
    await registry.giveGrant(conn.connectionKind, conn.id, "bot", fixture.validCredential());
    const app = makeApp(registry);
    const disconnect = () =>
      app.request(`/connections/${conn.id}/grants/bot`, { method: "DELETE", headers: SAME_ORIGIN });

    const [first, second] = await Promise.all([disconnect(), disconnect()]);

    expect([first.status, second.status]).toEqual([200, 200]);
    expect((await second.json()).connection).toBeNull();
    expect(registry.find("fake-telegram")).toEqual([]);
  });

  it("ends the connection a committing fix started when that fix reached another bot", async () => {
    let releaseClear: () => void = () => {};
    const clearing = new Promise<void>((resolve) => {
      releaseClear = resolve;
    });
    const pasteBot: SetupFn = async (interact) => {
      const { token, botId } = await interact.prompt({
        fields: [
          { name: "token", label: "Token", secret: true },
          { name: "botId", label: "Bot id", secret: false },
        ],
      });
      return { credential: { material: { token }, expiresAt: "never" }, profile: { botId } };
    };
    const fixture = makePasteTalk();
    let clears = 0;
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    registry.register({
      ...fixture.descriptor,
      auth: { ...fixture.descriptor.auth, setup: pasteBot },
      // The ended connection's custody clears slowly, so the fix is still
      // committing when the disconnect arrives.
      custody: {
        sync: async () => {},
        clear: () => (clears++ === 0 ? clearing : Promise.resolve()),
      },
    });
    const setupManager = new SetupManager({
      registry,
    });
    const conn = await registry.connect("fake-telegram");
    await registry.giveGrant(conn.connectionKind, conn.id, "bot", fixture.validCredential(), {
      botId: "100",
    });
    const fix = await setupManager.start(
      { connectionKind: conn.connectionKind, connectionId: conn.id },
      "bot",
    );
    const fixed = setupManager.provideInput(fix.cid, { token: "t-9", botId: "900" });
    await new Promise((resolve) => setTimeout(resolve, 10));

    const disconnect = makeApp(registry, { setupManager }).request(
      `/connections/${conn.id}/grants/bot`,
      { method: "DELETE", headers: SAME_ORIGIN },
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    releaseClear();

    expect((await disconnect).status).toBe(200);
    expect((await fixed)?.state).toMatchObject({ status: "done", grant: { ended: conn.id } });
    expect(registry.find("fake-telegram")).toEqual([]);
  });

  it("ends a sign-in connection too, which has no Talk", async () => {
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    const fixture = makeRenewableAct();
    registry.register(fixture.descriptor);
    const conn = await registry.connect("fake-github");
    await registry.giveGrant(conn.connectionKind, conn.id, "user", fixture.userCredential());

    const res = await makeApp(registry).request(`/connections/${conn.id}/grants/user`, {
      method: "DELETE",
      headers: SAME_ORIGIN,
    });

    expect(res.status).toBe(200);
    expect((await res.json()).connection).toBeNull();
    expect(registry.find("fake-github")).toHaveLength(0);
  });

  it("404s an unknown grant name and an unknown connection", async () => {
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    registry.register(makeBotAll().descriptor);
    const conn = await registry.connect("fake-discord", "Discord");

    const app = makeApp(registry);
    const unknownGrant = await app.request(`/connections/${conn.id}/grants/nope`, {
      method: "DELETE",
      headers: SAME_ORIGIN,
    });
    expect(unknownGrant.status).toBe(404);

    const unknownConn = await app.request("/connections/nope/grants/user", {
      method: "DELETE",
      headers: SAME_ORIGIN,
    });
    expect(unknownConn.status).toBe(404);
  });

  it("rejects cross-site requests without revoking", async () => {
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    const fixture = makeBotAll();
    registry.register(fixture.descriptor);
    const conn = await registry.connect("fake-discord", "Discord");
    await registry.giveGrant(conn.connectionKind, conn.id, "bot", fixture.botCredential());

    const res = await makeApp(registry).request(`/connections/${conn.id}/grants/bot`, {
      method: "DELETE",
      headers: { "sec-fetch-site": "cross-site" },
    });
    expect(res.status).toBe(403);
    expect(registry.get(conn.id).auth.grants().bot).toBe("authorized");
  });
});

describe("GET /connections accounts", () => {
  const telegram = makePasteTalk();

  it("reports each account's channel, an opaque id of its own", async () => {
    const { db, close } = createTestDb();
    openDbs.push(close);
    const records = new ChannelRecordsRepository(db, testAccountLinkOf);
    const registry = new ConnectionRegistry({
      repository: new DrizzleConnectionsRepository(db),
      onEvent: (tx, event) => {
        if (event.kind === "connected")
          records.claim(tx, event.connection, event.connection.createdAt);
      },
    });
    registry.register({
      ...telegram.descriptor,
      connectionKind: "telegram",
      severalAccounts: true,
    });
    const first = await registry.connect("telegram");
    await registry.giveGrant(first.connectionKind, first.id, "bot", telegram.validCredential());
    const connection = await registry.connectAnother("telegram");
    const app = makeApp(registry, { db });

    const { connections } = await (await app.request("/connections")).json();

    const channelOf = (id: string) =>
      connections.find((each: { id: string }) => each.id === id)?.channel;
    expect(channelOf(first.id)).toBe(records.idOf(first.id));
    expect(channelOf(connection.id)).toBe(records.idOf(connection.id));
    expect(channelOf(first.id)).not.toBe("telegram");
    expect(channelOf(connection.id)).not.toBe(channelOf(first.id));
  });

  it("reports a Lark app's account on the Lark platform", async () => {
    const { db, close } = createTestDb();
    openDbs.push(close);
    const records = new ChannelRecordsRepository(db, testAccountLinkOf);
    const registry = new ConnectionRegistry({
      repository: new DrizzleConnectionsRepository(db),
      onEvent: (tx, event) => {
        if (event.kind !== "connected") return;
        const record = event.connection;
        // As Rome claims it: with the account the connection reached.
        records.claim(
          tx,
          { ...record, domain: domainOf(event.profile), account: event.account },
          record.createdAt,
        );
      },
    });
    registry.register({ ...telegram.descriptor, connectionKind: "feishu", severalAccounts: true });
    const lark = await registry.giveGrant("feishu", undefined, "bot", telegram.validCredential(), {
      domain: "lark",
      botId: "cli_lark",
    });

    const { connections } = await (await makeApp(registry, { db }).request("/connections")).json();

    expect(connections.find((each: { id: string }) => each.id === lark.id)).toMatchObject({
      channel: records.idOf(lark.id),
      platform: "lark",
      account: { platform: "lark", id: "cli_lark" },
      // Its channel knows the account, so it is active.
      accountUnknown: false,
    });
  });

  it("reports each account's agent, which its kind of connection decides", async () => {
    const { db, close } = createTestDb();
    openDbs.push(close);
    const records = new ChannelRecordsRepository(db, testAccountLinkOf);
    const registry = new ConnectionRegistry({
      repository: new DrizzleConnectionsRepository(db),
      onEvent: (tx, event) => {
        if (event.kind === "connected")
          records.claim(tx, event.connection, event.connection.createdAt);
      },
    });
    registry.register({ ...telegram.descriptor, connectionKind: "telegram" });
    registry.register({
      ...telegram.descriptor,
      connectionKind: "concierge_bot",
      startsWithConcierge: true,
    });
    const conn = await registry.connect("telegram");
    const concierge = await registry.connect("concierge_bot");
    const channel = records.idOf(conn.id) as string;

    const { connections } = await (await makeApp(registry, { db }).request("/connections")).json();

    expect(connections.find((each: { id: string }) => each.id === conn.id)).toMatchObject({
      channel,
      agent: "core:main",
    });
    expect(connections.find((each: { id: string }) => each.id === concierge.id)).toMatchObject({
      agent: "core:concierge",
    });
  });

  it("reports no agent for a service that takes no link", async () => {
    const { db, close } = createTestDb();
    openDbs.push(close);
    const records = new ChannelRecordsRepository(db, testAccountLinkOf);
    const registry = new ConnectionRegistry({
      repository: new DrizzleConnectionsRepository(db),
      onEvent: (tx, event) => {
        if (event.kind === "connected")
          records.claim(tx, event.connection, event.connection.createdAt);
      },
    });
    const { link: _takesNone, ...descriptor } = telegram.descriptor;
    registry.register({ ...descriptor, connectionKind: "whatsapp" });
    const conn = await registry.connect("whatsapp");

    const { connections } = await (await makeApp(registry, { db }).request("/connections")).json();

    const listed = connections.find((each: { id: string }) => each.id === conn.id);
    expect(listed.channel).toBe("whatsapp");
    expect("agent" in listed).toBe(false);
    expect(listed.link).toBeNull();
  });
});

describe("GET /connections by account", () => {
  const telegram = makePasteTalk();

  async function setup() {
    const { db, close } = createTestDb();
    openDbs.push(close);
    const registry = new ConnectionRegistry({ repository: new DrizzleConnectionsRepository(db) });
    registry.register({
      ...telegram.descriptor,
      connectionKind: "telegram",
      severalAccounts: true,
      accountIdOf: (profile) => String(profile.id),
    });
    const { link: _takesNone, ...descriptor } = telegram.descriptor;
    registry.register({ ...descriptor, connectionKind: "whatsapp" });
    const first = await registry.giveGrant(
      "telegram",
      undefined,
      "bot",
      telegram.validCredential(),
      {
        id: 41,
      },
    );
    const second = await registry.giveGrant(
      "telegram",
      undefined,
      "bot",
      telegram.validCredential(),
      { id: 42 },
      { another: true },
    );
    const list = async (query = "") => {
      const res = await makeApp(registry, { db }).request(`/connections${query}`);
      return { status: res.status, body: await res.json() };
    };
    return { first, second, list };
  }

  it("reports the account each connection's grant reaches", async () => {
    const { first, list } = await setup();

    const { body } = await list();

    expect(body.connections.find((each: { id: string }) => each.id === first.id).account).toEqual({
      platform: "telegram",
      id: "41",
    });
    expect(
      body.connections.find(
        (each: { connectionKind: string }) => each.connectionKind === "whatsapp",
      ).account,
    ).toBeNull();
  });

  it("finds the connection that reaches an account, and lists no placeholder", async () => {
    const { first, second, list } = await setup();

    const found = await list("?platform=telegram&accountId=42");
    expect(found.body.connections.map((each: { id: string }) => each.id)).toEqual([second.id]);

    const onPlatform = await list("?platform=telegram");
    expect(onPlatform.body.connections.map((each: { id: string }) => each.id).sort()).toEqual(
      [first.id, second.id].sort(),
    );

    expect((await list("?platform=lark&accountId=42")).body.connections).toEqual([]);
  });

  it("refuses an account id without its platform", async () => {
    const { list } = await setup();

    expect((await list("?accountId=42")).status).toBe(400);
  });
});

describe("DELETE /connections/:id", () => {
  it("removes the connection from the list and the ledger", async () => {
    const ledger = makeLedger();
    const registry = new ConnectionRegistry({ repository: ledger });
    const fixture = makePasteTalkWithProfile();
    registry.register(fixture.descriptor);
    const conn = await registry.connect("fake-telegram", "Telegram");
    await registry.giveGrant(conn.connectionKind, conn.id, "bot", fixture.validCredential());

    const app = makeApp(registry);
    const res = await app.request(`/connections/${conn.id}`, {
      method: "DELETE",
      headers: SAME_ORIGIN,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });

    // The row is gone from the ledger; the service remains offerable, so the
    // list now carries a placeholder instead of the connection.
    const list = await (await app.request("/connections")).json();
    expect(list.connections).toHaveLength(1);
    expect(list.connections[0].id).toBeNull();
    expect(list.connections[0].service).toBe("fake-telegram");
    expect(await ledger.all()).toEqual([]);
    // The live talk epoch was torn down with the connection.
    expect(fixture.talkerFactory.instances[0].state.stopCount).toBe(1);
  });

  it("clears the access kept outside the connection, as the page's Disconnect does", async () => {
    // A GitHub token file and `gh` login are such access: a kind with nothing
    // to take back at the platform still clears them.
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    const { descriptor, custody, userCredential } = makeCustodyGrant();
    registry.register(descriptor);
    const conn = await registry.connect("fake-oauth-provider");
    await registry.giveGrant(conn.connectionKind, conn.id, "user", userCredential());
    expect(custody.syncs).toHaveLength(1);

    const res = await makeApp(registry).request(`/connections/${conn.id}`, {
      method: "DELETE",
      headers: SAME_ORIGIN,
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(custody.clears).toBe(1);
    expect(registry.all()).toEqual([]);
  });

  it("takes back a kind's access at the platform, and warns when that failed", async () => {
    const ledger = makeLedger();
    const registry = new ConnectionRegistry({ repository: ledger });
    const fixture = makePasteTalkWithProfile();
    const taken: unknown[] = [];
    registry.register({
      ...fixture.descriptor,
      onDisconnect: async ({ material }) => {
        taken.push(material);
        throw new Error("platform unreachable");
      },
    });
    const conn = await registry.connect("fake-telegram", "Telegram");
    await registry.giveGrant(conn.connectionKind, conn.id, "bot", fixture.validCredential());

    const res = await makeApp(registry).request(`/connections/${conn.id}`, {
      method: "DELETE",
      headers: SAME_ORIGIN,
    });

    expect(res.status).toBe(200);
    expect(taken).toHaveLength(1);
    expect(await res.json()).toEqual({
      ok: true,
      warning:
        "Disconnected in Rome, but the service may still hold Rome's access: platform unreachable. Remove Rome there too.",
    });
    expect(await ledger.all()).toEqual([]);
  });

  it("404s an unknown connection and rejects cross-site requests", async () => {
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    registry.register(makePasteTalk().descriptor);
    const conn = await registry.connect("fake-telegram");

    const app = makeApp(registry);
    const unknown = await app.request("/connections/nope", {
      method: "DELETE",
      headers: SAME_ORIGIN,
    });
    expect(unknown.status).toBe(404);

    const crossSite = await app.request(`/connections/${conn.id}`, {
      method: "DELETE",
      headers: { "sec-fetch-site": "cross-site" },
    });
    expect(crossSite.status).toBe(403);
    expect(registry.all()).toHaveLength(1);
  });
});

describe("the guardian's accounts across a disconnect", () => {
  // Whose an account is says who is who, not what Rome can reach
  // (docs/design/identity.md), so connecting again finds the guardian known.
  it.each([
    "connection",
    "grant",
  ])("keeps the guardian's account when the %s teardown removes Rome's access", async (teardown) => {
    const { db, close } = createTestDb();
    openDbs.push(close);
    const registry = new ConnectionRegistry({ repository: new DrizzleConnectionsRepository(db) });
    const fixture = makeBotAll();
    fixture.descriptor.connectionKind = "discord";
    registry.register(fixture.descriptor);
    const conn = await registry.connect("discord");
    await registry.giveGrant(conn.connectionKind, conn.id, "bot", fixture.botCredential());
    const identity = createIdentity(db);
    const guardian = await identity.createPerson({
      name: "Guardian",
      accounts: [{ platform: "discord", accountId: "theirs" }],
    });
    const suffix = teardown === "connection" ? "" : "/grants/bot";

    const response = await makeApp(registry, { db }).request(`/connections/${conn.id}${suffix}`, {
      method: "DELETE",
      headers: SAME_ORIGIN,
    });

    expect(response.status).toBe(200);
    expect((await identity.personOf({ platform: "discord", accountId: "theirs" }))?.id).toBe(
      guardian.id,
    );
  });
});

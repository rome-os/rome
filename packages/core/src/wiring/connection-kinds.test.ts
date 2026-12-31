import type { MessagingAdapter } from "../connections/messaging/adapter.js";
import { accessOf } from "../connections/access.js";
import { Effect } from "effect";
import { CredentialRejected } from "../connections/errors.js";
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import {
  ACCOUNT_KINDS,
  GUARDIAN_OWN_KINDS,
} from "../../../../rome_apps/dream/src/lib/chat-activity.js";
import { kindAbout } from "@rome/api-types/connection-about";
import { setInstanceTokenInMemory } from "../instance/instance-identity.js";
import { accountLinkOf } from "../chats/connected-accounts/account-links.js";
import { agentOfKindIn } from "../concierge/on-connection.js";
import { BUILTIN_ACCOUNT_LINKS } from "../test/db.js";
import { feishu, type FeishuDescriptorDeps } from "../connections/kinds/feishu/index.js";
import { linkedin, type LinkedInDescriptorDeps } from "../connections/kinds/linkedin/index.js";
import { discordApp } from "../connections/kinds/discord-app/index.js";
import { line, type LineDescriptorDeps } from "../connections/kinds/line/index.js";
import { DEVICE_INTROS } from "../device-abilities/intros.js";
import { isOAuthProvider } from "../connections/oauth/oauth-providers.js";
import { SetupSession } from "../connections/setup/session.js";
import type { SetupFn } from "../connections/setup/types.js";
import type { ConnectionIntro } from "../connections/intro.js";
import { ConnectionRegistry } from "../connections/registry.js";
import type { ConnectionsRepository, StoredConnection } from "../connections/repository.js";
import type { Logger } from "../logger.js";
import type { ConnectionDescriptor, RuntimeKit } from "../connections/types.js";
import { type BuiltinConnectionDeps, registerBuiltinConnections } from "./connection-kinds.js";
import type {
  ChatSettingField,
  ChatSettingsOverrides,
  ChatSettingsSnapshot,
} from "@rome-os/app-runtime";
import {
  asChatSettings,
  CHAT_RULE_NAMES,
  type ChatRuleName,
  type ChatRules,
  chatRuleDefaults,
  chatRulesOf,
  effectiveChatRules,
} from "../chat-settings/rules.js";
import { chatRules, chatSettingsWake, type WakeMessage } from "../participation/wake-gate/index.js";

/**
 * Registers what boot registers: the built-in kinds, then each kind the wiring
 * mounts on its own. A kind that moves to connections/kinds/ joins the list
 * here too, so the checks over every kind keep covering it.
 */
function registerEveryKind(registry: ConnectionRegistry): void {
  registerBuiltinConnections(registry, {
    listAgents: () => [],
    gatewayUrls: {},
    slackApp: {
      api: {},
      cloud: {},
      openMailbox: () => ({ stop() {}, attempts: 4 }),
    },
  } as unknown as BuiltinConnectionDeps);
  const mounted = [
    feishu({ listAgents: () => [] } as unknown as FeishuDescriptorDeps),
    linkedin({} as unknown as LinkedInDescriptorDeps),
    discordApp({} as unknown as Parameters<typeof discordApp>[0]),
  ];
  for (const kind of mounted) {
    if (kind.descriptor) registry.register(kind.descriptor, kind);
  }
}

it("registers a reader of mail for the services that keep mail, and for no other", () => {
  const readers: string[] = [];
  registerEveryKind({
    register: ({ connectionKind }, contracts) => {
      if (contracts?.mailReader) readers.push(connectionKind);
    },
  } as Pick<ConnectionRegistry, "register"> as ConnectionRegistry);
  expect(readers).toEqual(["google", "microsoft"]);
});

describe("kinds whose account is Rome's own", () => {
  it("are the ones nobody signs in to, so every other kind takes several accounts", () => {
    const registered = new Map<string, ConnectionDescriptor>();
    registerEveryKind({
      register: (descriptor: ConnectionDescriptor) =>
        registered.set(descriptor.connectionKind, descriptor),
    } as unknown as ConnectionRegistry);

    const own = [...registered.values()].filter((descriptor) => descriptor.romesOwnAccount);
    expect(own.map((descriptor) => descriptor.connectionKind).sort()).toEqual([
      "agents",
      "discord_app",
      "email",
    ]);
  });
});

describe("kinds Rome Cloud connects", () => {
  afterEach(() => {
    rs.unstubAllEnvs();
  });

  it("are Rome's own apps and accounts, and every service with an OAuth sign-in", () => {
    const needing: string[] = [];
    registerEveryKind({
      register: ({ connectionKind, needsRomeCloud }: ConnectionDescriptor) => {
        if (needsRomeCloud) needing.push(connectionKind);
      },
    } as unknown as ConnectionRegistry);
    expect(needing.sort()).toEqual([
      "agents",
      "discord_app",
      "email",
      "github",
      "github_app",
      "google",
      "microsoft",
      "notion",
      "shopify",
      "slack_app",
    ]);
  });

  it("refuse a setup by themselves on a Rome not linked to it", async () => {
    rs.stubEnv("PANTHEON_BASE_ORIGIN", "");
    rs.stubEnv("PANTHEON_DOMAIN", "");
    const setups = new Map<string, SetupFn | undefined>();
    registerEveryKind({
      register: (descriptor: ConnectionDescriptor) => {
        // An OAuth kind fails where its start route makes the redirect.
        if (descriptor.needsRomeCloud && !isOAuthProvider(descriptor.connectionKind))
          setups.set(descriptor.connectionKind, accessOf(descriptor).requestAccess);
      },
    } as unknown as ConnectionRegistry);

    expect(setups.size).toBeGreaterThan(0);
    for (const [kind, fn] of setups) {
      if (!fn) throw new Error(`${kind} has no setup`);
      const session = new SetupSession({ fn, commit: async () => {} });
      await session.started();
      expect([kind, session.state]).toEqual([
        kind,
        {
          status: "failed",
          reason: "This Rome is not connected to Rome Cloud, which connects this service.",
        },
      ]);
    }
  });
});

// Which kinds only the dashboard finishes is core's answer, so the iOS app
// sends the guardian there without starting a setup it cannot finish. LINE,
// registered only behind its gate, is checked in its own descriptor's test.
describe("kinds finished on the web", () => {
  it("are the ones whose setup only the dashboard shows", () => {
    const registered = new Map<string, ConnectionDescriptor>();
    registerEveryKind({
      register: (descriptor: ConnectionDescriptor) =>
        registered.set(descriptor.connectionKind, descriptor),
    } as unknown as ConnectionRegistry);

    const finishedOn = (where: string) =>
      [...registered.values()]
        .filter((descriptor) => descriptor.finishesOn === where)
        .map((descriptor) => descriptor.connectionKind)
        .sort();
    expect(finishedOn("web")).toEqual([
      "discord",
      "discord_app",
      "feishu",
      "linkedin",
      "telegram",
      "telegram_user",
    ]);
    // A QR code the phone's own app scans, and an install that comes back
    // to a browser signed in to the dashboard.
    expect(finishedOn("computer")).toEqual(["shopify", "whatsapp"]);
  });
});

describe("registerBuiltinConnections", () => {
  afterEach(() => {
    rs.unstubAllGlobals();
    rs.unstubAllEnvs();
    setInstanceTokenInMemory(null);
  });
  it("renews through Rome Cloud only for providers Rome Cloud can refresh", async () => {
    rs.stubEnv("PANTHEON_BASE_ORIGIN", "https://cloud.example.test");
    setInstanceTokenInMemory("romeinst_test-instance-token");
    const fetchMock = rs.fn(async (_url: unknown, init?: RequestInit) => {
      const provider = JSON.parse(init!.body as string).provider;
      return Response.json({
        provider,
        tokens: {
          accessToken: "test-new",
          refreshToken: "test-refresh",
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        },
      });
    });
    rs.stubGlobal("fetch", fetchMock);
    const registered = new Map<string, ConnectionDescriptor>();
    const registry = {
      register: (descriptor: ConnectionDescriptor) =>
        registered.set(descriptor.connectionKind, descriptor),
    } as unknown as ConnectionRegistry;
    registerBuiltinConnections(registry, {
      listAgents: () => [],
      gatewayUrls: {},
    } as unknown as BuiltinConnectionDeps);

    const expired = {
      material: { accessToken: "ya29.old", refreshToken: "1//refresh" },
      expiresAt: new Date(0),
    };
    const renew = (kind: string) =>
      Effect.runPromise(accessOf(registered.get(kind)!).renewAccess(expired, {}));
    await expect(renew("github")).rejects.toBeInstanceOf(CredentialRejected);
    expect(fetchMock).not.toHaveBeenCalled();
    for (const provider of ["google", "shopify"]) {
      await expect(renew(provider)).resolves.toMatchObject({
        material: { accessToken: "test-new", refreshToken: "test-refresh" },
      });
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // Stored Slack bot (`slack_bot`) connections stay in the store after the
  // kind is removed.
  it("boots past a stored Slack bot, skipping it, and still offers Rome's Slack app", async () => {
    const stored = {
      id: "conn-slack-bot",
      connectionKind: "slack_bot",
      label: "Slack bot",
      createdAt: new Date("2026-10-01T00:00:00Z"),
      grant: { state: "unauthorized" },
    } as unknown as StoredConnection;
    const warn = rs.fn();
    const logger = { warn, info() {}, error() {}, debug() {} } as unknown as Logger;
    const registry = new ConnectionRegistry({
      repository: { all: async () => [stored] } as unknown as ConnectionsRepository,
      logger,
    });
    registerEveryKind(registry);

    await registry.load();

    expect(warn).toHaveBeenCalledWith("Skipping connection for unregistered connectionKind", {
      connectionId: "conn-slack-bot",
      connectionKind: "slack_bot",
    });
    expect(registry.all()).toEqual([]);
    expect(registry.registeredKinds()).toContain("slack_app");
    expect(registry.registeredKinds()).not.toContain("slack_bot");
  });

  // A bot takes an agent as its own account and the guardian's signed-in
  // account as a delegate; Dream and the test fixtures keep their own lists of
  // these kinds, so all three must agree.
  it("links an agent to exactly the kinds that take one", () => {
    const registered = everyKind();
    const linkOf = accountLinkOf({
      messagingOf: (kind) => registered.get(kind)?.messaging ?? null,
    });
    const links = Object.fromEntries(
      [...registered.keys()].flatMap((kind) => {
        const link = linkOf(kind);
        return link ? [[kind, link]] : [];
      }),
    );
    expect(links).toEqual({
      feishu: "own_account",
      telegram: "own_account",
      discord: "own_account",
      slack_app: "own_account",
      discord_app: "own_account",
      telegram_user: "delegate",
    });
    expect(links).toEqual(BUILTIN_ACCOUNT_LINKS);
    expect(
      Object.keys(links)
        .filter((kind) => links[kind] === "own_account")
        .sort(),
    ).toEqual([...ACCOUNT_KINDS].sort());
    expect(
      Object.keys(links)
        .filter((kind) => links[kind] === "delegate")
        .sort(),
    ).toEqual([...GUARDIAN_OWN_KINDS].sort());
  });

  it("starts a new account with the Concierge only for Rome's Slack and Discord apps", () => {
    const kinds = everyKind();
    const agentOf = agentOfKindIn({ messagingOf: (kind) => kinds.get(kind)?.messaging ?? null });

    expect([...kinds.keys()].filter((kind) => agentOf(kind) === "core:concierge")).toEqual([
      "slack_app",
      "discord_app",
    ]);
  });

  // A grant names the account it reaches, and every kind with a platform has
  // accounts (docs/design/connections.md).
  it("names the account for every kind", () => {
    const registered = new Map<string, ConnectionDescriptor>();
    const registry = {
      register: (descriptor: ConnectionDescriptor) =>
        registered.set(descriptor.connectionKind, descriptor),
    } as unknown as ConnectionRegistry;

    registerEveryKind(registry);

    const unnamed = [...registered.values()]
      .filter((descriptor) => !descriptor.accountIdOf)
      .map((descriptor) => descriptor.connectionKind);
    expect(unnamed).toEqual([]);
  });
});

// Every kind's page says what it lets the agent do, and core writes it, so
// a kind added without its words shows a bare page on every client.
describe("connection about", () => {
  it("says what every kind lets the agent do", () => {
    const registered = new Map<string, ConnectionDescriptor>();
    const registry = {
      register: (descriptor: ConnectionDescriptor) =>
        registered.set(descriptor.connectionKind, descriptor),
    } as unknown as ConnectionRegistry;

    registerEveryKind(registry);

    const unsaid = [...registered.keys()].filter((kind) => !kindAbout(kind, "en")?.lines.length);
    expect(unsaid).toEqual([]);
  });
});

// ── Chat rules ──────────────────────────────────────────────────────────────
// Core owns the rules; each kind only declares which it offers and fixes the
// values of the rest (docs/domains/chats.md#chat-rule).

/** Every registered kind and its messaging, by its id. */
function everyKind() {
  const registered = new Map<
    string,
    { descriptor: ConnectionDescriptor; messaging?: MessagingAdapter }
  >();
  registerEveryKind({
    register: (descriptor: ConnectionDescriptor, given: { messaging?: MessagingAdapter } = {}) =>
      registered.set(descriptor.connectionKind, { descriptor, messaging: given.messaging }),
  } as unknown as ConnectionRegistry);
  return registered;
}

// Messaging is optional at a registration, so a chat app that leaves it out
// still compiles, and would have no chats.
it("registers every chat app with its messaging", () => {
  const chatApps = [...everyKind()].filter(([, kind]) => kind.messaging).map(([kind]) => kind);
  expect(chatApps.sort()).toEqual([
    "agents",
    "discord",
    "discord_app",
    "email",
    "feishu",
    "linkedin",
    "slack_app",
    "telegram",
    "telegram_user",
    "whatsapp",
  ]);
});

/** The rules each kind offered, and how the wake gate read the others, before
 *  kinds declared their rules: the table in chat-settings/support.ts and
 *  `chatRules` in participation/wake-gate/load.ts as they stood. */
const BEFORE_OFFERED = new Map<string, readonly ChatSettingField[]>([
  [
    "discord",
    [
      "enabled",
      "activation.mode",
      "activation.botMessages",
      "activation.whenOthersMentioned",
      "replies.placement",
      "routing.agentName",
      "session.reset",
    ],
  ],
  [
    "feishu",
    ["enabled", "activation.mode", "replies.placement", "routing.agentName", "session.reset"],
  ],
]);
const BEFORE_CORE: readonly ChatSettingField[] = ["session.reset"];
/** Kinds added after kinds declared their rules, which have no before. */
const DECLARED_FROM_THE_START = new Set(["slack_app", "discord_app"]);
/** Kinds that stopped offering a rule since, each covered by its own test. */
const NARROWED_SINCE = new Set(["email"]);

function beforeOffered(kind: string, place: "direct" | "group"): readonly ChatSettingField[] {
  return place === "direct" ? BEFORE_CORE : (BEFORE_OFFERED.get(kind) ?? BEFORE_CORE);
}

/** The effective settings and wake rules as the old path worked them out: the
 *  stored values over the defaults, then the gate skipping a rule not offered. */
function before(kind: string, place: "direct" | "group", stored: ChatSettingsOverrides) {
  const offered = beforeOffered(kind, place);
  const effective = asChatSettings(effectiveChatRules({ offers: CHAT_RULE_NAMES }, stored));
  const has = (field: ChatSettingField) => offered.includes(field);
  return {
    offered,
    effective,
    wake: {
      enabled: effective.enabled,
      replyRule: has("activation.mode") ? effective.activation.mode : "all",
      botMessages: has("activation.botMessages") ? effective.activation.botMessages : "all",
      whenOthersMentioned: has("activation.whenOthersMentioned")
        ? effective.activation.whenOthersMentioned
        : "respond",
    },
  };
}

/** Every value each rule can be stored as. */
const VALUES: { [R in ChatRuleName]: readonly ChatRules[R][] } = {
  enabled: [true, false],
  "activation.mode": ["mention", "all"],
  "activation.botMessages": ["ignore", "mentions", "all"],
  "activation.whenOthersMentioned": ["ignore", "respond"],
  "replies.placement": ["thread", "inline"],
  "routing.agentName": [null, "helper"],
  "session.reset": [{ mode: "none" }, { mode: "idle", idleMinutes: 30 }],
};

/** `values` as the overrides a guardian's choices store. */
function storedOf(values: Partial<ChatRules>): ChatSettingsOverrides {
  const stored: ChatSettingsOverrides = {};
  for (const [rule, value] of Object.entries(values) as [ChatRuleName, unknown][]) {
    if (rule === "enabled") {
      stored.enabled = value as boolean;
      continue;
    }
    const [group, field] = rule.split(".") as [
      "activation" | "replies" | "routing" | "session",
      string,
    ];
    ((stored as Record<string, Record<string, unknown>>)[group] ??= {})[field] = value;
  }
  return stored;
}

/** Each combination of stored values over `rules`, one rule unset or set to each of its values. */
function storedCombinations(rules: readonly ChatRuleName[]): ChatSettingsOverrides[] {
  let combos: Partial<ChatRules>[] = [{}];
  for (const rule of rules) {
    const next: Partial<ChatRules>[] = [];
    for (const combo of combos) {
      next.push(combo);
      for (const value of VALUES[rule]) next.push({ ...combo, [rule]: value });
    }
    combos = next;
  }
  return combos.map(storedOf);
}

describe("chat rules", () => {
  it("offers no chat rules for the official Slack and Discord apps, so their chats run at the defaults", () => {
    for (const kind of ["slack_app", "discord_app"]) {
      const rules = everyKind().get(kind)?.messaging?.chatRules;
      expect(rules).toEqual({ offers: [] });
      for (const place of ["direct", "group"] as const) {
        expect(chatRulesOf(rules!, place).offers).toEqual([]);
      }
    }
  });

  // An email thread is a direct message, so the Email page showed a group
  // chats' default and an "Add chat" that had nothing to set.
  it("offers no chat rules for email, whose every email still wakes the agent", () => {
    const rules = everyKind().get("email")?.messaging?.chatRules;
    expect(rules?.offers).toEqual([]);
    const stored = storedOf({ "session.reset": { mode: "none" } });
    for (const place of ["direct", "group"] as const) {
      const placed = chatRulesOf(rules!, place);
      expect(placed.offers).toEqual([]);
      const effective = effectiveChatRules(placed, stored);
      // A reset stored before is ignored: the thread starts afresh after a week idle.
      expect(effective["session.reset"]).toEqual(chatRuleDefaults()["session.reset"]);
      expect(chatRules({ effective: asChatSettings(effective) } as ChatSettingsSnapshot)).toEqual(
        expect.objectContaining({
          replyRule: "all",
          botMessages: "all",
          whenOthersMentioned: "respond",
        }),
      );
    }
  });

  it("no kind both offers and fixes a rule, or names one twice", () => {
    for (const { descriptor, messaging } of everyKind().values()) {
      const rules = messaging?.chatRules;
      if (!rules) continue;
      const fixed = Object.keys(rules.fixed ?? {});
      expect({
        kind: descriptor.connectionKind,
        both: rules.offers.filter((r) => fixed.includes(r)),
      }).toEqual({ kind: descriptor.connectionKind, both: [] });
      expect(new Set(rules.offers).size).toBe(rules.offers.length);
    }
  });

  // The kinds that existed before declarations offer what they did, and
  // every chat runs on the same values, for every value a guardian could
  // store through the dashboard or an in-chat command.
  it.each(["direct", "group"] as const)("keeps every kind's %s chats as they were", (place) => {
    for (const { descriptor, messaging } of everyKind().values()) {
      if (!messaging) continue;
      const kind = descriptor.connectionKind;
      if (DECLARED_FROM_THE_START.has(kind) || NARROWED_SINCE.has(kind)) continue;
      const rules = chatRulesOf(messaging.chatRules, place);
      expect({ kind, offers: [...rules.offers].sort() }).toEqual({
        kind,
        offers: [...beforeOffered(kind, place)].sort(),
      });
      for (const stored of storedCombinations(rules.offers)) {
        const old = before(kind, place, stored);
        const effective = asChatSettings(effectiveChatRules(rules, stored));
        const snapshot = { effective } as ChatSettingsSnapshot;
        expect({ kind, stored, wake: chatRules(snapshot) }).toEqual({
          kind,
          stored,
          wake: old.wake,
        });
        // The rules outside the wake gate run on what was stored, where offered.
        for (const rule of rules.offers) {
          expect({ kind, rule, value: effectiveChatRules(rules, stored)[rule] }).toEqual({
            kind,
            rule,
            value: effectiveChatRules({ offers: CHAT_RULE_NAMES }, stored)[rule],
          });
        }
        expect(effective.replies).toEqual(old.effective.replies);
      }
    }
  });
});

/** A rule's conformance case: the value stored for it, the message, and what
 *  the wake gate decides for the guardian, whatever else the kind sets. */
interface RuleCase<R extends ChatRuleName> {
  value: ChatRules[R];
  message?: Pick<WakeMessage, "addressing" | "fromBot" | "mentionsOthers">;
  wake?: "wake" | "quiet";
}

const RULE_CASES: { [R in ChatRuleName]: readonly RuleCase<R>[] } = {
  enabled: [
    { value: false, message: { addressing: "mention" }, wake: "quiet" },
    { value: true, message: { addressing: "mention" }, wake: "wake" },
  ],
  "activation.mode": [
    { value: "mention", message: { addressing: "ambient" }, wake: "quiet" },
    { value: "mention", message: { addressing: "mention" }, wake: "wake" },
    { value: "all", message: { addressing: "ambient" }, wake: "wake" },
  ],
  "activation.botMessages": [
    { value: "ignore", message: { addressing: "mention", fromBot: true }, wake: "quiet" },
    { value: "mentions", message: { addressing: "mention", fromBot: true }, wake: "wake" },
    { value: "mentions", message: { addressing: "ambient", fromBot: true }, wake: "quiet" },
    { value: "all", message: { addressing: "mention", fromBot: true }, wake: "wake" },
  ],
  "activation.whenOthersMentioned": [
    { value: "ignore", message: { addressing: "ambient", mentionsOthers: true }, wake: "quiet" },
    { value: "respond", message: { mentionsOthers: true }, wake: "wake" },
  ],
  "replies.placement": [{ value: "inline" }, { value: "thread" }],
  "routing.agentName": [{ value: "helper" }, { value: null }],
  "session.reset": [{ value: { mode: "none" } }, { value: { mode: "daily", atHour: 4 } }],
};

describe("chat rule conformance", () => {
  // A kind that offers a rule runs it as Core does for every other kind.
  for (const { descriptor, messaging } of everyKind().values()) {
    if (!messaging) continue;
    for (const rule of messaging.chatRules.offers) {
      it(`${descriptor.connectionKind} runs ${rule} as stored`, () => {
        const rules = chatRulesOf(messaging.chatRules, "group");
        for (const c of RULE_CASES[rule] as readonly RuleCase<typeof rule>[]) {
          const stored = storedOf({ [rule]: c.value });
          const effective = effectiveChatRules(rules, stored);
          expect(effective[rule]).toEqual(c.value);
          if (!c.message) continue;
          const gate = chatSettingsWake({
            ...chatRules({ effective: asChatSettings(effective) } as ChatSettingsSnapshot),
            policies: [],
            connectionKindOf: () => descriptor.connectionKind,
          });
          const decision = gate({
            connectionId: "c1",
            chatId: "chat-1",
            channel: descriptor.connectionKind,
            place: "group",
            ...c.message,
          });
          expect({ rule, value: c.value, message: c.message, decision }).toEqual({
            rule,
            value: c.value,
            message: c.message,
            decision: c.wake,
          });
        }
      });
    }
  }
});

describe("chat rule resolution", () => {
  // Older data can hold a value for a rule a kind does not offer, such as a
  // Telegram group's session agent. The chat runs on the default or the
  // kind's fixed value, never on it.
  it("ignores a value stored for a rule the kind does not offer", () => {
    const stored = storedOf({
      enabled: false,
      "activation.mode": "mention",
      "routing.agentName": "helper",
    });
    const telegram = effectiveChatRules(
      { offers: ["session.reset"], fixed: { "activation.mode": "all" } },
      stored,
    );
    expect(telegram).toMatchObject({
      enabled: true,
      "activation.mode": "all",
      "routing.agentName": null,
    });
  });

  it("runs every rule at its default for a kind that offers none, as an official app", () => {
    const stored = storedOf({ enabled: false, "routing.agentName": "helper" });
    expect(effectiveChatRules({ offers: [] }, stored)).toEqual(chatRuleDefaults());
    expect(chatRulesOf({ offers: [] }, "direct").offers).toEqual([]);
  });
});

/**
 * What each example rests on: something Rome does today. An example with no
 * entry here fails, so a new one names its ground before it ships.
 */
const BASIS: Record<string, string> = {
  // Gmail, Outlook
  "stop mail alerts": "core:concierge_unfollow",
  "turn on mail alerts": "core:concierge_follow",
  // GitHub
  "sum up my open PRs": "a task runs gh",
  // A device's capabilities
  "send me a health summary every morning at 9":
    "chat_start with a schedule; the task runs core:personal_data_query",
};

/** Every kind boot registers, as its descriptor declares it. */
function everyDescriptor(): ConnectionDescriptor[] {
  const descriptors: ConnectionDescriptor[] = [];
  registerEveryKind({
    register: (descriptor: ConnectionDescriptor) => descriptors.push(descriptor),
  } as unknown as ConnectionRegistry);
  return descriptors;
}

describe("what Rome says once an account is connected", () => {
  const descriptors = everyDescriptor();
  const intros: [string, ConnectionIntro][] = [
    ...descriptors.flatMap(({ connectionKind: kind, intro, autoFollow }) =>
      [intro, autoFollow?.intro, autoFollow?.failed]
        .filter((words) => words !== undefined)
        .map((words): [string, ConnectionIntro] => [kind, words]),
    ),
    ...Object.entries(DEVICE_INTROS),
  ];

  it("is said for these kinds alone", () => {
    expect([...new Set(intros.map(([kind]) => kind))].sort()).toEqual([
      "apple_calendar",
      "apple_health",
      "github",
      "github_app",
      "google",
      "microsoft",
    ]);
    expect(
      descriptors.filter((d) => d.autoFollow).map((d) => [d.connectionKind, d.autoFollow?.kinds]),
    ).toEqual([
      ["google", { new_mail: true }],
      ["microsoft", { new_mail: true }],
    ]);
  });

  it("is in English and Simplified Chinese, with at most one example", () => {
    for (const [kind, words] of intros) {
      expect({ kind, languages: Object.keys(words).sort() }).toEqual({
        kind,
        languages: ["en", "zh-CN"],
      });
      expect((words.en.match(/"[^"]+"/g) ?? []).length).toBeLessThanOrEqual(1);
      expect((words["zh-CN"]?.match(/「[^」]+」/g) ?? []).length).toBeLessThanOrEqual(1);
    }
  });

  it("names, for every example, what Rome does today that it rests on", () => {
    const examples = new Set(
      intros.flatMap(([, words]) => [...words.en.matchAll(/"([^"]+)"/g)].map((m) => m[1] ?? "")),
    );
    expect([...examples].sort()).toEqual(Object.keys(BASIS).sort());
  });
});

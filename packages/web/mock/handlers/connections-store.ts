import { http, HttpResponse } from "msw";
import type { ApiConnection, Capability, Kind } from "@/lib/connections-api";
import { composioKindEntries, composioServices } from "@rome/api-types/connection-kind-entries";
import { aboutLanguageFromHeader, withAbout } from "@rome/api-types/connection-about";
import { kindsOf } from "@/test/kinds";
import { accounts as composioAccounts, catalog as composioCatalog } from "./connector";
import { KIND_LABELS } from "@/test/kind-labels";
import type { AddServiceRequest } from "@rome/api-types/connection-kinds";
import { MAIN_AGENT_ID } from "@rome/api-types/account-agents";
import {
  asChatSettings,
  chatRuleDefaults,
  DISCORD_CHAT_RULES,
  EMAIL_CHAT_RULES,
  effectiveChatRules,
  FEISHU_CHAT_RULES,
  type KindChatRules,
  SESSION_RESET_ONLY_CHAT_RULES,
} from "@rome/api-types/chat-rules";
import type { ChatSettings } from "@rome/api-types/chat-settings";

// What each kind of connection offers: the declarations core runs on.
const CHAT_RULES: Record<string, KindChatRules> = {
  discord: DISCORD_CHAT_RULES,
  feishu: FEISHU_CHAT_RULES,
  telegram: SESSION_RESET_ONLY_CHAT_RULES,
  email: EMAIL_CHAT_RULES,
  whatsapp: SESSION_RESET_ONLY_CHAT_RULES,
  linkedin: SESSION_RESET_ONLY_CHAT_RULES,
};

/** The values a chat runs on where nobody set one and no kind fixed one. */
export const CHAT_RULE_DEFAULTS: ChatSettings = asChatSettings(chatRuleDefaults());

/** What a group chat of the kind `connectionKind` runs on where nobody set
 *  a value, worked out as core works it out. */
export function chatRuleDefaultsOf(connectionKind: string): ChatSettings {
  const kind = CHAT_RULES[connectionKind] ?? SESSION_RESET_ONLY_CHAT_RULES;
  return asChatSettings(effectiveChatRules(kind, {}));
}

/** A kind's connection fields for its chat rules: what it offers, and what
 *  its group chats run on where nobody set a value. */
function chatRuleFields(
  kind: KindChatRules | undefined,
): Pick<ApiConnection, "chatRules" | "chatRuleDefaults"> {
  if (!kind) return { chatRules: [], chatRuleDefaults: null };
  return {
    chatRules: [...kind.offers],
    chatRuleDefaults: asChatSettings(effectiveChatRules(kind, {})),
  };
}

// The connection ledger, which the Connections page reads and revokes grants in.
//
// Every card reads its state from `state`, never from `capabilities`: a
// connection with no state renders "Not connected" however unlocked its
// capabilities claim to be. Each entry below therefore carries the working
// state its ceremony would have left, or the Connections page would contradict
// the surfaces these fixtures feed: the WhatsApp contacts, and the configured
// Discord and Telegram conversations below.
/** A connection as the fixtures write it; core names its kind (`kindLabel`). */
type LedgerEntry = Omit<ApiConnection, "kindLabel"> & { kindLabel?: string };

/** A service added by its address, whose account goes by its name. */
function addedService(host: string, kindLabel: string): ApiConnection {
  const id = `${host}_3f9a2c`;
  return {
    id,
    connectionKind: id,
    kindLabel,
    host,
    connectsThrough: "sign-in",
    label: kindLabel,
    state: "working",
    status: { state: "working" },
    grants: { user: "authorized" },
    display: { user: { displayName: kindLabel, handle: null, email: null, avatarUrl: null } },
    capabilities: {
      chat: { state: "unsupported" },
      act: { state: "unlocked" },
      watch: { state: "unsupported" },
    },
    connect: null,
    setups: {},
    channel: null,
    agent: null,
    link: null,
    severalAccounts: false,
    chatRules: [],
  };
}

const ledger: LedgerEntry[] = [
  addedService("mcp.example.com", "Company docs"),
  {
    // Signed in to Rome's GitHub App, installed on no repository yet: the
    // account needs setting up.
    id: "github-app-demo",
    connectionKind: "github_app",
    connectsThrough: "sign-in",
    label: "GitHub · Rome Demo",
    state: "working",
    status: {
      state: "needs-setup",
      settings: [
        {
          id: "github-app.install",
          params: {},
          text: "Install Rome's GitHub App on a repository",
          url: "https://github.com/apps/rome-os/installations/new",
        },
      ],
    },
    grants: { user: "authorized" },
    display: {
      user: { displayName: "Rome Demo", handle: "rome-demo", email: null, avatarUrl: null },
    },
    capabilities: {
      chat: { state: "unsupported" },
      act: { state: "unlocked" },
      watch: { state: "unlocked" },
    },
    connect: null,
    setups: {},
    channel: null,
    agent: null,
    link: null,
    severalAccounts: true,
    chatRules: [],
    install: {
      url: "https://github.com/apps/rome-os/installations/new",
      installations: 0,
      accounts: [],
    },
  },
  ...[
    {
      service: "email",
      label: "Rome Email",
      grant: "inbox",
      email: "guardian@example.com",
      severalAccounts: false,
    },
    { service: "feishu", label: "Feishu", grant: "bot", email: null, severalAccounts: true },
  ].map(
    ({ service, label, grant, email, severalAccounts }): LedgerEntry => ({
      id: `${service}-demo`,
      connectionKind: service,
      connectsThrough: "setup",
      label: `${label} · Rome Demo`,
      state: "working",
      status: { state: "working" },
      grants: { [grant]: "authorized" },
      display: {
        [grant]: { displayName: "Rome Demo", handle: null, email, avatarUrl: null },
      },
      capabilities: {
        chat: { state: "unlocked" },
        act: { state: "unsupported" },
        watch: { state: "unsupported" },
      },
      connect: null,
      setups: {},
      channel: service,
      // Core links main to every existing linkable bot on upgrade.
      agent: service === "feishu" ? MAIN_AGENT_ID : null,
      link: service === "feishu" ? "own_account" : null,
      severalAccounts,
      ...chatRuleFields(CHAT_RULES[service]),
    }),
  ),
  {
    id: "discord-1",
    connectionKind: "discord",
    connectsThrough: "setup",
    label: "Discord · Rome",
    state: "working",
    status: { state: "working" },
    grants: { bot: "authorized" },
    display: {
      bot: { displayName: "Rome", handle: "rome#4417", email: null, avatarUrl: null },
    },
    capabilities: {
      chat: { state: "unlocked" },
      act: { state: "unsupported" },
      watch: { state: "unsupported" },
    },
    connect: null,
    setups: {},
    channel: "discord",
    platform: "discord",
    account: { platform: "discord", id: "100000000000000001" },
    agent: MAIN_AGENT_ID,
    link: "own_account",
    severalAccounts: true,
    ...chatRuleFields(CHAT_RULES.discord),
  },
  {
    id: "discord-app-1",
    connectionKind: "discord_app",
    connectsThrough: "setup",
    label: "Discord · Rome",
    state: "working",
    status: { state: "working" },
    grants: { bot: "authorized" },
    display: {
      bot: { displayName: "Rome", handle: null, email: null, avatarUrl: null },
    },
    capabilities: {
      chat: { state: "unlocked" },
      act: { state: "unsupported" },
      watch: { state: "unsupported" },
    },
    connect: null,
    setups: {},
    channel: "discord_app",
    platform: "discord",
    account: { platform: "discord", id: "100000000000000099" },
    agent: "core:concierge",
    link: "own_account",
  },
  {
    id: "slack-app-1",
    connectionKind: "slack_app",
    connectsThrough: "setup",
    label: "Slack · Rome",
    state: "working",
    status: { state: "working" },
    grants: { bot: "authorized" },
    display: {
      bot: { displayName: "Rome (Ray's Lab)", handle: null, email: null, avatarUrl: null },
    },
    capabilities: {
      chat: { state: "unlocked" },
      act: { state: "unsupported" },
      watch: { state: "unsupported" },
    },
    connect: null,
    setups: {},
    channel: "slack_app",
    platform: "slack",
    account: { platform: "slack", id: "T0MOCK/U0ROME" },
    agent: "core:concierge",
    link: "own_account",
  },
  {
    id: "telegram-1",
    connectionKind: "telegram",
    connectsThrough: "setup",
    label: "Telegram · Rome",
    state: "working",
    status: { state: "working" },
    grants: { bot: "authorized" },
    display: {
      bot: { displayName: "Rome", handle: "@rome_guardian_bot", email: null, avatarUrl: null },
    },
    capabilities: {
      chat: { state: "unlocked" },
      act: { state: "unsupported" },
      watch: { state: "unsupported" },
    },
    connect: null,
    setups: {},
    channel: "telegram",
    platform: "telegram",
    account: { platform: "telegram", id: "7000000001" },
    agent: MAIN_AGENT_ID,
    link: "own_account",
    severalAccounts: true,
    ...chatRuleFields(CHAT_RULES.telegram),
  },
  {
    // A second bot whose token Telegram stopped accepting.
    id: "telegram-2",
    connectionKind: "telegram",
    connectsThrough: "setup",
    label: "Telegram · Rome Ops",
    state: "broken",
    status: { state: "broken", reason: "access-refused" },
    grants: { bot: "degraded" },
    display: {
      bot: { displayName: "Rome Ops", handle: "@rome_ops_bot", email: null, avatarUrl: null },
    },
    capabilities: {
      chat: { state: "needs-auth", missingGrants: ["bot"] },
      act: { state: "unsupported" },
      watch: { state: "unsupported" },
    },
    connect: null,
    setups: {},
    channel: "telegram-2",
    platform: "telegram",
    account: { platform: "telegram", id: "7000000002" },
    agent: MAIN_AGENT_ID,
    link: "own_account",
    severalAccounts: true,
    ...chatRuleFields(CHAT_RULES.telegram),
  },
  {
    // The guardian's own Telegram account: a kind of its own.
    id: "telegram-user-1",
    connectionKind: "telegram_user",
    connectsThrough: "setup",
    label: "Telegram · Guardian",
    state: "working",
    status: { state: "working" },
    grants: { session: "authorized" },
    display: {
      session: { displayName: "Guardian", handle: "@guardian", email: null, avatarUrl: null },
    },
    capabilities: {
      chat: { state: "unlocked" },
      act: { state: "unsupported" },
      watch: { state: "unsupported" },
    },
    connect: null,
    setups: {},
    channel: "telegram_user",
    agent: null,
    link: "delegate",
    severalAccounts: true,
    ...chatRuleFields(CHAT_RULES.telegram),
  },
  {
    // The channel behind the WhatsApp contacts: the address-book
    // mirror those contacts come from only exists while a session is linked,
    // so dropping this entry would leave the two surfaces disagreeing about
    // whether WhatsApp is connected at all.
    id: "whatsapp-1",
    connectionKind: "whatsapp",
    connectsThrough: "setup",
    label: "WhatsApp · Rome",
    state: "working",
    status: { state: "working" },
    grants: { session: "authorized" },
    display: {
      session: { displayName: "Rome", handle: "+1 (415) 555-0100", email: null, avatarUrl: null },
    },
    capabilities: {
      chat: { state: "unlocked" },
      act: { state: "unsupported" },
      watch: { state: "unsupported" },
    },
    connect: null,
    setups: {},
    channel: "whatsapp",
    agent: null,
    link: null,
    severalAccounts: false,
    ...chatRuleFields(CHAT_RULES.whatsapp),
  },
  {
    id: "linkedin-1",
    connectionKind: "linkedin",
    connectsThrough: "setup",
    label: "LinkedIn · Rome",
    state: "working",
    status: { state: "working" },
    grants: { session: "authorized" },
    display: {
      session: { displayName: "Rome", handle: "rome-guardian", email: null, avatarUrl: null },
    },
    capabilities: {
      chat: { state: "unlocked" },
      act: { state: "unsupported" },
      watch: { state: "unsupported" },
    },
    connect: null,
    setups: {},
    channel: "linkedin",
    agent: null,
    link: null,
    severalAccounts: false,
    ...chatRuleFields(CHAT_RULES.linkedin),
  },
  // The OAuth services this host offers but nobody has connected. Core lists
  // them as placeholders (`id: null`), so the page has something to offer.
  ...[
    { service: "github", grant: "user", connectsThrough: "sign-in" as const },
    { service: "google", grant: "user", connectsThrough: "sign-in" as const },
    { service: "microsoft", grant: "user", connectsThrough: "sign-in" as const },
    { service: "notion", grant: "workspace", connectsThrough: "sign-in" as const },
    { service: "slack", grant: "workspace", connectsThrough: "setup" as const },
    { service: "shopify", grant: "store", connectsThrough: "sign-in" as const },
  ].map(
    ({ service, grant, connectsThrough }): LedgerEntry => ({
      id: null,
      connectionKind: service,
      connectsThrough,
      label: service,
      state: null,
      status: null,
      grants: { [grant]: "unauthorized" },
      display: { [grant]: null },
      capabilities: {
        chat: { state: "unsupported" },
        act: { state: "needs-auth", missingGrants: [grant] },
        watch: { state: "unsupported" },
      },
      connect: {
        url: `https://example.com/oauth/${service}`,
        available: true,
        unavailableReason: null,
      },
      setups: {},
      channel: null,
      agent: null,
      link: null,
      severalAccounts: service === "github" || service === "shopify",
    }),
  ),
];

export const connections: { connections: ApiConnection[] } = {
  connections: ledger.map((entry) => ({
    ...entry,
    kindLabel: entry.kindLabel ?? KIND_LABELS[entry.connectionKind] ?? entry.connectionKind,
  })),
};

/**
 * The talk transports a service currently has, mirroring the `talkRouter.list()`
 * filter the send routes run. A revoked grant relocks `talk`, so a disconnected
 * channel drops out of this list and its send route refuses, the way the real
 * one does.
 */
export function talkConnections(service: string): ApiConnection[] {
  return connections.connections.filter(
    (connection) =>
      connection.connectionKind === service && connection.capabilities.chat.state === "unlocked",
  );
}

// ── Kinds: what the Connections list draws, as core answers it ──────────────

/** The `kinds` of `GET /api/connections`, from the fixtures above. */
export function connectionKinds(): Kind[] {
  // Core lists the services Composio connects after its own kinds.
  return [
    // Rome's own Discord bot replaced the guardian's own, which takes no new
    // account.
    ...kindsOf(connections.connections, { closed: ["discord"] }),
    ...composioKindEntries(
      composioServices(
        composioCatalog.map((entry) => ({ toolkit: entry.slug, displayName: entry.name })),
      ),
      {
        ready: true,
        accounts: composioAccounts.map((account) => ({
          toolkit: account.toolkitSlug,
          status: account.status,
        })),
      },
    ),
  ];
}

let mockSetups = 0;

/** A setup that connected at once: mock mode has no ceremony to run. */
function connectedSetup(connectionId: string) {
  mockSetups += 1;
  return HttpResponse.json({
    cid: `mock-setup-${mockSetups}`,
    state: { status: "done", grant: { connectionId } },
    reattached: false,
  });
}

/** A connection that lost its one grant locks whatever it had unlocked. Which
 *  capability a grant backs is the registry's to know; every connection here
 *  holds exactly one grant, so losing it locks them all. Capabilities the
 *  service never offered stay `unsupported`. */
function lockCapabilities(connection: ApiConnection, grant: string) {
  for (const [capability, status] of Object.entries(connection.capabilities)) {
    if (status.state !== "unlocked") continue;
    connection.capabilities[capability as Capability] = {
      state: "needs-auth",
      missingGrants: [grant],
    };
  }
}

/** A connection that holds its grant again unlocks what it offers. */
function unlockCapabilities(connection: ApiConnection) {
  connection.capabilities = Object.fromEntries(
    Object.entries(connection.capabilities).map(([capability, status]) => [
      capability,
      status.state === "unsupported" ? status : { state: "unlocked" },
    ]),
  ) as ApiConnection["capabilities"];
}

function connect(kind: string) {
  if (kind.startsWith("composio:")) {
    const slug = kind.slice("composio:".length);
    composioAccounts.push({ id: `ca_${slug}`, toolkitSlug: slug, status: "ACTIVE" });
    return connectedSetup(kind);
  }
  const template = connections.connections.find((entry) => entry.connectionKind === kind);
  if (!template) return HttpResponse.json({ error: "Unknown kind." }, { status: 404 });
  const grant = Object.keys(template.grants)[0] ?? "bot";
  mockSetups += 1;
  const account: ApiConnection = {
    ...template,
    id: `${kind}-new-${mockSetups}`,
    state: "working",
    status: { state: "working" },
    grants: { [grant]: "authorized" },
    display: {
      [grant]: { displayName: "New account", handle: null, email: null, avatarUrl: null },
    },
    setups: {},
    connect: null,
    channel: `${kind}-new-${mockSetups}`,
    // Connecting Rome's GitHub App here installs it on a repository too, so
    // the new account needs nothing more.
    ...(template.install ? { install: { ...template.install, installations: 1 } } : {}),
  };
  unlockCapabilities(account);
  // A kind's placeholder becomes its first account.
  if (template.id === null) {
    connections.connections.splice(connections.connections.indexOf(template), 1, account);
  } else {
    connections.connections.push(account);
  }
  return connectedSetup(account.id!);
}

function reconnect(id: string) {
  if (id.startsWith("composio:")) {
    const slug = id.slice("composio:".length);
    for (const account of composioAccounts) {
      if (account.toolkitSlug === slug) account.status = "ACTIVE";
    }
    return connectedSetup(id);
  }
  const connection = connections.connections.find((entry) => entry.id === id);
  if (!connection) return HttpResponse.json({ error: "Unknown connection." }, { status: 404 });
  connection.state = "working";
  connection.status = { state: "working" };
  for (const grant of Object.keys(connection.grants)) connection.grants[grant] = "authorized";
  unlockCapabilities(connection);
  return connectedSetup(id);
}

/** Connect, reconnect and disconnect, enough for the Connections page to
 *  move a tile between its lists. */
export const connectionKindHandlers = [
  // As core, in the language the request asks for, else English (mock mode
  // has no guardian language setting).
  http.get("/api/connections", ({ request }) =>
    HttpResponse.json({
      kinds: withAbout(
        connectionKinds(),
        aboutLanguageFromHeader(request.headers.get("accept-language")) ?? "en",
      ),
      connections: connections.connections,
      addByUrl: { start: "/api/connections/added" },
    }),
  ),
  // Core reads the service's own name and account; here it goes by its host.
  http.post("/api/connections/added", async ({ request }) => {
    const { address, name } = (await request.json()) as AddServiceRequest;
    if (!URL.canParse(address)) {
      return HttpResponse.json({ error: "This is not a URL." }, { status: 400 });
    }
    const { host } = new URL(address);
    const added = addedService(host, name);
    connections.connections.push(added);
    return connectedSetup(added.id!);
  }),
  // Core's one start route: an account's id gives its access again, a kind's
  // name adds an account of it.
  http.post("/api/connections/:idOrKind/start", async ({ params, request }) => {
    const idOrKind = String(params.idOrKind);
    const { address } = (await request.json().catch(() => ({}))) as { address?: string };
    if (address !== undefined) {
      if (!URL.canParse(address)) {
        return HttpResponse.json({ error: "This is not a URL." }, { status: 400 });
      }
      const moved = connections.connections.find((entry) => entry.id === idOrKind);
      if (moved?.host) moved.host = new URL(address).host;
    }
    const isAccount = idOrKind.startsWith("composio:")
      ? composioAccounts.some((account) => `composio:${account.toolkitSlug}` === idOrKind)
      : connections.connections.some((entry) => entry.id === idOrKind);
    return isAccount ? reconnect(idOrKind) : connect(idOrKind);
  }),
  http.delete("/api/connections/:id", ({ params }) => {
    const id = String(params.id);
    if (id.startsWith("composio:")) {
      const slug = id.slice("composio:".length);
      for (let i = composioAccounts.length - 1; i >= 0; i--) {
        if (composioAccounts[i]?.toolkitSlug === slug) composioAccounts.splice(i, 1);
      }
      return HttpResponse.json({ ok: true });
    }
    const connection = connections.connections.find((entry) => entry.id === id);
    if (!connection) return HttpResponse.json({ error: "Unknown connection." }, { status: 404 });
    const others = connections.connections.filter(
      (entry) => entry !== connection && entry.connectionKind === connection.connectionKind,
    );
    // A service added by its address leaves no kind behind.
    if (others.length > 0 || connection.host) {
      connections.connections.splice(connections.connections.indexOf(connection), 1);
    } else {
      // The kind's last account leaves its placeholder behind.
      const grant = Object.keys(connection.grants)[0] ?? "bot";
      lockCapabilities(connection, grant);
      Object.assign(connection, {
        id: null,
        state: null,
        status: null,
        grants: { [grant]: "unauthorized" },
        display: { [grant]: null },
        account: null,
        channel: null,
        agent: null,
      });
    }
    return HttpResponse.json({ ok: true });
  }),
];

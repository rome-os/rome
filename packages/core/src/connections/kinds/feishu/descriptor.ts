// Feishu and Lark connection integration. Channel contract: docs/architecture/channels.md.
//
// Feishu shares a single `app` grant between chat and bot operations.
// The grant holds the custom-app credentials
// (appId + appSecret) plus the domain (feishu vs. lark). The transport core —
// the SDK long connection, the inbound `Message`, markdown send, and the
// group-config card flow — is the existing
// `FeishuAdapter` (packages/core/src/connections/kinds/feishu/feishu.ts), wrapped here so the
// runtime's grant-epoch lifecycle and fault→grant-state mapping drive it. The
// transport already speaks the channel's record, so inbound and send pass
// through without a projection.
//
// The `app` grant is granted by pasting the two fields (`credentialsPaste`);
// `validate` mints a tenant-access-token via a transient connect so a bad
// appId/appSecret is refused at grant time.
//
// Fault mapping: a tenant-access-token auth failure
// (`isFeishuAuthError`) is a CredentialRejected{ grant: "app" }; every other
// long-connection terminal error is a Disconnected. A bad-credential
// `channel.connect()` at start rejects out of `adapter.start()`, routed the same
// way; ongoing `error` events route through the adapter's `onFault` seam.

import type {
  CardActionEvent,
  Domain,
  LarkChannel,
  NormalizedMessage as LarkMessage,
} from "@larksuiteoapi/node-sdk";
import {
  type CreateLarkChannel,
  createLarkChannel,
  FeishuAdapter,
  type FeishuConfig,
  isFeishuAuthError,
} from "./feishu.js";
import { z } from "zod";
import { createFeishuActor, FEISHU_OPERATIONS } from "./actor.js";
import { feishuAppAccessGuidance } from "./documents.js";
import type { FeishuDocumentRequest, FeishuRequest } from "./transport.js";
import { CredentialRejected, Disconnected } from "../../errors.js";
import { credentialsPaste } from "../../schemes.js";
import type { SetupFn, SetupForm, SetupFormFieldOption, SetupView } from "../../setup/types.js";
import type { ChannelActivity } from "@rome-os/app-runtime";
import type { ChatId, TalkDirectory, TalkFeatures } from "../../types.js";
import type {
  ConnectionDescriptor,
  ProfileDisplay,
  ProfileRecord,
  SecretRecord,
  Talker,
} from "../../types.js";
import { directoryPage } from "../../directory-page.js";
import { createLogger } from "../../../logger.js";
import { FEISHU_CHAT_RULES } from "@rome/api-types/chat-rules";
import type { ChatSettingsPort } from "../../types.js";

const log = createLogger("feishu-setup");

/** The `app` grant material — the custom-app credentials (see feishu.ts). */
export interface FeishuAppMaterial {
  appId: string;
  appSecret: string;
  /** "feishu" = open.feishu.cn (China), "lark" = open.larksuite.com. */
  domain?: "feishu" | "lark";
  /** Reserved for future custom-vs-store distinction; carried through opaquely. */
  appType?: string;
}

// The `app` grant's profile — the non-secret half of the custom-app identity
// (appId, the bot's name, which tenant domain, app type). Declared next to the
// material shape; parse-then-store, and the same schema re-runs on revive
// (fail-closed). `botName` and `appId` are the display fields; `domain`/`appType`
// stay owner-side. All optional so a bridge-era grant with no captured identity
// stays sparse-but-valid.
export const feishuGrantProfileSchema = z
  .object({
    appId: z.string().min(1).optional(),
    botName: z.string().min(1).optional(),
    domain: z.enum(["feishu", "lark"]).optional(),
    appType: z.string().min(1).optional(),
  })
  .strict();
export type FeishuGrantProfile = z.infer<typeof feishuGrantProfileSchema>;

/** Pure display projection: the bot's name reads as the display name and the
 *  appId as the handle. `domain`/`appType` are owner-side and never widen the
 *  display surface. */
export function toFeishuDisplay(profile: FeishuGrantProfile): ProfileDisplay {
  return Object.freeze({
    displayName: profile.botName,
    handle: profile.appId,
    email: undefined,
    avatarUrl: undefined,
  });
}

/** Revive a stored feishu profile: re-parse with the schema, then map through the
 *  pure display function (fail-closed on a record that no longer matches). */
export function reviveFeishuProfile(record: ProfileRecord): ProfileDisplay {
  return toFeishuDisplay(feishuGrantProfileSchema.parse(record));
}

/** The identity fields the feishu settings row carries. `domain` is untrusted
 *  persisted JSON — typed `unknown` so a wrong-typed value reaches the strict
 *  enum parse instead of being dropped before it. */
export interface FeishuProfileSource {
  appId?: string;
  botName?: string;
  domain?: unknown;
  appType?: string;
}

/** Build the parsed grant profile from the settings row, or null when the row
 *  carries no identity to record (null / undefined / "" are the absent cases).
 *  Every other present value flows through untouched so the strict parse — not
 *  this picker — decides validity: a wrong-typed value fails loudly, never
 *  silently dropped or coerced. */
export function feishuProfileFromSettings(
  settings: FeishuProfileSource,
): FeishuGrantProfile | null {
  const raw: Record<string, unknown> = {};
  if (settings.appId != null && settings.appId !== "") raw.appId = settings.appId;
  if (settings.botName != null && settings.botName !== "") raw.botName = settings.botName;
  if (settings.domain != null && settings.domain !== "") raw.domain = settings.domain;
  if (settings.appType != null && settings.appType !== "") raw.appType = settings.appType;
  if (Object.keys(raw).length === 0) return null;
  return feishuGrantProfileSchema.parse(raw);
}

/**
 * The runtime deps the FeishuAdapter needs, threaded from index.ts at
 * registration time (the composition root has the repos): the shared settings
 * control, who is let in, and loaded-agent lister the group-config
 * card offers. `createChannel` is injectable so tests drive a fake LarkChannel.
 */
export interface FeishuDescriptorDeps {
  chatSettings: ChatSettingsPort;
  /** Takes a press on a card, or an ask for one. Absent, nothing is answered. */
  pressed?: FeishuConfig["pressed"];
  listAgents: () => string[];
  /** The agent linked to a Connection's channel, as `accountAgentResolver`
   *  answers it for that channel. */
  accountAgentOf?: (connectionId: string) => string | null | undefined;
  /** Whether an agent is loaded, aliases included. */
  hasAgent?: (name: string) => boolean;
  createChannel?: CreateLarkChannel;
  documentRequest?: FeishuDocumentRequest;
  request?: FeishuRequest;
  /** Injectable setup seams so tests drive the ceremony without the
   *  network / SDK long connection. Production uses the defaults below. */
  probeCredentials?: FeishuSetupDeps["probeCredentials"];
  registerAgentApp?: FeishuSetupDeps["registerAgentApp"];
  fetchBotName?: FeishuSetupDeps["fetchBotName"];
}

/** The credential fields a Feishu setup holds before grant (the pending,
 *  un-set-up material the in-ceremony probes run against). */
export interface FeishuPendingMaterial {
  appId: string;
  appSecret: string;
  domain: "feishu" | "lark";
}

/** A QR handed to the setup while the SDK's registerApp flow waits for the
 *  guardian's scan. `qrDataUrl` may be null when encoding failed — the `url`
 *  link alone stays semantically complete. */
export interface FeishuAgentReadyQr {
  url: string;
  qrDataUrl: string | null;
  expiresAt: string | null;
}

/** The seams the Feishu setup coroutine runs against. Production defaults hit
 *  the Feishu/Lark SDK; tests inject fakes. */
export interface FeishuSetupDeps {
  /** Probe-validate pasted credentials (mint a tenant access token). Throws
   *  with a guardian-readable message when the pair is refused. */
  probeCredentials: (material: FeishuPendingMaterial, signal?: AbortSignal) => Promise<void>;
  /** The bot's name as Feishu shows it, or null when it has none. Setup goes
   *  on without a name when this rejects: the account then reads as its appId. */
  fetchBotName: (material: FeishuPendingMaterial, signal: AbortSignal) => Promise<string | null>;
  /**
   * The agent-ready dance: drive the SDK's `registerApp` QR flow (which MINTS
   * fresh app credentials — it runs against no adapter and no prior
   * credential) and resolve with the minted pair + the tenant-resolved domain.
   * `onQrCode` fires when the scannable QR is ready so the setup can present
   * it mid-step. Must honor the abort signal.
   */
  registerAgentApp: (opts: {
    domain: "feishu" | "lark";
    signal: AbortSignal;
    onQrCode: (qr: FeishuAgentReadyQr) => void;
  }) => Promise<FeishuPendingMaterial>;
}

// English fallback copy on id-bearing Feishu setup forms/views below is mirrored
// in `packages/web/src/i18n/locales/{en,zh-CN}/settings.json` (checked by setup.test.ts).
const FEISHU_DOMAIN_OPTIONS: SetupFormFieldOption[] = [
  { value: "feishu", label: "Feishu (China · feishu.cn)" },
  { value: "lark", label: "Lark (Global · larksuite.com)" },
];

const FEISHU_MODE_OPTIONS: SetupFormFieldOption[] = [
  { value: "agent-ready", label: "Agent-ready (scan QR code)" },
  { value: "manual", label: "Manual (App ID & App Secret)" },
];

const FEISHU_RENEW_FORM: SetupForm = {
  id: "feishu.renew",
  instructions:
    "Select your domain and paste this app's App ID and App Secret again on the next step.",
  fields: [{ name: "domain", label: "Domain", secret: false, options: FEISHU_DOMAIN_OPTIONS }],
};

const FEISHU_MODE_FORM: SetupForm = {
  id: "feishu.mode",
  fields: [
    {
      name: "mode",
      label: "Setup method",
      description:
        "Choose how to connect: agent-ready scans a QR code to create Rome's app in your " +
        "tenant automatically; manual pastes an existing custom app's credentials.",
      secret: false,
      options: FEISHU_MODE_OPTIONS,
      // The QR code creates Rome's app for the guardian, so it is the way in.
      value: "agent-ready",
    },
    {
      name: "domain",
      label: "Domain",
      secret: false,
      options: FEISHU_DOMAIN_OPTIONS,
      value: "feishu",
    },
  ],
};

const FEISHU_CREDENTIALS_FORM: SetupForm = {
  id: "feishu.credentials",
  instructions: "Paste your Feishu/Lark custom-app App ID and App Secret.",
  fields: [
    { name: "appId", label: "App ID", secret: false },
    { name: "appSecret", label: "App secret", secret: true },
  ],
};

function agentReadyPreparingView(): SetupView {
  return {
    id: "feishu.preparing",
    title: "Creating the agent app",
    body: [{ id: "preparing", text: "Preparing the app-creation QR code…" }],
    progress: true,
  };
}

function agentReadyQrView(qr: FeishuAgentReadyQr): SetupView {
  return {
    id: "feishu.qr",
    ...(qr.expiresAt ? { params: { expiresAt: qr.expiresAt } } : {}),
    title: "Scan with Feishu or Lark",
    body: [
      {
        id: "scan",
        text: "Scan this QR code in the Feishu/Lark mobile app to create Rome's agent app in your tenant.",
      },
      ...(qr.expiresAt ? [{ id: "expires", text: `The QR code expires at ${qr.expiresAt}.` }] : []),
    ],
    links: [
      { id: "openCreatePage", label: "Open the app-creation page", url: qr.url },
      // A data-url link renders as the QR image; the https link above keeps the
      // payload complete for any renderer that shows links as links.
      ...(qr.qrDataUrl ? [{ id: "qrCode", label: "QR code", url: qr.qrDataUrl }] : []),
    ],
    progress: true,
  };
}

/** How long setup waits for the bot's name before going on without it. */
const BOT_NAME_TIMEOUT_MS = 5_000;

/** `work`, or a rejection once `signal` aborts, whichever comes first. A
 *  fetcher that ignores its signal still cannot hold the setup past it. */
function settledBefore<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export function makeFeishuSetup(deps: FeishuSetupDeps): SetupFn {
  return async (interact, ctx) => {
    // Agent-ready always registers a new app, which would end the connection
    // a renewal fixes, so renewing goes straight to the existing app's
    // credentials.
    const { mode, domain: domainChoice } = ctx.renewing
      ? { ...(await interact.prompt(FEISHU_RENEW_FORM)), mode: "manual" }
      : await interact.prompt(FEISHU_MODE_FORM);
    const domain: "feishu" | "lark" = domainChoice === "lark" ? "lark" : "feishu";

    let pending: FeishuPendingMaterial;
    let appType: "agent_ready" | "manual";
    if (mode === "manual") {
      appType = "manual";
      let error: string | undefined;
      for (;;) {
        const { appId, appSecret } = await interact.prompt({
          ...FEISHU_CREDENTIALS_FORM,
          ...(error ? { error } : {}),
        });
        try {
          // Thread the setup's abort signal into the probe so a cancel
          // interrupts the in-flight validation rather than waiting it out.
          await deps.probeCredentials({ appId, appSecret, domain }, ctx.signal);
          pending = { appId, appSecret, domain };
          break;
        } catch (err) {
          // A cancel that aborted the probe must unwind the setup, not re-prompt.
          if (ctx.signal.aborted) throw err;
          error = err instanceof Error ? err.message : "Invalid App ID or App Secret.";
        }
      }
    } else {
      appType = "agent_ready";
      interact.show(agentReadyPreparingView());
      pending = await ctx.step("agent-ready", (signal) =>
        deps.registerAgentApp({
          domain,
          signal,
          // The QR arrives while the coroutine is parked inside the step;
          // showing it replaces the presented snapshot for every poller.
          onQrCode: (qr) => interact.show(agentReadyQrView(qr)),
        }),
      );
    }

    // Domain (and appType) are duplicated into material and profile by the one
    // atomic write, so the two halves cannot disagree.
    const material: SecretRecord = {
      appId: pending.appId,
      appSecret: pending.appSecret,
      domain: pending.domain,
      appType,
    };
    let botName: string | undefined;
    interact.show({
      id: "feishu.finishing",
      title: "Finishing setup",
      body: [{ id: "finishing", text: "Reading the bot's name…" }],
      progress: true,
    });
    try {
      botName =
        (await ctx.step("bot-name", (signal) => {
          const bounded = AbortSignal.any([signal, AbortSignal.timeout(BOT_NAME_TIMEOUT_MS)]);
          return settledBefore(bounded, deps.fetchBotName(pending, bounded));
        })) ?? undefined;
    } catch (err) {
      // A cancel unwinds the setup; any other failure only costs the name.
      if (ctx.signal.aborted) throw err;
      log.warn("feishu_setup.bot_name_unread", {
        appId: pending.appId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    const profile =
      feishuProfileFromSettings({
        appId: pending.appId,
        botName,
        domain: pending.domain,
        appType,
      }) ?? undefined;
    return {
      credential: { material, expiresAt: "never" },
      profile,
      summary: {
        id: "feishu.connected",
        params: { appId: pending.appId },
        title: "Feishu connected",
        body: [
          {
            id: "ready",
            text: `App ${pending.appId} is live. Send the bot a private message, then approve your account in Settings → Connections or Activity.`,
          },
        ],
      },
    };
  };
}

/** Default credentials probe: mint a tenant access token via the SDK client
 *  (targets the right host for the chosen domain). A non-zero response code
 *  means the pair is refused. */
async function probeFeishuCredentials(material: FeishuPendingMaterial): Promise<void> {
  const client = await feishuClient(material);
  let res: { code?: number; msg?: string };
  try {
    res = await client.auth.v3.tenantAccessToken.internal({
      data: { app_id: material.appId, app_secret: material.appSecret },
    });
  } catch {
    throw new Error("Failed to connect to the Feishu API.");
  }
  if (res.code !== 0) {
    throw new Error(res.msg || "Invalid App ID or App Secret");
  }
}

/** Discards the SDK's own logging. Its default logs a failed request's whole
 *  error, whose headers carry the tenant access token; callers report the
 *  failure themselves. */
const silentSdkLogger = {
  error: () => {},
  warn: () => {},
  info: () => {},
  debug: () => {},
  trace: () => {},
};

/** An SDK client for `material`'s app, on the host of its domain. */
async function feishuClient(material: FeishuPendingMaterial) {
  const { Client, Domain: SdkDomain } = await import("@larksuiteoapi/node-sdk");
  return new Client({
    appId: material.appId,
    appSecret: material.appSecret,
    domain: material.domain === "lark" ? SdkDomain.Lark : SdkDomain.Feishu,
    logger: silentSdkLogger,
  });
}

/** Default bot-name read: `GET /open-apis/bot/v3/info` through the SDK client,
 *  which mints the tenant access token it needs. */
async function fetchFeishuBotName(
  material: FeishuPendingMaterial,
  signal: AbortSignal,
): Promise<string | null> {
  const client = await feishuClient(material);
  const res = await client.request<{ bot?: { app_name?: string } }>({
    method: "GET",
    url: "/open-apis/bot/v3/info",
    signal,
  });
  return res.bot?.app_name?.trim() || null;
}

function feishuAccountDomain(domain: "feishu" | "lark"): string {
  return domain === "lark" ? "accounts.larksuite.com" : "accounts.feishu.cn";
}

/** The scopes/events/callbacks Rome's agent app needs, granted at creation by
 *  the registerApp flow. */
export function feishuRegistrationAddons() {
  return {
    scopes: {
      tenant: [
        "application:bot.basic_info:read",
        "cardkit:card:read",
        "cardkit:card:write",
        "im:chat:read",
        "im:message.group_msg:readonly",
        "im:message.group_at_msg.include_bot:readonly",
        "im:message.group_at_msg:readonly",
        "im:message.p2p_msg:readonly",
        "im:message:readonly",
        "im:message.reactions:write_only",
        "im:message:send_as_bot",
        "im:message:update",
        "application:app_slash_command:read",
        "application:app_slash_command:write",
      ],
    },
    events: { items: { tenant: ["im.message.receive_v1"] } },
    callbacks: { items: ["card.action.trigger"] },
  };
}

/** Default agent-ready dance: the SDK's `registerApp` QR flow. Runs against no
 *  adapter and no prior credential — the scan MINTS the app pair. */
export async function registerFeishuAgentApp(opts: {
  domain: "feishu" | "lark";
  signal: AbortSignal;
  onQrCode: (qr: FeishuAgentReadyQr) => void;
}): Promise<FeishuPendingMaterial> {
  const { registerApp } = await import("@larksuiteoapi/node-sdk");
  let result: Awaited<ReturnType<typeof registerApp>>;
  try {
    result = await registerApp({
      domain: feishuAccountDomain(opts.domain),
      larkDomain: feishuAccountDomain("lark"),
      source: "rome",
      createOnly: true,
      signal: opts.signal,
      appPreset: { name: "Rome", desc: "Rome agent for Feishu/Lark chat." },
      addons: feishuRegistrationAddons(),
      onQRCodeReady(info) {
        const expiresAt = new Date(Date.now() + info.expireIn * 1000).toISOString();
        // QR encoding is best-effort: the url link alone keeps the view complete.
        void import("qrcode").then(
          (QRCode) =>
            QRCode.default
              .toDataURL(info.url)
              .then((qrDataUrl) => opts.onQrCode({ url: info.url, qrDataUrl, expiresAt }))
              .catch(() => opts.onQrCode({ url: info.url, qrDataUrl: null, expiresAt })),
          () => opts.onQrCode({ url: info.url, qrDataUrl: null, expiresAt }),
        );
      },
    });
  } catch (err) {
    // The SDK rejects with `{ description }` shapes; surface a guardian-readable
    // reason (the setup runtime renders it on the failed state).
    if (err && typeof err === "object" && "description" in err) {
      throw new Error(String((err as { description?: unknown }).description));
    }
    throw err instanceof Error ? err : new Error(String(err));
  }
  const domain =
    result.user_info?.tenant_brand === "lark" || opts.domain === "lark" ? "lark" : "feishu";
  return { appId: result.client_id, appSecret: result.client_secret, domain };
}

/**
 * Build the Feishu descriptor. Repos + the agent lister are threaded in at
 * registration time; `deps.createChannel` is injectable so the fault-mapping
 * tests can drive a fake LarkChannel without the network.
 */
export function createFeishuDescriptor(deps: FeishuDescriptorDeps): ConnectionDescriptor {
  const createChannel = deps.createChannel ?? createLarkChannel;
  const probeCredentials = deps.probeCredentials ?? probeFeishuCredentials;
  const registerAgentApp = deps.registerAgentApp ?? registerFeishuAgentApp;
  const fetchBotName = deps.fetchBotName ?? fetchFeishuBotName;
  const appScheme = credentialsPaste({
    instructions: "Paste your Feishu/Lark custom-app App ID and App Secret.",
    fields: [
      { name: "appId", label: "App ID", secret: false },
      { name: "appSecret", label: "App secret", secret: true },
      { name: "domain", label: "Domain", secret: false, options: FEISHU_DOMAIN_OPTIONS },
    ],
    // A transient connect mints the tenant-access-token; a bad appId/appSecret
    // rejects here so grant refuses invalid credentials.
    validate: async (material) => {
      const channel = createChannel({
        appId: material.appId,
        appSecret: material.appSecret,
        domain: material.domain === "lark" ? "lark" : "feishu",
      });
      try {
        await channel.connect();
      } finally {
        await channel.disconnect().catch(() => {});
      }
    },
  });
  // The Feishu setup: mode + domain prompt, then either the
  // manual credential probe or the agent-ready registerApp QR dance, then the
  // before the single terminal write of credential and profile.
  appScheme.setup = makeFeishuSetup({
    probeCredentials,
    registerAgentApp,
    fetchBotName,
  });

  return {
    connectionKind: "feishu",
    label: "Feishu",
    // Finished on the dashboard: its setup asks how to connect, then shows a QR code or asks for the app's id and secret.
    finishesOn: "web",
    // What the guardian can say once connected. Every example rests on
    // something Rome does today (wiring/connection-kinds.test.ts names it).
    intro: {
      examples: [
        {
          en: "Message the bot in Feishu: that's talking to Rome",
          "zh-CN": "在飞书里私聊机器人，就是在和 Rome 说话",
        },
        {
          en: "Add the bot to a group and @ it with a question",
          "zh-CN": "把机器人拉进群，@它提问",
        },
      ],
    },
    severalAccounts: true,
    reviveProfile: (record) => reviveFeishuProfile(record),
    // A mention shows the bot's name; the handle is the application id.
    mentionedBy: "displayName",
    accountIdOf: (record) => (typeof record.appId === "string" && record.appId) || null,
    link: "own_account",
    grant: "app",
    appAccessGuidance: feishuAppAccessGuidance,
    chatRules: FEISHU_CHAT_RULES,
    auth: appScheme,
    capabilities: {
      actor: {
        operations: FEISHU_OPERATIONS,
        build(credential) {
          return createFeishuActor(
            credential.material as unknown as FeishuAppMaterial,
            deps.documentRequest,
            deps.request,
          );
        },
      },
      talker: {
        build(cred, kit): Talker {
          // Inline material for the `app` grant (never an external resolver for
          // a Talk grant); credentialsPaste packs these fields.
          const app = cred.material as unknown as FeishuAppMaterial;
          let faultSink: ((err: CredentialRejected | Disconnected) => void) | null = null;
          const routeFault = (err: unknown): void => {
            faultSink?.(
              isFeishuAuthError(err)
                ? new CredentialRejected({ grant: "app", cause: err })
                : new Disconnected(err),
            );
          };

          const config: FeishuConfig = {
            appId: app.appId,
            appSecret: app.appSecret,
            domain: app.domain,
            connectionId: kit.connectionId,
            chatSettings: deps.chatSettings,
            pressed: deps.pressed,
            listAgents: deps.listAgents,
            accountAgent: () => deps.accountAgentOf?.(kit.connectionId),
            hasAgent: deps.hasAgent,
            onFault: routeFault,
          };
          const adapter = new FeishuAdapter(config, createChannel);

          const activity: ChannelActivity = {
            async begin(input) {
              if (!input.messageId) return null;
              const messageId = input.messageId;
              const reactionId = await adapter.addProcessingReaction(messageId);
              if (!reactionId) return null;
              return {
                update: async () => {},
                finish: async () => adapter.removeProcessingReaction(messageId, reactionId),
              };
            },
          };
          const directory: TalkDirectory = {
            async listConversations(input) {
              const query = input.query?.toLocaleLowerCase();
              const page = directoryPage(
                adapter
                  .listObservedConversations()
                  .filter(
                    (conversation) =>
                      !query || conversation.displayName.toLocaleLowerCase().includes(query),
                  )
                  .sort((left, right) =>
                    `${left.displayName}\0${left.id}`.localeCompare(
                      `${right.displayName}\0${right.id}`,
                    ),
                  ),
                input,
              );
              return {
                conversations: page.items.map((conversation) => ({
                  ref: {
                    connectionId: kit.connectionId,
                    chatId: conversation.id as import("@rome-os/app-runtime").ChatId,
                  },
                  connectionKind: "feishu",
                  service: "feishu",
                  kind: conversation.kind,
                  displayName: conversation.displayName,
                })),
                ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
              };
            },
          };
          const features: TalkFeatures = {
            directMessaging: {
              // The account's own address names its direct chat.
              async chatFor(address: string) {
                const trimmed = address.trim();
                return trimmed === "" ? null : (trimmed as ChatId);
              },
            },
            activity,
            directory,
          };
          return {
            start(deliver, fault): void {
              faultSink = fault;
              adapter.onInbound(async (msg) => deliver(msg));
              // start() awaits channel.connect(), which rejects on bad
              // credentials, so a refused `app` grant surfaces here; ongoing
              // long-connection errors route through the adapter's onFault seam.
              adapter.start().catch(routeFault);
            },
            stop(): Promise<void> {
              return adapter.stop();
            },
            async send(chatId, msg) {
              try {
                return await adapter.send(chatId, msg);
              } catch (err) {
                // A tenant-access-token failure from send is a refused credential.
                if (isFeishuAuthError(err)) {
                  throw new CredentialRejected({ grant: "app", cause: err });
                }
                throw err;
              }
            },
            ...features,
          };
        },
      },
    },
  };
}

// Re-exported so tests can build canned inbound/card events against the same
// SDK shapes the adapter consumes.
export type { CardActionEvent, LarkChannel, LarkMessage };

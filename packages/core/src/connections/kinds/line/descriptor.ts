// A LINE Official Account the guardian brings: they paste its id and secret,
// and Rome mints its own access tokens and points the account's webhook at
// this instance's relay mailbox. Vocabulary: docs/design/connections.md.

import type { ChatId } from "@rome-os/app-runtime";
import { z } from "zod";
import { SESSION_RESET_ONLY_CHAT_RULES } from "@rome/api-types/chat-rules";
import { createLogger } from "../../../logger.js";
import { CredentialRejected } from "../../errors.js";
import { connectionUrlOf, headerOf } from "../../mailbox.js";
import type { SetupFn, SetupView, SetupViewStep } from "../../setup/types.js";
import type { NeededSetting } from "../../status.js";
import type { ChatLink } from "@rome/api-types/connection-kinds";
import QRCode from "qrcode";
import type {
  AuthScheme,
  ConnectionDescriptor,
  Credential,
  ProfileDisplay,
  ProfileRecord,
  SecretRecord,
  Talker,
} from "../../types.js";
import { LineAdapter } from "./adapter.js";
import { type LineCredentials, LineApi, isLineCredentialError } from "./api.js";
import { LINE_KIND, LINE_SIGNATURE_HEADER } from "./webhook.js";

const log = createLogger("line");

/** How often a running connection reads Use webhook again from LINE. */
export const WEBHOOK_REREAD_MS = 10 * 60_000;
/** While Use webhook is off, the soonest a status read asks LINE again. */
export const WEBHOOK_RECHECK_MS = 30_000;

/** A LINE user's id: `U` and 32 hex digits. A group's starts `C`, a room's `R`. */
const LINE_USER_ID = /^U[0-9a-f]{32}$/;

/** The one-to-one chat with a LINE user, whose id is the user's own. Null for
 *  anything else, a group's or room's id above all, since a message sent
 *  there reaches everyone in it. */
export function directChatOf(userId: string): ChatId | null {
  const trimmed = userId.trim();
  return LINE_USER_ID.test(trimmed) ? (trimmed as ChatId) : null;
}

const lineGrantProfileSchema = z
  .object({
    /** The bot's user id, which LINE names in every webhook call. */
    botUserId: z.string().min(1),
    /** The `@` id people find the account by. */
    basicId: z.string().min(1),
    displayName: z.string().optional(),
  })
  .strict();

/** The `@` id a stored profile names, or null for one that no longer parses. */
function basicIdOf(record: ProfileRecord): string | null {
  const parsed = lineGrantProfileSchema.safeParse(record);
  return parsed.success ? parsed.data.basicId : null;
}

function toLineDisplay(record: ProfileRecord): ProfileDisplay {
  const profile = lineGrantProfileSchema.parse(record);
  return Object.freeze({
    displayName: profile.displayName,
    handle: profile.basicId,
    email: undefined,
    avatarUrl: undefined,
  });
}

interface LineMaterial extends SecretRecord {
  channelId: string;
  channelSecret: string;
  botUserId: string;
}

function materialOf(material: unknown): LineMaterial {
  const record = material as Partial<LineMaterial> | null;
  if (!record?.channelId || !record.channelSecret || !record.botUserId) {
    throw new Error("The LINE grant is missing its id or secret.");
  }
  return {
    channelId: record.channelId,
    channelSecret: record.channelSecret,
    botUserId: record.botUserId,
  };
}

export interface LineDescriptorDeps {
  /** This kind's endpoint in this instance's relay mailbox, or null while
   *  Rome Cloud has not given one. A setup points LINE at it, and each
   *  connection at its own path below it once it starts. */
  webhookUrl: () => Promise<string | null>;
  /** Keeps the mailbox drained while a LINE connection runs. */
  claimMailbox?: () => () => void;
  /** Makes the API client; tests pass a fake. */
  apiOf?: (credentials: LineCredentials) => LineApi;
  /** LINE's Messaging API, or a fake LINE in a test environment. */
  apiUrl?: string;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** An account's `@` id, as LINE writes it into its own links. */
const BASIC_ID = /^@[0-9a-z._-]+$/i;

/** A page of the account's settings in LINE Official Account Manager, or the
 *  Manager's home when the id is not one LINE would write into a link. */
export function managerPage(basicId: string | null, page: "response" | "account"): string {
  if (!basicId || !BASIC_ID.test(basicId)) return "https://manager.line.biz/";
  const base = `https://manager.line.biz/account/${basicId}/setting`;
  return page === "response" ? `${base}/response` : base;
}

/** The link that adds the account as a friend in LINE, which opens a chat
 *  with it; null for an id LINE would not write into a link. */
export function addFriendUrl(basicId: string): string | null {
  return BASIC_ID.test(basicId) ? `https://line.me/R/ti/p/${basicId}` : null;
}

/** The settings Rome cannot read through the Messaging API, each with the
 *  page of the Manager where the guardian makes sure of it. */
export function lineSettingsToCheck(basicId: string | null): NeededSetting[] {
  return [
    {
      id: "line.replies",
      params: {},
      text: "In Response settings, make sure Greeting message and Auto-response are off",
      page: "Response settings",
      url: managerPage(basicId, "response"),
    },
    {
      id: "line.groups",
      params: {},
      text: "In Account settings, make sure the account can join group chats",
      page: "Account settings",
      url: managerPage(basicId, "account"),
    },
  ];
}

/** A QR code as an SVG `data:` URL, drawn at once so a list of accounts
 *  can carry it. */
export function qrSvg(text: string): string {
  const modules = QRCode.create(text, { errorCorrectionLevel: "M" }).modules;
  const size = modules.size;
  // The quiet zone QR readers expect around the code.
  const margin = 4;
  let path = "";
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // `get` takes the row, then the column.
      if (modules.get(y, x)) path += `M${x + margin} ${y + margin}h1v1h-1z`;
    }
  }
  const side = size + margin * 2;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${side} ${side}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
}

const chatLinks = new Map<string, ChatLink>();

/** The account's add-friend link and its QR code, drawn once per account. A
 *  QR code that cannot be drawn leaves the link alone. */
export function lineChatLink(basicId: string): ChatLink | null {
  const url = addFriendUrl(basicId);
  if (!url) return null;
  const known = chatLinks.get(url);
  if (known) return known;
  let link: ChatLink = { url };
  try {
    link = { url, qr: qrSvg(url) };
  } catch (error) {
    log.warn("line add-friend QR could not be drawn", { error: describe(error) });
  }
  chatLinks.set(url, link);
  return link;
}

/** What the account still needs, checked once it is connected: the steps
 *  Rome cannot take for the guardian, with a link to where they are taken. */
export async function lineSelfCheck(
  api: LineApi,
  basicId: string,
  signal?: AbortSignal,
): Promise<SetupView> {
  const steps: SetupViewStep[] = [];
  try {
    const endpoint = await api.webhookEndpoint(signal);
    steps.push({ text: "Use webhook is on", done: endpoint?.active === true });
    const test = endpoint?.active ? await api.testWebhook(signal) : null;
    if (test) steps.push({ text: "LINE reaches Rome", done: test.success });
  } catch (error) {
    if (signal?.aborted) throw error;
    log.warn("line self-check could not read the webhook", { error: describe(error) });
    steps.push({ text: "Use webhook is on", done: false });
  }
  for (const setting of lineSettingsToCheck(basicId)) {
    steps.push({
      text: setting.text,
      ...(setting.page && setting.url ? { link: { label: setting.page, url: setting.url } } : {}),
    });
  }
  return { title: "LINE connected", steps };
}

export function makeLineSetup(deps: LineDescriptorDeps): SetupFn {
  const apiOf =
    deps.apiOf ?? ((credentials) => new LineApi(credentials, fetch, Date.now, deps.apiUrl));
  return async (interact, ctx) => {
    const webhookUrl = await deps.webhookUrl();
    if (!webhookUrl)
      throw new Error("Rome can't receive LINE messages yet. Try again in a minute.");
    let error: string | undefined;
    for (;;) {
      const answers = await interact.prompt({
        steps: [
          {
            text: "In LINE Official Account Manager, open Settings › Messaging API and enable it.",
            link: { label: "LINE Official Account Manager", url: "https://manager.line.biz/" },
          },
          { text: "Copy the Channel ID and Channel secret from that page into the fields below." },
        ],
        stepsNeeded: true,
        fields: [
          { name: "channelId", label: "Channel ID", secret: false },
          { name: "channelSecret", label: "Channel secret", secret: true },
        ],
        ...(error ? { error } : {}),
      });
      const credentials = {
        channelId: (answers.channelId ?? "").trim(),
        channelSecret: (answers.channelSecret ?? "").trim(),
      };
      const api = apiOf(credentials);
      try {
        const bot = await ctx.step("line-bot-info", (signal) => api.botInfo(signal));
        // The connection has no id yet, so LINE posts to the kind's endpoint
        // until the connection starts and moves it to its own path.
        await ctx.step("line-webhook", (signal) => api.setWebhookEndpoint(webhookUrl, signal));
        return {
          credential: {
            material: { ...credentials, botUserId: bot.userId } satisfies LineMaterial,
            expiresAt: "never",
          },
          profile: lineGrantProfileSchema.parse({
            botUserId: bot.userId,
            basicId: bot.basicId,
            displayName: bot.displayName,
          }),
          summary: await ctx.step("line-self-check", (signal) =>
            lineSelfCheck(api, bot.basicId, signal),
          ),
        };
      } catch (err) {
        if (ctx.signal.aborted) throw err;
        error = isLineCredentialError(err)
          ? "LINE didn't accept this Channel ID and secret."
          : `LINE didn't answer (${describe(err)}).`;
      }
    }
  };
}

function lineScheme(): AuthScheme {
  return {
    async obtain(): Promise<Credential> {
      throw new Error("A LINE account is connected through its setup.");
    },
    // A refused id and secret need the guardian to paste them again.
    async renew() {
      return "needs-fix";
    },
  };
}

export function createLineDescriptor(deps: LineDescriptorDeps): ConnectionDescriptor {
  const apiOf =
    deps.apiOf ?? ((credentials) => new LineApi(credentials, fetch, Date.now, deps.apiUrl));
  const scheme = lineScheme();
  scheme.setup = makeLineSetup(deps);
  return {
    connectionKind: LINE_KIND,
    label: "LINE",
    reviveProfile: toLineDisplay,
    settingsToCheck: (record) => lineSettingsToCheck(basicIdOf(record)),
    chatLinkOf: (record) => {
      const basicId = basicIdOf(record);
      return basicId ? lineChatLink(basicId) : null;
    },
    accountIdOf: (record) =>
      typeof record.botUserId === "string" && record.botUserId ? record.botUserId : null,
    link: "own_account",
    grant: "bot",
    chatRules: SESSION_RESET_ONLY_CHAT_RULES,
    auth: scheme,
    capabilities: {
      talker: {
        build(cred, kit): Talker {
          const material = materialOf(cred.material);
          const api = apiOf(material);
          const adapter = new LineAdapter({
            api,
            channelSecret: material.channelSecret,
            botUserId: material.botUserId,
          });
          let unregister: (() => void) | null = null;
          let releaseMailbox: (() => void) | null = null;
          let fault: ((err: CredentialRejected) => void) | null = null;
          const rejected = (error: unknown): never => {
            throw isLineCredentialError(error)
              ? new CredentialRejected({ grant: "bot", cause: error })
              : error;
          };

          let webhookOff = false;
          let basicId: string | null = null;
          let rereading: ReturnType<typeof setInterval> | null = null;
          let lastRead = Number.NEGATIVE_INFINITY;
          let reading = false;
          // Aborted on stop, so a read still in flight never points LINE at
          // this connection after another connection has taken the bot.
          let running = new AbortController();

          // The mailbox's address can change, and a setup points LINE at the
          // kind's endpoint before the connection has an id, so each start
          // points LINE at the connection's own path. The guardian can turn
          // Use webhook off in LINE at any time, so it is read again from
          // time to time (docs/design/connections.md).
          const readWebhook = async (point: boolean) => {
            if (reading) return;
            reading = true;
            lastRead = Date.now();
            const { signal } = running;
            try {
              const endpoint = await deps.webhookUrl();
              if (!endpoint || signal.aborted) return;
              const webhookUrl = connectionUrlOf(endpoint, kit.connectionId);
              let current = await api.webhookEndpoint(signal);
              if (signal.aborted) return;
              if (point && current?.endpoint !== webhookUrl) {
                await api.setWebhookEndpoint(webhookUrl, signal);
                current = await api.webhookEndpoint(signal);
              }
              webhookOff = current?.active === false;
              if (webhookOff && basicId === null) basicId = (await api.botInfo(signal)).basicId;
            } catch (error) {
              if (signal.aborted) return;
              if (isLineCredentialError(error)) {
                fault?.(new CredentialRejected({ grant: "bot", cause: error }));
                return;
              }
              log.warn("line webhook check failed", { error: describe(error) });
            } finally {
              reading = false;
            }
          };

          return {
            // Every message comes through the mailbox, read here and
            // delivered by Connections, which tells the mailbox only once
            // Chats has it on record (connections/mailbox.ts).
            start(_deliver, onFault): void {
              fault = onFault;
              running = new AbortController();
              releaseMailbox = deps.claimMailbox?.() ?? null;
              unregister = kit.registerMailboxReader((request) =>
                adapter.read(
                  request.body ?? new Uint8Array(0),
                  headerOf(request.headers, LINE_SIGNATURE_HEADER) ?? "",
                ),
              );
              void readWebhook(true);
              rereading = setInterval(() => void readWebhook(false), WEBHOOK_REREAD_MS);
              rereading.unref?.();
            },
            stop() {
              running.abort();
              if (rereading) clearInterval(rereading);
              rereading = null;
              unregister?.();
              unregister = null;
              releaseMailbox?.();
              releaseMailbox = null;
            },
            neededSettings(): NeededSetting[] {
              if (!webhookOff) return [];
              // While it is off, someone may be turning it on: read it again
              // soon, so the fix shows within about the dashboard's refresh.
              if (Date.now() - lastRead > WEBHOOK_RECHECK_MS) void readWebhook(false);
              return [
                {
                  id: "line.webhook",
                  params: {},
                  text: "In Response settings, turn on Webhook",
                  page: "Response settings",
                  url: managerPage(basicId, "response"),
                },
              ];
            },
            typing: { show: (chatId) => adapter.showTyping(chatId).catch(rejected) },
            inboundMedia: { materialize: (message) => adapter.saveIncomingAttachments(message) },
            directMessaging: { chatFor: async (userId) => directChatOf(userId) },
            send: (chatId, message) => adapter.send(chatId, message).catch(rejected),
          };
        },
      },
    },
  };
}

// A LINE Official Account the guardian brings: they paste its id and secret,
// and Rome mints its own access tokens and points the account's webhook at
// this instance's relay mailbox. Vocabulary: docs/design/connections.md.

import type { ChatId } from "@rome-os/app-runtime";
import { Clock, Effect, type Scope } from "effect";
import { z } from "zod";
import { SESSION_RESET_ONLY_CHAT_RULES } from "@rome/api-types/chat-rules";
import { createLogger } from "../../../logger.js";
import { CredentialRejected } from "../../errors.js";
import { catchFailure } from "../../catch-failure.js";
import { guardianOnly } from "../../schemes.js";
import { accountUrlOf, headerOf } from "../../mailbox.js";
import { messagingAdapter } from "../../messaging/adapter.js";
import { promised } from "../../promised.js";
import { askUntil } from "../../setup/ask-until.js";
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
} from "../../types.js";
import { LineAdapter } from "./adapter.js";
import { type LineApi, type LineCredentials, lineApi } from "./api.js";
import { LineCredentialRefused } from "./errors.js";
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
   *  Rome Cloud has not given one. LINE posts an account's calls to the
   *  account's own path below it, its bot user id. */
  webhookUrl: () => Promise<string | null>;
  /** Keeps the mailbox drained while a LINE connection runs. */
  claimMailbox?: () => () => void;
  /** Makes the API client; tests pass a fake. */
  apiOf?: (credentials: LineCredentials) => LineApi;
  /** LINE's Messaging API, or a fake LINE in a test environment. */
  apiUrl?: string;
  /** The clock its waits go by. Defaults to the system's. */
  clock?: Clock.Clock;
}

/** Makes `effect` a call of the framework's: on `clock` when one is given, with
 *  LINE's refusal of the id and secret read as a refused credential. */
function calls(clock: Clock.Clock | undefined) {
  return <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, Exclude<E, LineCredentialRefused> | CredentialRejected, R> =>
    effect.pipe(
      Effect.mapError((error) =>
        error instanceof LineCredentialRefused
          ? new CredentialRejected({ grant: "bot", cause: error })
          : (error as Exclude<E, LineCredentialRefused>),
      ),
      clock ? Effect.provideService(Clock.Clock, clock) : (self) => self,
    );
}

/** Runs a call for what still takes promises. */
function runner(clock: Clock.Clock | undefined) {
  const call = calls(clock);
  return <A, E>(effect: Effect.Effect<A, E>, options?: { signal?: AbortSignal }): Promise<A> =>
    Effect.runPromise(call(effect), options);
}

function apiMaker(deps: LineDescriptorDeps): (credentials: LineCredentials) => LineApi {
  return deps.apiOf ?? ((credentials) => lineApi(credentials, { apiUrl: deps.apiUrl }));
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
export const lineSelfCheck = Effect.fn("lineSelfCheck")(function* (api: LineApi, basicId: string) {
  const steps: SetupViewStep[] = [];
  yield* Effect.gen(function* () {
    const endpoint = yield* api.webhookEndpoint();
    steps.push({ text: "Use webhook is on", done: endpoint?.active === true });
    const test = endpoint?.active ? yield* api.testWebhook() : null;
    if (test) steps.push({ text: "LINE reaches Rome", done: test.success });
  }).pipe(
    catchFailure((error) =>
      Effect.sync(() => {
        log.warn("line self-check could not read the webhook", { error: describe(error) });
        steps.push({ text: "Use webhook is on", done: false });
      }),
    ),
  );
  for (const setting of lineSettingsToCheck(basicId)) {
    steps.push({
      text: setting.text,
      ...(setting.page && setting.url ? { link: { label: setting.page, url: setting.url } } : {}),
    });
  }
  const view: SetupView = { title: "LINE connected", steps };
  return view;
});

export function makeLineSetup(deps: LineDescriptorDeps): SetupFn {
  const apiOf = apiMaker(deps);
  const call = calls(deps.clock);
  return Effect.fnUntraced(function* (interact, ctx) {
    const webhookUrl = yield* promised(() => deps.webhookUrl());
    if (!webhookUrl)
      return yield* Effect.fail(
        new Error("Rome can't receive LINE messages yet. Try again in a minute."),
      );
    return yield* askUntil(
      interact,
      {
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
      },
      Effect.fnUntraced(
        function* (answers) {
          const credentials = {
            channelId: (answers.channelId ?? "").trim(),
            channelSecret: (answers.channelSecret ?? "").trim(),
          };
          const api = apiOf(credentials);
          const bot = yield* ctx.step("line-bot-info", call(api.botInfo()));
          yield* ctx.step(
            "line-webhook",
            call(api.setWebhookEndpoint(accountUrlOf(webhookUrl, bot.userId))),
          );
          return {
            credential: {
              material: { ...credentials, botUserId: bot.userId } satisfies LineMaterial,
              expiresAt: "never" as const,
            },
            profile: lineGrantProfileSchema.parse({
              botUserId: bot.userId,
              basicId: bot.basicId,
              displayName: bot.displayName,
            }),
            summary: yield* ctx.step("line-self-check", call(lineSelfCheck(api, bot.basicId))),
          };
        },
        Effect.mapError((error) =>
          error instanceof CredentialRejected
            ? new Error("LINE didn't accept this Channel ID and secret.")
            : error,
        ),
      ),
    );
  });
}

function lineScheme(): AuthScheme {
  return {
    // A refused id and secret need the guardian to paste them again.
    renew: guardianOnly,
  };
}

export function createLineDescriptor(deps: LineDescriptorDeps): ConnectionDescriptor {
  const apiOf = apiMaker(deps);
  const call = calls(deps.clock);
  const run = runner(deps.clock);
  const now = () => deps.clock?.currentTimeMillisUnsafe() ?? Date.now();
  const scheme = lineScheme();
  scheme.setup = makeLineSetup(deps);
  return {
    connectionKind: LINE_KIND,
    label: "LINE",
    needsRomeCloud: false,
    agentSummary:
      "An official account that people message, and Rome answers. It cannot read the guardian's own LINE chats.",
    // Finished on the dashboard: its setup asks for the channel's id and secret in a form.
    finishesOn: "web",
    reviveProfile: toLineDisplay,
    accountIdOf: (record) =>
      typeof record.botUserId === "string" && record.botUserId ? record.botUserId : null,
    grant: "bot",
    auth: scheme,
    capabilities: {
      messaging: messagingAdapter({
        whose: "rome",
        chatRules: SESSION_RESET_ONLY_CHAT_RULES,
        features: ["typing", "attachments", "directChats"],
        createClient(cred, kit) {
          const material = materialOf(cred.material);
          const api = apiOf(material);
          const adapter = new LineAdapter({
            api,
            channelSecret: material.channelSecret,
            botUserId: material.botUserId,
          });
          let tellRejected: ((fault: CredentialRejected) => void) | null = null;
          /** The receiving's, null while it is stopped. */
          let scope: Scope.Scope | null = null;

          let webhookOff = false;
          let basicId: string | null = null;
          let lastRead = Number.NEGATIVE_INFINITY;
          let reading = false;

          // The mailbox's address can change, and an account set up before
          // accounts had their own path posts to the kind's endpoint, so each
          // start points LINE at the account's own path when it is elsewhere.
          // Later reads leave the endpoint alone. The guardian can turn Use
          // webhook off in LINE at any time, so it is read again from time to
          // time (docs/design/connections.md).
          const readWebhook = (point: boolean) =>
            Effect.suspend(() => (reading ? Effect.void : readOnce(point)));
          const readOnce = (point: boolean) =>
            Effect.gen(function* () {
              reading = true;
              lastRead = yield* Clock.currentTimeMillis;
              const endpoint = yield* Effect.tryPromise({
                try: () => deps.webhookUrl(),
                catch: (error) => error,
              });
              if (!endpoint) return;
              const webhookUrl = accountUrlOf(endpoint, material.botUserId);
              let current = yield* api.webhookEndpoint();
              if (point && current?.endpoint !== webhookUrl) {
                yield* api.setWebhookEndpoint(webhookUrl);
                current = yield* api.webhookEndpoint();
              }
              webhookOff = current?.active === false;
              if (webhookOff && basicId === null) basicId = (yield* api.botInfo()).basicId;
            }).pipe(
              // Anything but a stop, a bug in reading LINE's answer included,
              // is logged, and the next read runs on time.
              catchFailure((error) =>
                Effect.sync(() => {
                  if (error instanceof LineCredentialRefused) {
                    tellRejected?.(new CredentialRejected({ grant: "bot", cause: error }));
                    return;
                  }
                  log.warn("line webhook check failed", { error: describe(error) });
                }),
              ),
              Effect.ensuring(Effect.sync(() => (reading = false))),
            );

          return {
            // Every message comes through the mailbox, read here and
            // delivered by Connections, which tells the mailbox only once
            // Chats has it on record (connections/mailbox.ts).
            receive: (_deliver, rejected) =>
              call(
                Effect.gen(function* () {
                  tellRejected = rejected;
                  yield* Effect.acquireRelease(
                    Effect.sync(() => deps.claimMailbox?.()),
                    (release) => Effect.sync(() => release?.()),
                  );
                  yield* kit.registerMailboxReader((request) =>
                    call(
                      adapter.read(
                        request.body ?? new Uint8Array(0),
                        headerOf(request.headers, LINE_SIGNATURE_HEADER) ?? "",
                      ),
                    ),
                  );
                  scope = yield* Effect.scope;
                  yield* Effect.addFinalizer(() => Effect.sync(() => (scope = null)));
                  yield* readWebhook(true);
                  return yield* Effect.sleep(WEBHOOK_REREAD_MS).pipe(
                    Effect.andThen(readWebhook(false)),
                    Effect.forever,
                  );
                }),
              ),
            status: {
              settingsToCheck: () => lineSettingsToCheck(basicIdOf(kit.profile)),
              chatLink() {
                const named = basicIdOf(kit.profile);
                return named ? lineChatLink(named) : null;
              },
              neededSettings(): NeededSetting[] {
                if (!webhookOff) return [];
                // While it is off, someone may be turning it on: read it again
                // soon, so the fix shows within about the dashboard's refresh.
                if (scope && now() - lastRead > WEBHOOK_RECHECK_MS) {
                  void run(Effect.asVoid(Effect.forkIn(readWebhook(false), scope)));
                }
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
            },
            typing: { show: (chatId) => call(adapter.showTyping(chatId)) },
            attachments: {
              save: (message) => call(adapter.saveIncomingAttachments(message)),
            },
            directChats: { find: (userId) => Effect.succeed(directChatOf(userId)) },
            send: (chatId, message) => call(adapter.send(chatId, message)),
          };
        },
      }),
    },
  };
}

// Rome's own Slack app connection. Channel contract: docs/architecture/channels.md.
//
// The guardian adds Rome to their Slack workspace in one sign-in: Connect,
// Slack's approve screen, done. Nothing is pasted and no Slack app is made by
// the guardian. The connection's account is the app's bot in that workspace,
// named by team id and bot user id. It takes an agent like any bot, and a new
// one starts with the Concierge. It is Rome's only connection to Slack.
//
// The Slack gateway Worker holds the app, every workspace's bot token and the
// workspace-to-instance binding (one workspace, one instance); Rome Cloud signs
// the link that adds the app. The instance holds no Slack token: its grant
// keeps the key the Worker signs its deposits with, events arrive in the
// instance's relay mailbox (`kinds/slack-app/slack-app.ts`), and replies and
// reads go through the Worker (`kinds/slack-app/web-api.ts`).

import type { ChatId } from "@rome-os/app-runtime";
import { z } from "zod";
import { createLogger } from "../../../logger.js";
import { CredentialRejected, Disconnected } from "../../errors.js";
import { isSlackCredentialError, SlackApiError } from "../slack/slack.js";
import {
  isSlackAppCredentialError,
  type SlackAppCloud,
  SlackAppRefused,
  type SlackAppWorkspace,
} from "./rome-cloud.js";
import { legacyBotToken, revokeLegacyBotToken } from "./legacy-token.js";
import { isDepositedFor } from "./deposit.js";
import { SlackAppAdapter, type SlackAppAdapterConfig } from "./slack-app.js";
import { romeCloudUnavailable, type SlackAppWebApi } from "./web-api.js";
import type { SetupFn } from "../../setup/types.js";
import { directoryPage } from "../../directory-page.js";
import type {
  AuthScheme,
  ConnectionDescriptor,
  Credential,
  ProfileDisplay,
  ProfileRecord,
  SecretRecord,
  TalkReactions,
  Talker,
} from "../../types.js";

const log = createLogger("slack-app");

export const SLACK_APP_KIND = "slack_app";

/** The grant's profile: the bot in one workspace, and who added it. */
export const slackAppGrantProfileSchema = z
  .object({
    teamId: z.string().min(1),
    workspaceName: z.string().min(1).optional(),
    botUserId: z.string().min(1),
    /** Kept by a grant made before the Slack gateway Worker. */
    appId: z.string().min(1).optional(),
    /** The workspace member who approved the app. */
    installerUserId: z.string().min(1).optional(),
  })
  .strict();
export type SlackAppGrantProfile = z.infer<typeof slackAppGrantProfileSchema>;

/** The grant's material: the workspace and bot it answers as, and the key the
 *  Worker signs this instance's deposits with. No Slack token. */
export interface SlackAppMaterial extends SecretRecord {
  teamId: string;
  botUserId: string;
  depositKey: string;
}

/** What a grant made before the Slack gateway Worker says: it held Slack's
 *  token on the instance, which Rome no longer keeps. */
export const REAPPROVE_FOR_GATEWAY =
  "Rome's Slack app now keeps its Slack token in Rome Cloud. Approve the app again from Slack in Settings › Connections.";

export function toSlackAppDisplay(profile: SlackAppGrantProfile): ProfileDisplay {
  return Object.freeze({
    displayName: profile.workspaceName ? `Rome (${profile.workspaceName})` : "Rome",
    handle: undefined,
    email: undefined,
    avatarUrl: undefined,
  });
}

/** The bot is named by its workspace and its bot user, since Slack issues
 *  user ids per workspace. */
export function slackAppAccountId(record: ProfileRecord): string | null {
  const { teamId, botUserId } = record;
  return typeof teamId === "string" && teamId && typeof botUserId === "string" && botUserId
    ? `${teamId}/${botUserId}`
    : null;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The grant's material, or null for a grant made before the Worker, which
 *  held a Slack token and no deposit key. */
function materialOf(material: unknown): SlackAppMaterial | null {
  const record = material as Partial<SlackAppMaterial> | null;
  if (
    typeof record?.teamId !== "string" ||
    typeof record.botUserId !== "string" ||
    typeof record.depositKey !== "string" ||
    !record.depositKey
  ) {
    return null;
  }
  return { teamId: record.teamId, botUserId: record.botUserId, depositKey: record.depositKey };
}

/** What Slack, or the Worker, answers a reaction this workspace's app may
 *  not make: a token approved before the app asked for `reactions:write`, or
 *  a Worker that does not yet make Slack's reaction calls. */
const REACTIONS_REFUSED = new Set(["missing_scope", "method_not_allowed"]);

/** How long a start that could not learn the key waits before asking again,
 *  doubling up to the most. */
export const KEY_RETRY_MS = 5_000;
export const KEY_RETRY_MAX_MS = 5 * 60_000;

/** How often the setup asks the Worker whether Slack's approve screen was
 *  passed, and for how long: Rome Cloud's link lasts ten minutes. */
const APPROVAL_POLL_MS = 2_000;
const APPROVAL_LIMIT_MS = 10 * 60 * 1000;
/** How long after approval a setup's hold outlasts it, for its grant to make
 *  the connection that then takes the held frames. */
const SETUP_COMMIT_MS = 5_000;

export interface SlackAppSetupDeps {
  cloud: SlackAppCloud;
  /** The public address of this instance's relay mailbox, or null while Rome
   *  Cloud has not given one. Read on each connect. */
  depositUrl: () => Promise<string | null>;
  /** How often and how long the setup waits for Slack's approval. */
  approval?: { pollMs: number; limitMs: number };
  /** Has the mailbox hold Slack frames while the setup waits for approval,
   *  within the drain's retry budget; the returned function lets go. */
  holdSlackFrames?: () => () => void;
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** The workspace bound to this instance since `before` was listed: a new one,
 *  or one bound again by approving the app once more. */
async function approved(
  cloud: SlackAppCloud,
  before: SlackAppWorkspace[],
  approval: { pollMs: number; limitMs: number },
  signal: AbortSignal,
): Promise<SlackAppWorkspace> {
  const boundAt = new Map(before.map((workspace) => [workspace.teamId, workspace.boundAt]));
  const until = Date.now() + approval.limitMs;
  while (Date.now() < until) {
    await wait(approval.pollMs, signal);
    let now: SlackAppWorkspace[];
    try {
      now = await cloud.workspaces(signal);
    } catch (error) {
      if (signal.aborted || isSlackAppCredentialError(error)) throw error;
      log.warn("slack app setup could not list workspaces; asking again", {
        error: describe(error),
      });
      continue;
    }
    const added = now.find((workspace) => workspace.boundAt > (boundAt.get(workspace.teamId) ?? 0));
    if (added) return added;
  }
  throw new Error("Slack was not added. Press Connect again when you are ready.");
}

/**
 * Connect, as one coroutine: tell the Worker where this instance's mailbox is,
 * send the guardian to Slack's approve screen through Rome Cloud's link, and
 * wait for the Worker to hold the workspace. No form. The member who approved
 * is mapped as the guardian on this connection, so their direct messages are
 * the guardian's from the first one.
 */
export function makeSlackAppSetup(deps: SlackAppSetupDeps): SetupFn {
  return async (interact, ctx) => {
    const depositUrl = await deps.depositUrl();
    if (!depositUrl)
      throw new Error("Rome can't receive Slack messages yet. Try again in a minute.");
    let workspace: SlackAppWorkspace;
    let depositKey: string;
    let release: (() => void) | undefined;
    try {
      const connected = await ctx.step("slack-app-connect", (signal) =>
        deps.cloud.connect(depositUrl, signal),
      );
      depositKey = connected.depositKey;
      // From here the Worker may deposit this workspace's events.
      release = deps.holdSlackFrames?.();
      const url = await ctx.step("slack-app-install-url", (signal) =>
        deps.cloud.installUrl(signal, ctx.startedBy),
      );
      interact.show({
        title: "Add Rome to Slack",
        body: [
          "Approve Rome's Slack app for your workspace in Slack. This page moves on once Slack says it is added.",
        ],
        links: [{ label: "Open Slack", url }],
        progress: true,
      });
      workspace = await ctx.step("slack-app-approved", (signal) =>
        approved(
          deps.cloud,
          connected.workspaces,
          deps.approval ?? { pollMs: APPROVAL_POLL_MS, limitMs: APPROVAL_LIMIT_MS },
          signal,
        ),
      );
    } catch (error) {
      // Failed, cancelled, out of time or Rome stopping: no connection will
      // take what is held.
      release?.();
      // The Worker's and Rome Cloud's refusals are written for the guardian.
      if (error instanceof SlackAppRefused) throw new Error(error.message);
      throw error;
    }
    if (release) setTimeout(release, SETUP_COMMIT_MS).unref?.();

    const profile = slackAppGrantProfileSchema.parse({
      teamId: workspace.teamId,
      botUserId: workspace.botUserId,
      ...(workspace.teamName ? { workspaceName: workspace.teamName } : {}),
      ...(workspace.installerUserId ? { installerUserId: workspace.installerUserId } : {}),
    });
    const material: SlackAppMaterial = {
      teamId: workspace.teamId,
      botUserId: workspace.botUserId,
      depositKey,
    };
    const name = workspace.teamName || "your workspace";
    return {
      credential: { material, expiresAt: "never" },
      profile,
      ...(workspace.installerUserId
        ? {
            connectedBy: { id: `${workspace.teamId}/${workspace.installerUserId}` },
          }
        : {}),
      summary: {
        title: "Slack connected",
        body: [`Rome is in ${name}. Send it a direct message in Slack.`],
      },
    };
  };
}

/** Give access through the setup only. Without the guardian the grant cannot
 *  be renewed: a workspace the Worker let go needs the same sign-in again. */
function slackAppScheme(): AuthScheme {
  return {
    async obtain(): Promise<Credential> {
      throw new Error("Rome's Slack app is connected through its setup, not a headless obtain().");
    },
    async renew() {
      return "needs-fix";
    },
  };
}

export interface SlackAppDescriptorDeps {
  api: SlackAppWebApi;
  cloud: SlackAppCloud;
  /** The public address of this instance's relay mailbox, or null while Rome
   *  Cloud has not given one. */
  depositUrl: () => Promise<string | null>;
  /** Has the instance's mailbox drained while the connection runs; the
   *  returned function lets go. */
  claimMailbox?: () => () => void;
  /** Has the mailbox hold Slack frames while a setup waits for approval. */
  holdSlackFrames?: () => () => void;
  approval?: { pollMs: number; limitMs: number };
  /** Takes a Slack account a person connected through Rome Cloud, and
   *  answers the words to send that account, or null for none. Whose an
   *  account is lives outside Connections. */
  accountLinked?: SlackAppAdapterConfig["accountLinked"];
  /** Revokes a token a grant from before the Worker holds (tests). */
  revokeLegacyToken?: (token: string, signal: AbortSignal) => Promise<string | null>;
}

export function makeSlackAppDescriptor(deps: SlackAppDescriptorDeps): ConnectionDescriptor {
  const scheme = slackAppScheme();
  scheme.setup = makeSlackAppSetup(deps);
  return {
    connectionKind: SLACK_APP_KIND,
    needsRomeCloud: true,
    label: "Slack",
    // What the guardian can say once connected. Every example rests on
    // something Rome does today (wiring/connection-kinds.test.ts names it).
    intro: {
      examples: [
        { en: "@Rome or DM it in Slack", "zh-CN": "在 Slack 里 @Rome 或私聊它" },
        {
          en: "Add Rome to #channel and have it sum up today's talk",
          "zh-CN": "把 Rome 拉进 #频道，让它总结今天的讨论",
        },
      ],
    },
    // Phase 1 connects one workspace. Adding another goes through a setup
    // that waits for whichever workspace is approved next.
    reviveProfile: (record) => toSlackAppDisplay(slackAppGrantProfileSchema.parse(record)),
    accountIdOf: (record) => slackAppAccountId(record),
    link: "own_account",
    // A new workspace answers as the guardian's Concierge from its first
    // message (docs/adrs/channels-and-connectors-are-one-connection.md).
    startsWithConcierge: true,
    // An official app offers no chat rules: every chat runs at the defaults.
    chatRules: { offers: [] },
    // A task chat sends, reads and searches Slack through the connector's
    // proxy, which makes its calls through this connection's talker with the
    // bot grant.
    actsWithGrant: true,
    grant: "bot",
    auth: scheme,
    // The Worker revokes each of this instance's tokens at Slack and lets go
    // of its workspaces, so another Rome may connect them. Removing the app in
    // Slack does neither on the instance's side, so a fix through the same
    // sign-in returns the same connection. A grant from before the Worker
    // also holds a token of its own, revoked here at Slack; the token goes
    // with the grant whatever Slack answers.
    async onDisconnect(grant, { signal }) {
      const legacy = legacyBotToken(grant.material);
      if (legacy) {
        const failed = await (deps.revokeLegacyToken ?? revokeLegacyBotToken)(legacy, signal);
        if (failed) log.warn("Slack did not revoke a token Rome held before", { reason: failed });
      }
      try {
        await deps.cloud.disconnect(signal);
      } catch (error) {
        throw new Error(`Rome's Slack service did not let go of this Rome (${describe(error)})`);
      }
    },
    capabilities: {
      talker: {
        // Every read asks Slack (slack-app/timeline.ts).
        reads: true,
        build(cred, kit): Talker {
          const material = materialOf(cred.material);
          if (!material) {
            // A grant from before the Worker held Slack's token on the
            // instance. Nothing here can use it: the connection says it needs
            // approving again.
            const refused = new CredentialRejected({
              grant: "bot",
              cause: new SlackApiError("not_authed", REAPPROVE_FOR_GATEWAY),
            });
            return {
              start(_deliver, fault): void {
                queueMicrotask(() => fault(refused));
              },
              stop() {},
              async send() {
                throw refused;
              },
            };
          }
          let faultSink: ((err: CredentialRejected | Disconnected) => void) | null = null;
          const routeFault = (cause: unknown, kind?: "credential" | "transport"): void => {
            const credential = kind ? kind === "credential" : isSlackCredentialError(cause);
            faultSink?.(
              credential
                ? new CredentialRejected({ grant: "bot", cause })
                : new Disconnected(cause),
            );
          };
          const holds = (workspaces: SlackAppWorkspace[]) =>
            workspaces.some(
              (workspace) =>
                workspace.teamId === material.teamId && workspace.botUserId === material.botUserId,
            );
          let depositKey = material.depositKey;
          const adapter = new SlackAppAdapter({
            channel: SLACK_APP_KIND,
            teamId: material.teamId,
            botUserId: material.botUserId,
            depositKey,
            api: deps.api,
            bound: async () => holds(await deps.cloud.workspaces()),
            ...(deps.accountLinked ? { accountLinked: deps.accountLinked } : {}),
            onFault: ({ kind, cause }) => routeFault(cause, kind),
          });
          let unregister: (() => void) | null = null;
          let releaseMailbox: (() => void) | null = null;

          // Each start tells the Worker where this instance's mailbox is now,
          // and checks it still holds the workspace for this instance. The
          // Worker keeps the key across connects and makes a new one only
          // after it forgot this instance. The newest key this grant was
          // given is kept as the capability's own state, and only as a cache:
          // the Worker gives it again on the next start, so a save that fails
          // loses nothing. A failure to reach the Worker keeps the newest key
          // known, which still checks what the mailbox holds.
          const useCached = async () => {
            const cached = await kit.privateState.load().catch(() => null);
            if (typeof cached?.depositKey === "string" && cached.depositKey) {
              depositKey = cached.depositKey;
              adapter.setDepositKey(depositKey);
            }
          };
          // Whether Rome Cloud has said which key it signs with since start.
          let keyConfirmed = false;
          // Ended by stop: nothing asked after it lands.
          const life = new AbortController();
          const refresh = async () => {
            try {
              const depositUrl = await deps.depositUrl();
              if (life.signal.aborted) return;
              // With no mailbox address, Rome Cloud deposits nothing.
              if (!depositUrl) {
                keyConfirmed = true;
                return;
              }
              const connected = await deps.cloud.connect(depositUrl, life.signal);
              if (life.signal.aborted) return;
              keyConfirmed = true;
              if (!holds(connected.workspaces)) {
                routeFault(
                  new SlackApiError(
                    "app_uninstalled",
                    "Rome Cloud no longer holds this Slack workspace for this Rome.",
                  ),
                  "credential",
                );
                return;
              }
              if (connected.depositKey === depositKey) return;
              depositKey = connected.depositKey;
              adapter.setDepositKey(depositKey);
              void kit.privateState.save({ depositKey }).catch((error: unknown) => {
                log.warn("could not keep the new Slack key; the next start asks again", {
                  error: describe(error),
                });
              });
            } catch (error) {
              if (life.signal.aborted) return;
              // This Rome's own token refused, or not linked: its link to
              // Rome Cloud, retried, never Slack needing approval again.
              if (isSlackAppCredentialError(error)) {
                log.warn("Rome Cloud did not take this Rome's token for Slack", {
                  error: describe(error),
                });
                routeFault(romeCloudUnavailable(), "transport");
                return;
              }
              log.warn("slack connect on start failed; keeping the newest key known", {
                error: describe(error),
              });
            }
          };

          // Asked again while Rome Cloud has not said which key it signs
          // with, so the requests the mailbox keeps meanwhile are read once it
          // does. Stopping ends it.
          let asking: ReturnType<typeof setTimeout> | null = null;
          const refreshUntilConfirmed = async (attempt = 0): Promise<void> => {
            if (life.signal.aborted) return;
            await refresh();
            if (keyConfirmed || life.signal.aborted) return;
            asking = setTimeout(
              () => void refreshUntilConfirmed(attempt + 1),
              Math.min(KEY_RETRY_MS * 2 ** attempt, KEY_RETRY_MAX_MS),
            );
            asking.unref?.();
          };

          // Refused once, the app takes no reaction until its grant is built
          // again, as when the workspace approves the app again, so a failure
          // is said as a reply and the Concierge answers in words
          // (docs/domains/chats.md#status).
          let reactionsRefused = false;
          const reacting = async (react: () => Promise<void>) => {
            try {
              await react();
            } catch (error) {
              if (isSlackCredentialError(error)) {
                throw new CredentialRejected({ grant: "bot", cause: error });
              }
              if (error instanceof SlackApiError && REACTIONS_REFUSED.has(error.code)) {
                if (!reactionsRefused) {
                  log.warn(
                    "Slack refused the app's reactions; taking none until it is approved again",
                    { code: error.code },
                  );
                }
                reactionsRefused = true;
              }
              throw error;
            }
          };
          const reactions: TalkReactions = {
            add: (chatId, messageId, emoji) =>
              reacting(() => adapter.react(chatId, messageId, emoji)),
            remove: (chatId, messageId, emoji) =>
              reacting(() => adapter.unreact(chatId, messageId, emoji)),
          };

          return {
            // Every message comes through the mailbox, read here and
            // delivered by Connections, which tells the mailbox only once
            // Chats has it on record (connections/mailbox.ts).
            start(_deliver, fault): void {
              faultSink = fault;
              adapter.start();
              // A frame is checked with the kept key once it is loaded. Until
              // Rome Cloud has said which key it signs with, a frame signed
              // with another key may be signed with that one, so it stays in
              // the mailbox to come again, also after a start that could not
              // reach Rome Cloud.
              const cached = useCached();
              unregister = kit.registerMailboxReader(async (request) => {
                await cached;
                // The key the frame is checked with, and whether Rome Cloud
                // had said it then.
                const key = depositKey;
                const confirmed = keyConfirmed;
                const read = await adapter.read(request);
                // Only a frame that key does not verify waits; one for
                // another workspace is another connection's.
                const unverified =
                  read === "not_mine" &&
                  !confirmed &&
                  !isDepositedFor({
                    headers: request.headers,
                    body: request.body ?? new Uint8Array(0),
                    depositKey: key,
                  });
                return unverified ? "not_yet" : read;
              });
              // Last, so the first frame the mailbox delivers finds the ingress.
              releaseMailbox = deps.claimMailbox?.() ?? null;
              void cached.then(() => refreshUntilConfirmed());
            },
            stop() {
              life.abort();
              if (asking) clearTimeout(asking);
              asking = null;
              unregister?.();
              unregister = null;
              releaseMailbox?.();
              releaseMailbox = null;
              adapter.stop();
            },
            async send(chatId, message) {
              try {
                return await adapter.send(chatId, message);
              } catch (error) {
                if (isSlackCredentialError(error)) {
                  throw new CredentialRejected({ grant: "bot", cause: error });
                }
                throw error;
              }
            },
            history: {
              async read(chatId, read) {
                try {
                  return await adapter.readHistory(chatId, read);
                } catch (error) {
                  if (isSlackCredentialError(error)) {
                    throw new CredentialRejected({ grant: "bot", cause: error });
                  }
                  throw error;
                }
              },
            },
            // The channels the app is a member of, by name, for chat settings
            // and for an agent that names a channel.
            directory: {
              async listConversations(input) {
                const query = input.query?.replace(/^#/, "").toLocaleLowerCase();
                let channels: Awaited<ReturnType<typeof adapter.channels>>;
                try {
                  channels = await adapter.channels();
                } catch (error) {
                  if (isSlackCredentialError(error)) {
                    throw new CredentialRejected({ grant: "bot", cause: error });
                  }
                  throw error;
                }
                const page = directoryPage(
                  channels.filter(
                    (channel) => !query || channel.name.toLocaleLowerCase().includes(query),
                  ),
                  input,
                );
                return {
                  conversations: page.items.map((channel) => ({
                    ref: { connectionId: kit.connectionId, chatId: channel.id as ChatId },
                    connectionKind: SLACK_APP_KIND,
                    service: SLACK_APP_KIND,
                    kind: "channel" as const,
                    displayName: `#${channel.name}`,
                  })),
                  ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
                };
              },
            },
            // Slack offers a bot no typing indicator, so the app shows none.
            get reactions() {
              return reactionsRefused ? undefined : reactions;
            },
            directMessaging: {
              async chatFor(senderId) {
                try {
                  return await adapter.directConversationFor(senderId);
                } catch (error) {
                  if (isSlackCredentialError(error)) {
                    throw new CredentialRejected({ grant: "bot", cause: error });
                  }
                  throw error;
                }
              },
            },
            // Slack's own "Only visible to you" message, in the chat it answers.
            privateMessaging: {
              async sendOnlyTo(chatId, accountId, text, options) {
                try {
                  await adapter.sendOnlyTo(chatId, accountId, text, options);
                } catch (error) {
                  if (isSlackCredentialError(error)) {
                    throw new CredentialRejected({ grant: "bot", cause: error });
                  }
                  throw error;
                }
              },
            },
          };
        },
      },
    },
  };
}

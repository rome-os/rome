// What an agent, a routine or an app can do as Rome's Slack app in its
// workspace. The answers are spelled as Slack's own Web API spells them.

import type { ChannelMessage, ChatId } from "@rome-os/app-runtime";
import { type Context, Effect, type Scope } from "effect";
import { z } from "zod";
import { defineTool, toolData, toolError } from "../../built-in-tool.js";
import { CredentialRejected } from "../../errors.js";
import { NoAnswer, type ToolResult } from "../../service-adapter.js";
import type { TalkHistoryRead } from "../../types.js";
import type { SlackChats } from "./chats.js";
import { cannot, mayHaveRun, type SlackCredentialRefused } from "./errors.js";
import type { SlackWorkspace } from "./web-api.js";

/** A read waits up to a minute for its turn, then for Slack's answer. */
const TIMEOUT_MS = 90_000;
const DEFAULT_LIMIT = 100;
const MAX_LISTED = 200;

/** The app's account while it is open. */
export interface OpenSlack {
  chats: SlackChats;
  /** Runs on every page read, before anyone is handed it. */
  readBack(page: readonly ChannelMessage[]): Promise<void>;
  /** Slack's refusal of the sign-in in a call that still had something to
   *  answer. The next call fails with it. */
  signInRefused?: SlackCredentialRefused;
  /** Ends when the session closes. */
  closed: Effect.Effect<void>;
  services: Context.Context<SlackWorkspace | Scope.Scope>;
}

type SlackFailure =
  | Effect.Error<ReturnType<SlackChats["send"]>>
  | Effect.Error<ReturnType<SlackChats["read"]>>
  | Effect.Error<ReturnType<SlackChats["channels"]>>;

function outcomeOf(error: SlackFailure): Effect.Effect<ToolResult, CredentialRejected | NoAnswer> {
  const failed = (text: string) => Effect.succeed(toolError(text));
  if (!("_tag" in error)) return failed(error.message);
  switch (error._tag) {
    case "SlackCredentialRefused":
      return Effect.fail(new CredentialRejected({ grant: "bot", cause: error }));
    case "SlackCutShort":
      return failed(
        `Slack took the first ${error.sentParts} of this message's ${error.parts} parts, so do not send it whole again. ${
          mayHaveRun(error.cause)
            ? `Whether it took part ${error.sentParts + 1} is unknown: check the chat before you send the rest.`
            : "It took none of the rest."
        } ${error.cause.message}${
          error.cause._tag === "SlackCredentialRefused"
            ? ". Slack no longer accepts Rome's sign-in: the guardian connects Slack again in Settings before you send the rest."
            : ""
        }`,
      );
    case "SlackUnreachable":
    case "SlackRefused":
      if (mayHaveRun(error)) return Effect.fail(new NoAnswer({ cause: error }));
      return failed(
        error._tag === "SlackUnreachable"
          ? `The call was not sent to Slack. ${error.message}`
          : error.message,
      );
    default:
      return failed(error.message);
  }
}

/** `call` made in the account `slack` is, answered as a tool answers. */
const answer = <A, E extends SlackFailure>(
  slack: OpenSlack,
  call: Effect.Effect<A, E, SlackWorkspace | Scope.Scope>,
) =>
  Effect.suspend(
    (): Effect.Effect<A, E | SlackCredentialRefused, SlackWorkspace | Scope.Scope> =>
      slack.signInRefused ? Effect.fail(slack.signInRefused) : call,
  ).pipe(
    Effect.map(toolData),
    Effect.catch((error) => {
      if ("_tag" in error && error._tag === "SlackCutShort")
        if (error.cause._tag === "SlackCredentialRefused") slack.signInRefused = error.cause;
      return outcomeOf(error);
    }),
    Effect.provideContext(slack.services),
  );

/** A read that ends when the account's session does, so that it leaves the line
 *  and nothing is sent on its answer. */
const whileOpen = <A, E, R>({ closed }: OpenSlack, read: Effect.Effect<A, E, R>) =>
  Effect.raceFirst(
    read,
    Effect.andThen(
      closed,
      Effect.fail(
        cannot("Slack was disconnected or its sign-in changed before it answered. Call again."),
      ),
    ),
  );

/** A page of `chat`, read back before it is handed on. */
const pageOf = (slack: OpenSlack, chat: string, read: TalkHistoryRead) =>
  whileOpen(slack, slack.chats.read(chat as ChatId, read)).pipe(
    Effect.tap((page) =>
      Effect.tryPromise({
        try: () => slack.readBack(page),
        catch: (error) => cannot(`Could not read these messages: ${(error as Error).message}`),
      }),
    ),
  );

/** What a page says when Slack stopped taking the sign-in after answering it. */
const namesMissing = (slack: OpenSlack) =>
  slack.signInRefused
    ? {
        warning:
          "Some authors' names were not looked up, because Slack no longer accepts Rome's sign-in. The guardian connects Slack again in Settings.",
      }
    : {};

const channel = z
  .string()
  .trim()
  .min(1)
  .describe("A channel or direct message by its id, or a channel the app is in as #name.");
/** A Unix time as Slack spells it. */
const TIME = /^\d+(\.\d{1,6})?$/;
const time = z
  .string()
  .regex(TIME, "It is a Unix time such as 1700000000.000100, as a message's ts is.");
const limit = z.number().int().positive().default(DEFAULT_LIMIT);

/** A Slack `ts` in microseconds, exact where a Date keeps only milliseconds, or
 *  undefined for one that is no time. */
function microsOf(ts: string): bigint | undefined {
  if (!TIME.test(ts)) return undefined;
  const [seconds, micros = ""] = ts.split(".");
  return BigInt(seconds) * 1_000_000n + BigInt(micros.padEnd(6, "0"));
}

/** `ts` spelled as a message's own, `<seconds>.<6 digits>`. */
function messageTime(ts: string): string {
  const [seconds, micros = ""] = ts.split(".");
  return `${seconds}.${micros.padEnd(6, "0")}`;
}

/** The message's own `ts`: a reply's id names its thread first. */
const tsOf = ({ messageId }: { messageId: string }) =>
  messageId.slice(messageId.lastIndexOf(":") + 1);

function wireOf(message: ChannelMessage) {
  const threadTs = message.replyTo?.messageId;
  return {
    type: "message",
    ts: tsOf(message),
    user: message.senderId.slice(message.senderId.indexOf("/") + 1),
    text: message.text,
    ...(threadTs ? { thread_ts: threadTs } : {}),
    ...(message.senderDisplayName ? { user_name: message.senderDisplayName } : {}),
    ...(message.direction === "outbound" ? { from_rome: true } : {}),
  };
}

const sendMessage = defineTool({
  name: "send_message",
  description:
    "Send a message in Slack as Rome's Slack app, at the top of a channel or direct message, or in a thread with thread_ts. Answers the message's ts.",
  annotations: { readOnlyHint: false },
  rome: { timeoutMs: TIMEOUT_MS },
  input: z.strictObject({
    channel,
    text: z.string().trim().min(1).describe("The message, in Markdown."),
    thread_ts: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe("The ts of the thread's first message."),
  }),
  run: (slack: OpenSlack, { channel, text, thread_ts }) =>
    answer(
      slack,
      // A channel's name is looked up first, so that a lookup that fails is known
      // to have sent nothing.
      whileOpen(
        slack,
        slack.chats.resolveNow(thread_ts ? `${channel}:${thread_ts}` : channel),
      ).pipe(
        Effect.mapError((error) =>
          error._tag === "SlackCredentialRefused"
            ? error
            : cannot(`Nothing was sent. ${error.message}`),
        ),
        Effect.flatMap((chatId) => slack.chats.send(chatId, { text })),
        Effect.map(({ messageId }) => ({ channel, ts: messageId ? tsOf({ messageId }) : null })),
      ),
    ),
});

const readChannel = defineTool({
  name: "read_channel",
  description:
    "Read a channel's or direct message's messages from Slack, newest first, without the replies inside threads. Slack lets Rome read about 15 messages a minute, so a call can wait up to a minute and answer fewer than limit. While has_more is true, read on with latest set to the oldest ts.",
  annotations: { readOnlyHint: true },
  rome: { timeoutMs: TIMEOUT_MS },
  input: z.strictObject({
    channel,
    limit,
    latest: time.optional().describe("Only messages before this ts."),
    oldest: time.optional().describe("Only messages after this ts."),
  }),
  run: (slack: OpenSlack, { channel, limit, latest, oldest }) =>
    answer(
      slack,
      pageOf(slack, channel, {
        limit,
        ...(latest ? { olderThan: messageTime(latest) } : {}),
        ...(oldest ? { since: new Date(Number(oldest) * 1_000) } : {}),
      }).pipe(
        Effect.map((page) => {
          // `since` holds milliseconds and includes its bound, while `oldest`
          // is exact to the microsecond and excludes its own.
          const after = oldest ? microsOf(oldest) : undefined;
          const messages = page.filter((message) => {
            const at = microsOf(tsOf(message));
            return after === undefined || at === undefined || at > after;
          });
          return {
            messages: messages.map(wireOf),
            // A page can hold fewer than `limit` with more before it. Only an
            // empty one, or one that reached `oldest`, says nothing is left.
            has_more: messages.length > 0 && messages.length === page.length,
            ...namesMissing(slack),
          };
        }),
      ),
    ),
});

const readThread = defineTool({
  name: "read_thread",
  description:
    "Read a thread from Slack, oldest first, its first message included. Slack lets Rome read about 15 messages a minute, so a call can wait up to a minute and answer fewer than limit. Read on with cursor set to response_metadata.next_cursor until a page comes back empty.",
  annotations: { readOnlyHint: true },
  rome: { timeoutMs: TIMEOUT_MS },
  input: z.strictObject({
    channel,
    ts: z.string().trim().min(1).describe("The ts of the thread's first message."),
    limit,
    cursor: time.optional().describe("Only messages after this ts."),
  }),
  run: (slack: OpenSlack, { channel, ts, limit, cursor }) =>
    answer(
      slack,
      pageOf(slack, `${channel}:${ts}`, {
        limit,
        ...(cursor ? { newerThan: messageTime(cursor) } : {}),
      }).pipe(
        Effect.map((page) => ({
          messages: page.map(wireOf).reverse(),
          has_more: page.length > 0,
          response_metadata: { next_cursor: page[0] ? tsOf(page[0]) : "" },
          ...namesMissing(slack),
        })),
      ),
    ),
});

const listChannels = defineTool({
  name: "list_channels",
  description:
    "List the channels Rome's Slack app is a member of, public and private, by name. Someone in Slack adds it to another with /invite.",
  annotations: { readOnlyHint: true },
  rome: { timeoutMs: TIMEOUT_MS },
  input: z.strictObject({
    query: z.string().trim().optional().describe("Only channels whose name holds this."),
    limit: limit.describe(`At most ${MAX_LISTED}.`),
    cursor: z.string().optional().describe("The next_cursor of the page before."),
  }),
  run: (slack: OpenSlack, { limit, ...input }) =>
    answer(
      slack,
      whileOpen(slack, slack.chats.channels({ ...input, limit: Math.min(limit, MAX_LISTED) })).pipe(
        Effect.map(({ items, nextCursor }) => ({
          channels: items.map(({ id, name }) => ({ id, name, is_member: true })),
          response_metadata: { next_cursor: nextCursor ?? "" },
        })),
      ),
    ),
});

export const slackTools = [sendMessage, readChannel, readThread, listChannels];

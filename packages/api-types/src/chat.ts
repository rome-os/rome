// WebChat transcript part wire types: the parts core stores as a message's
// content, re-exported so web reads the same union core writes.

import type { MessagePart } from "@rome-os/app-runtime";
import { z } from "zod";
import type { ConciergeConnectEntry } from "./concierge.js";
import type { AboutLanguage } from "./connection-about.js";
import type { TraceErrorEvent } from "./trace-segments.js";

export type {
  ApprovalCardStatus,
  MessagePart,
  PreviewPayload,
  RoutineDraftSpec,
} from "@rome-os/app-runtime";

// The check core runs before it stores a described card, so a reader can run
// it again on the stored part before drawing it or calling the app, and the
// rules every reader draws a card by.
export {
  checkWidgetUi,
  isWidgetAppPath,
  isWidgetHref,
  WIDGET_UI_CHART_MAX_POINTS,
  type WidgetUiIcon,
  widgetStatTone,
} from "@rome-os/app-runtime";

/**
 * What kind a dashboard chat is, in the words of docs/domains/chats.md#chat-kind.
 * Core decides it, and every client reads it off the chat: `main` is any
 * owner's main chat, and a fork of a Concierge chat is a `topic`.
 */
export type ChatKind = "main" | "topic" | "task" | "fork" | "common" | "visitor";

/** Error core stores as a turn's assistant content when model resolution fails
 * before the turn runs. It carries the trace error event's fields. */
export type StoredErrorPart = Pick<
  TraceErrorEvent,
  "type" | "error" | "code" | "provider" | "reason"
>;

/** The task chat a forwarded message came from. `title` is the chat's name
 * when it was forwarded. */
export interface ForwardedFrom {
  chatId: string;
  title: string;
}

/** A text part as WebChat stores it. `format` is a display hint only the
 * `say` tool sets: `long` shows the text as one long message, `bubble` or
 * absent as a chat bubble where the chat shows bubbles. `forwardedFrom` marks
 * text forwarded word for word from a task chat. Stored messages carry it and
 * older clients read it, but Rome writes it on no new text message: a
 * forwarded card carries it on its widget part. */
export type WebchatTextPart = Extract<MessagePart, { type: "text" }> & {
  format?: "bubble" | "long";
  forwardedFrom?: ForwardedFrom;
};

/** A widget part as WebChat stores it. `forwardedFrom` is set only on an
 * agent card forwarded as it is from a task chat, the card that chat's final
 * answer showed (docs/domains/chats.md#agent-card). */
export type WebchatWidgetPart = Extract<MessagePart, { type: "widget" }> & {
  forwardedFrom?: ForwardedFrom;
};

/** A card for a chat that another agent's tool started on the guardian's
 * behalf. The chat's live status is read from the chat itself. */
export interface TaskChatPart {
  type: "task_chat";
  chatId: string;
  title: string;
  /**
   * What the card shows: `task`, the task card (its title, status, Stop and
   * Open), or `ask`, the task's question or approval alone. A card from
   * before has none, and shows the task card with its waiting question or
   * approval inside.
   */
  show?: "task" | "ask";
  /**
   * The question or approval an `ask` card shows: what its task waited on
   * when the card was said. An `ask` card from before has none, and shows
   * the newest one its task chat had asked by then.
   */
  waitedOn?: TaskChatWaitedOn;
  /**
   * The question or approval the card shows and how it ended, filled in by
   * Rome when it hands the message out: never stored, so it is always
   * current. Absent from a stored part, from a `task` card, and from servers
   * before it.
   */
  card?: TaskCard;
}

/** A question by its tool use id and the message that holds it, or an approval by its id. */
export type TaskChatWaitedOn =
  | { kind: "question"; id: string; messageId: string }
  | { kind: "approval"; id: string };

/** How a card is drawn: the component a pending interaction names, with its props. */
export interface TaskCardRender {
  builtin?: boolean;
  componentId: string;
  props?: Record<string, unknown>;
  /** The card described as data, which readers that know it draw. */
  ui?: unknown;
}

/** How a task's question ended, once it did. */
export type TaskQuestionOutcome =
  | {
      kind: "answered";
      /** The answer as one line, such as "Warm, Plain", and what the card sent. */
      answer: { text: string; output: Record<string, unknown> };
    }
  | { kind: "dismissed" };

/** How a task's approval was decided, once it was. */
export type TaskApprovalOutcome =
  | {
      kind: "approved";
      /** How the approved action's run went, once it was queued; an older Rome leaves it out. */
      execution?: { state: "queued" | "running" | "succeeded" | "failed" };
    }
  | { kind: "rejected" }
  | { kind: "turned_down"; reason: "no_response" | "task_stopped" };

/**
 * The question or approval a task card in a Concierge chat shows: the one its
 * task chat waited on when the card was said (docs/domains/chats.md#task).
 * `since` is when it was asked, epoch milliseconds. `unavailable` is a card
 * Rome could not find, as when its task chat is gone.
 */
export type TaskCard =
  | {
      kind: "question";
      /** The tool use id the answer is sent to. */
      id: string;
      messageId: string;
      render: TaskCardRender | null;
      since: number;
      /** Nobody answered it in time: its wait ran out. It takes no answer; read-only, it says it expired. */
      expired: boolean;
      outcome?: TaskQuestionOutcome;
      /** See {@link TaskCardClosed}. */
      closed?: TaskCardClosed;
    }
  | {
      kind: "approval";
      id: string;
      /** What it asks, as its preview's title or its description. */
      title: string;
      actionName?: string;
      /** The approval's own preview, as the approval card draws it. */
      preview?: unknown;
      since: number;
      outcome?: TaskApprovalOutcome;
      /** See {@link TaskCardClosed}. */
      closed?: TaskCardClosed;
    }
  | { kind: "unavailable" };

/**
 * `closed` on a question or approval card: true when its task ended (done,
 * failed, stopped, or no response) while the card had no `outcome`, an
 * expired question included, so it waits on no one and takes no answer.
 * False while the task runs, and once the card has an outcome, which says how
 * it ended. A task that starts again sets it false again. Absent from servers
 * before it. A card waits for its owner when it has no `outcome`, is not
 * `expired`, and is not `closed`; any other card is read-only.
 */
export type TaskCardClosed = boolean;

/**
 * Live event `chat_card_settled`: a task's question or approval that a card
 * shows was answered, dismissed, decided or turned down, or ran out of time.
 * A client replaces the `card` of every `task_chat` part whose card has this
 * kind and id.
 */
export interface ChatCardSettledEvent {
  /** The Concierge chat the event is for. */
  sessionId: string;
  card: Exclude<TaskCard, { kind: "unavailable" }>;
}

/** A card that connects a service for the guardian. `connect` is the service's
 * entry from the Concierge's connector list, which says how the client starts
 * connecting it. Only the host writes one: the client acts on its `connect`. */
export interface ConnectCardPart {
  type: "connect_card";
  service: string;
  label: string;
  /** The id of the service's mark, as the connector list gave it. A card
   * written before it existed has none. */
  icon?: string | null;
  /** The mark's URLs, as the connector list gave them. A card written
   * before they existed has none. */
  iconUrl?: string | null;
  iconDarkUrl?: string;
  connect: ConciergeConnectEntry;
}

/** Longest `text` a {@link ReplyToPart} keeps; core truncates longer snapshots with an ellipsis. */
export const REPLY_TO_TEXT_MAX_LENGTH = 1000;

/** The message a message replies to, the owner's or the agent's, snapshotted
 * when it was sent. It is the first part of the reply, so the quote stays whole
 * after the original leaves the transcript. `text` is the quoted selection or
 * the whole message. */
export interface ReplyToPart {
  type: "reply_to";
  messageId: string;
  author: "guardian" | "agent" | "automated";
  name?: string;
  text: string;
}

/** Most comments one message carries, and most quotes one comment carries. */
export const MAX_COMMENTS = 10;
export const MAX_COMMENT_QUOTES = 10;

/** One span of one message that a {@link CommentPart} quotes, snapshotted when sent. */
export type CommentQuote = Omit<ReplyToPart, "type">;

/** The owner's comment on text they selected in the chat, sent with their
 * message. A selection across several messages quotes each message's part of
 * it, and the one `note` is about all of them. `note` may be empty. */
export interface CommentPart {
  type: "comment";
  quotes: CommentQuote[];
  note: string;
}

/** What a comment asks for when it is sent: the messages and the text
 * selected in each, with the note. */
export interface CommentRequest {
  note: string;
  quotes: { messageId: string; quote: string }[];
}

const collapse = (text: string) => text.replace(/\s+/g, " ").trim();

/** `text` without Markdown's syntax, its blanks collapsed to one space: code
 * fence lines; link targets, titles and definitions; table rules and thematic breaks; heading, quote and list markers
 * at a line's start; emphasis runs that touch a word; code marks, escapes and
 * table pipes. What is left is the reading text a selection of rendered
 * Markdown and its source have in common. Literal text, such as `2 ** 3` or
 * `>5`, keeps its marks. With `lineMarks` false, a line's start keeps what
 * reads like a marker there. */
function readingText(text: string, lineMarks = true): string {
  // No pattern can scan the same run twice: a link's text stops at the next
  // bracket, and each line pattern has a mark between its blanks.
  const blocks = text
    // A code fence's lines, language tag included, show no text. A backtick
    // fence's tag holds no backtick, so ```foo``` stays inline code.
    .replace(/^[ \t]*(?:`{3,}[^`\n]*|~{3,}.*)$/gm, " ")
    // Links read as their text: inline ones with a title or a bracketed
    // URL, autolinks, and reference links with their definitions.
    .replace(/!?\[([^[\]]*)\]\((?:[^()\s]|\([^()\s]*\))*(?:[ \t]+"[^"\n]*")?\)/g, "$1")
    .replace(/<((?:https?|mailto):[^<>\s]*)>/g, "$1")
    // A definition is a label, one destination and maybe a title; any other
    // `[label]:` line, a footnote's included, shows as text and stays.
    .replace(
      /^[ \t]*\[(?!\^)[^[\]\n]+\]:[ \t]*\S+(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?[ \t]*$/gm,
      " ",
    )
    // A reference never follows a word, so `grid[r][c]` stays as written.
    .replace(/(?<![\w\]])\[([^[\]]*)\]\[[^[\]]*\]/g, "$1")
    .replace(/^(?=[ \t|:]*-)[ \t|:-]+$/gm, " ");
  return collapse(
    (lineMarks ? blocks.replace(/^[ \t]*(?:#{1,6}|>+|[-*+]|\d{1,9}[.)])[ \t]+/gm, "") : blocks)
      .replace(/(?<=[^\s*_~])[*_~]+|(?<![*_~])[*_~]+(?=[^\s*_~])/g, "")
      .replace(/\\(?=[^\s\w])|`+/g, "")
      .replace(/\|/g, " "),
  );
}

/** Whether `quote`, text selected in a rendered message, is part of `source`,
 * the message's Markdown: as it is once blanks are collapsed, or once
 * Markdown's syntax is gone as well, so a selection across bold text, links,
 * list items or a table matches while its words, numbers and punctuation
 * must. A quote's line can start with text that reads like a marker, such as
 * `10. ` from the source's `**10. …**`, so it is also read with that kept.
 * Each reading takes the whole quote, so one quote cannot mix a list marker
 * written into its text with such a line. */
export function quoteIsPartOf(source: string, quote: string): boolean {
  const exact = collapse(quote);
  if (!exact) return false;
  if (collapse(source).includes(exact)) return true;
  const reading = readingText(source);
  return [readingText(quote), readingText(quote, false)].some(
    (read) => read.length > 0 && reading.includes(read),
  );
}

/** Host-written notice of the Concierge chat's subscription quota failover. */
export interface QuotaSwitchPart {
  type: "quota_switch";
  reason?: "quota" | "login" | "temporary" | "model_limit";
  fromModel?: string;
  /** The names of `fromModel` and `model`, for an app older than the model. */
  fromModelName?: string;
  modelName?: string;
  from: "openai" | "anthropic";
  to: "openai" | "anthropic";
  model: string;
  /**
   * The move lasts one turn: the chat's next turn tries `fromModel` again. Set
   * on a model-limit move; absent on older notes, which moved for good.
   */
  oneTurn?: boolean;
}

/** A provider the guardian can make the default. Rome credits run Codex. */
export type DefaultModelProvider = "anthropic" | "openai" | "rome_credits";

/**
 * Why a provider could not run a turn. `removed`: no login. `login`: the login
 * expired or was revoked. `quota`: the subscription's usage limit. The rest are
 * newer: `temporary` (an error a retry did not get past), `capacity` (one model
 * at its limit or capacity), `model_unavailable` (not in the plan, or no longer
 * offered), `spend_cap`, `credits_used_up`. A client that does not know a
 * reason reads the card's `card` and words it generally.
 */
export type ProviderFailureReason =
  | "quota"
  | "login"
  | "removed"
  | "temporary"
  | "capacity"
  | "model_unavailable"
  | "spend_cap"
  | "credits_used_up";

/**
 * What the guardian has to do about a provider failure: `wait` recovers by
 * itself, `account` needs the guardian's account fixed, `model` needs another
 * model. docs/domains/agents.md#provider-failure
 */
export type ProviderFailureCardKind = "wait" | "account" | "model";

/** How a failure card or notice was settled. */
export interface ProviderFailureResolution {
  at: string;
  /**
   * `switched`: the guardian moved the chat. `recovered`: the provider ran
   * again. `moved`: a later turn of the chat carries the card now, or a silent
   * retry got past the failure; a client shows nothing for it.
   */
  by: "switched" | "recovered" | "moved";
  /** Where a switch moved the chat. */
  provider?: DefaultModelProvider;
  /** The model a model switch moved the chat to. */
  model?: string;
  /** Its name, for an app older than the model. */
  modelName?: string;
  /**
   * Whether the stopped turn ran again. The server always sends it on a
   * switched or recovered card; one written before it did reads as `true`.
   */
  continued?: boolean;
}

/**
 * Host-written card: the provider a turn needed could not run, so the turn did
 * not run. Rome never moves the chat to another provider on its own. The server
 * decides the card and its actions; a client draws them.
 * docs/domains/agents.md#provider-failure
 */
export interface ProviderFailurePart {
  type: "provider_failure";
  provider: DefaultModelProvider;
  reason: ProviderFailureReason;
  /** When the usage limit ends, for `quota`. */
  until?: string;
  /**
   * For `quota`: Rome continues the stopped turn by itself once the limit
   * ends. Absent, the card promises nothing and offers [Continue] after it.
   */
  continues?: boolean;
  /** The chat follows the default provider; false for a model its owner picked. */
  followsDefault: boolean;
  /** Other logged-in accounts that can run now: "Switch to {provider}". */
  alternatives: DefaultModelProvider[];
  /**
   * The model each of `alternatives` runs this chat on, by provider, so its
   * button names it: "Switch to {provider} ({model})". A provider's own model
   * ID. Absent on older cards, and for a provider whose model is not known.
   */
  alternativeModels?: Partial<Record<"anthropic" | "openai", string>>;
  /** Their names, for an app older than a model. */
  alternativeModelNames?: Partial<Record<"anthropic" | "openai", string>>;
  /** The chat the card is in, so its actions act there. */
  chatId: string;
  /** What the guardian has to do. Absent on cards written before it existed. */
  card?: ProviderFailureCardKind;
  /** The agent whose turn stopped, so the card's actions resume it. */
  agentName?: string;
  /** The model the turn needed, for `capacity` and `model_unavailable`. */
  model?: string;
  /** Its name, for an app older than the model. */
  modelName?: string;
  /** For a `model` card: the model selection to switch to, on the same provider. */
  replacement?: { selection: string; model: string; modelName?: string };
  /** "Use Rome credits": no AI account is logged in and a balance is left. */
  credits?: boolean;
  /** The provider's own error, behind "Details". */
  detail?: string;
  /**
   * Rome retries this temporary failure once, silently: a client shows
   * nothing yet, and nothing of the turn reads as failed.
   */
  retrying?: boolean;
  /** Set once the card is settled; the card then reads as one line. */
  resolved?: ProviderFailureResolution;
}

/**
 * Host-written notice in the owner's Concierge main chat: unattended chats
 * (task chats, scheduled runs, routines) stopped on one provider failure. One
 * notice per incident, with one push. It informs only: each chat has its own
 * card, which acts.
 */
export interface ProviderOutagePart {
  type: "provider_outage";
  outageId: string;
  provider: DefaultModelProvider;
  reason: ProviderFailureReason;
  until?: string;
  /** The chats stopped, as of the last write: the task links. */
  chatIds: string[];
  /** Set once every chat it lists has run again. */
  resolvedAt?: string;
  card?: ProviderFailureCardKind;
  resolved?: ProviderFailureResolution;
}

/** Host-written line: a voice conversation took place in the chat, this long. */
export interface VoiceCallPart {
  type: "voice_call";
  seconds: number;
}

/** Host-written line: something that happened in the chat and is only words. `text` holds
 * them in every language Rome writes, so a new line needs no client release. Every
 * text-only status is one of these, never a part type of its own:
 * docs/domains/chats.md#status-line. */
export interface StatusLinePart {
  type: "status_line";
  text: Record<AboutLanguage, string>;
}

/** One part of a stored WebChat message's content. */
export type TranscriptPart =
  | Exclude<MessagePart, { type: "text" | "widget" }>
  | WebchatTextPart
  | WebchatWidgetPart
  | StoredErrorPart
  | TaskChatPart
  | ConnectCardPart
  | ReplyToPart
  | CommentPart
  | QuotaSwitchPart
  | ProviderFailurePart
  | ProviderOutagePart
  | VoiceCallPart
  | StatusLinePart;

/** The person or automation that sent a WebChat user message, resolved at load
 * time. Absent when no sender was recorded. Automation names the actual source;
 * onBehalfOf supplies the person whose avatar and viewer-relative side it uses.
 * A null source type and name mark an unknown automation. */
export type ChatMessageSender =
  | {
      kind: "automated";
      sourceType: "agent" | "app" | "routine" | null;
      name: string | null;
      iconUrl: string | null;
      onBehalfOf?: { kind: "guardian"; name: string | null; avatarUrl: string | null };
    }
  | { kind: "guardian"; name: string | null; avatarUrl: string | null }
  | { kind: "visitor"; accountId: string; name: string | null; avatarUrl: string | null }
  /**
   * A person who said it on the platform of a chat on a connection
   * (docs/domains/chats.md#chat-on-a-connection), by their account there, with
   * the name and picture Rome holds for them, else the platform's. Clients
   * before it draw such a message as one with no sender.
   */
  | {
      kind: "participant";
      accountId: string;
      name: string | null;
      avatarUrl: string | null;
      /**
       * The account is the guardian's or a member's, by its entry. Absent for
       * anyone else. Clients before it draw the team as they draw anyone
       * there: by name.
       */
      team?: "guardian" | "member";
    };

// "workflow-planner" → "Workflow Planner". Canonical runtime ids are reduced
// to their app-local name first, so `dream:skill-review` stays a runtime value
// and renders as "Skill Review" in chat labels.
export function prettyAgentName(name: string): string {
  const separator = name.indexOf(":");
  const localName = separator < 0 ? name : name.slice(separator + 1);
  return localName
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

/** The configured main-agent name, or the dashboard's role label when empty. */
export function mainAgentDisplayName(configuredName: unknown, fallback = "Rome"): string {
  return (typeof configuredName === "string" ? configuredName.trim() : "") || fallback;
}

/**
 * Live event `inputs_settled`, on the chat status topic: the Concierge turn
 * that took the owner's messages `inputIds` of chat `sessionId` in ended,
 * and no newer turn carries them on. A task panel press reads from it that
 * the turn it sent is over.
 */
export interface InputsSettledEvent {
  sessionId: string;
  inputIds: string[];
}

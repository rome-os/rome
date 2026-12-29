import type { SystemInputSource } from "@rome/api-types/trace-segments";
import type {
  ProviderOutagePart,
  QuotaSwitchPart,
  StatusLinePart,
  VoiceCallPart,
} from "@rome/api-types/chat";
import { parseMessageEntries } from "@/components/chat/entries/parse-entries";
import { hasComments, userMessageText } from "@/components/chat/chat-view";
import { replyTarget } from "@/components/chat/reply/reply-drawing";
import type { ChatRow } from "@/components/chat/chat-view";
import type { ChatMessage } from "@/lib/chat-types";
import type { LivePreview } from "@/components/chat/MessageList";

/** Messages from the same sender closer than this share one group. */
const GROUP_GAP_MS = 5 * 60_000;
/** A gap of at least this long, or a change of local day, gets a time separator. */
const SEPARATOR_GAP_MS = 60 * 60_000;

/** The sources that label a reply: someone else made the Concierge speak. */
const LABELLED_SOURCES: ReadonlySet<SystemInputSource["type"]> = new Set([
  "routine",
  "app",
  "agent",
  "automation",
]);

/** One message in a group. */
export interface ConciergeEntry {
  message: ChatMessage;
  /**
   * True for the last message of its turn that shows text, and only for agent
   * messages. The turn's feedback buttons belong to it, so one turn is rated
   * from one place however many bubbles it has.
   */
  endsTurn: boolean;
  /**
   * Where the input of the message's turn came from, when the Concierge spoke
   * on its own rather than answering its owner: a routine, an app, another
   * agent, or what it follows. Drawn as one quiet label under the message.
   */
  source?: SystemInputSource;
}

export type ConciergeItem =
  /** Centered time line before `at`, an ISO timestamp. */
  | { kind: "separator"; key: string; at: string }
  /**
   * A centered line: the chat moved to another model, or, with `outage`,
   * unattended chats wait on a provider that stopped working, or, with
   * `call`, a voice conversation took place, or, with `line`, a status line.
   */
  | {
      kind: "notice";
      key: string;
      model: string;
      /** The model before the switch, when a turn's model changed. */
      fromModel?: string;
      quota?: QuotaSwitchPart;
      outage?: ProviderOutagePart;
      call?: VoiceCallPart;
      line?: StatusLinePart;
    }
  /** Line above the first message that was unread when the chat opened. */
  | { kind: "unread"; key: string }
  /**
   * Consecutive messages from one sender. Agent messages of separate turns share a
   * group when they are close enough in time. `typing` adds the typing bubble to
   * the end of an agent group.
   */
  | {
      kind: "group";
      key: string;
      /** `guardian` is a person: the owner, or someone who said it on a chat
       *  on a connection's platform. */
      sender: ConciergeSender;
      entries: ConciergeEntry[];
      typing: boolean;
    };

/** Who a group of a Concierge transcript is from. */
export type ConciergeSender = "guardian" | "agent";

const UNREAD_DIVIDER: ConciergeItem = { kind: "unread", key: "unread-divider" };

/** Whether the Concierge draws something for `message`. */
export function isRenderable(message: ChatMessage): boolean {
  if (message.role === "user") {
    return userMessageText(message.content).length > 0 || hasComments(message.content);
  }
  return parseMessageEntries(message).some((part) => part.type !== "text" || part.content.trim());
}

function hasVisibleText(message: ChatMessage): boolean {
  return parseMessageEntries(message).some((part) => part.type === "text" && part.content.trim());
}

function sameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

/** Whether the agent has said something in the turn, as a message the chat draws. */
export function turnHasSpoken(rows: ChatRow[], turnId: string | null): boolean {
  if (!turnId) return false;
  return rows.some(
    (row) =>
      row.kind === "agent" &&
      row.messages.some((message) => message.turnId === turnId && isRenderable(message)),
  );
}

/** How long a simulated turn's message waits behind the dots: by its length, 0.5 to 1 s. */
export function simulatedTypingMs(message: ChatMessage): number {
  const length = parseMessageEntries(message).reduce(
    (sum, part) => sum + (part.type === "text" ? part.content.length : 0),
    0,
  );
  return Math.min(1000, Math.max(500, length * 5));
}

/**
 * Whether the Concierge chat shows its typing dots: the Concierge is writing
 * a message (docs/domains/chats.md#reaction). A reaction on the owner's
 * message says the Concierge heard it; the dots say a message is coming. The
 * server says how the running turn shows them (`live.writing`):
 * - `exact`, where the provider says when it writes a message: while it does.
 * - `simulated`, where it cannot: while a message that just landed is held
 *   back behind them (`holding`), with no guess from the trace.
 * A quiet turn shows none until it says something.
 */
export function showsTyping(
  rows: ChatRow[],
  live: Pick<LivePreview, "isStreaming" | "runningTurnId" | "quiet" | "writing">,
  holding = false,
): boolean {
  if (holding) return true;
  if (!live.isStreaming || live.writing?.mode !== "exact" || !live.writing.writing) return false;
  return !live.quiet || turnHasSpoken(rows, live.runningTurnId);
}

// What the last build made, keyed by the message each piece starts from. A
// build gives back the same entry and item objects for messages it has seen,
// so the memoized rows that draw them skip a render when a message arrives.
// Weak, so a message that leaves the transcript takes its objects along.
const builtEntries = new WeakMap<ChatMessage, ConciergeEntry>();
const builtItems = new WeakMap<ChatMessage, ConciergeItem[]>();

function entryFor(
  message: ChatMessage,
  endsTurn: boolean,
  source: SystemInputSource | undefined,
): ConciergeEntry {
  const built = builtEntries.get(message);
  if (
    built &&
    built.endsTurn === endsTurn &&
    built.source?.type === source?.type &&
    built.source?.name === source?.name
  ) {
    return built;
  }
  const entry: ConciergeEntry = { message, endsTurn, ...(source ? { source } : {}) };
  builtEntries.set(message, entry);
  return entry;
}

/** The item `next` describes: the one the last build made for it when nothing about it changed. */
function itemFor(anchor: ChatMessage, next: ConciergeItem): ConciergeItem {
  const built = builtItems.get(anchor) ?? [];
  const same = built.find((item) => sameItem(item, next));
  if (same) return same;
  builtItems.set(anchor, [...built.filter((item) => item.kind !== next.kind), next]);
  return next;
}

function sameItem(a: ConciergeItem, b: ConciergeItem): boolean {
  if (a.kind === "separator") return b.kind === "separator" && a.key === b.key && a.at === b.at;
  if (a.kind === "unread") return b.kind === "unread";
  if (a.kind === "notice")
    return (
      b.kind === "notice" &&
      a.key === b.key &&
      a.model === b.model &&
      a.fromModel === b.fromModel &&
      a.quota?.from === b.quota?.from &&
      a.quota?.to === b.quota?.to &&
      a.outage === b.outage &&
      a.call === b.call &&
      a.line === b.line
    );
  return (
    b.kind === "group" &&
    a.key === b.key &&
    a.sender === b.sender &&
    a.typing === b.typing &&
    a.entries.length === b.entries.length &&
    a.entries.every((entry, index) => entry === b.entries[index])
  );
}

/**
 * Turns the transcript's rows into what the Concierge draws: groups of
 * same-sender messages, time separators, model-switch notices, and the unread
 * divider. Two
 * adjacent messages join a group when the sender is the same and the gap
 * between their `createdAt` is under {@link GROUP_GAP_MS}, or when the
 * Concierge's message replies to the same message as the one before it, which
 * keeps a run of replies to one message in one group however long the gap. A separator comes
 * before the first message, after a gap of at least {@link SEPARATOR_GAP_MS},
 * and when the local day changes. It always ends the group before it. A message
 * with an unparsable time gets no separator and is grouped by sender alone.
 * The unread divider comes before the message `opts.unreadFrom` names, after
 * that message's separator, and it ends the group before it. A chat that does
 * not draw that message has no divider.
 * Rows with nothing to draw (trace rows, empty messages) leave no trace.
 *
 * Items and entries are reference-stable: building again from the same message
 * objects returns the objects the last build returned, and only what a new or
 * changed message touches (usually the last group) comes back new. A caller
 * must not change what it gets.
 */
export function buildConciergeItems(
  rows: ChatRow[],
  opts: { typing: boolean; unreadFrom?: string | null },
): ConciergeItem[] {
  type Slot =
    | { kind: "separator"; anchor: ChatMessage; key: string; at: string }
    | {
        kind: "notice";
        key: string;
        model: string;
        fromModel?: string;
        quota?: QuotaSwitchPart;
        outage?: ProviderOutagePart;
        call?: VoiceCallPart;
        line?: StatusLinePart;
      }
    | { kind: "unread" }
    | { kind: "group"; sender: ConciergeSender; who?: string; messages: ChatMessage[] };
  const slots: Slot[] = [];
  let group: Extract<Slot, { kind: "group" }> | null = null;
  let previous: ChatMessage | null = null;
  let previousSender: ConciergeSender | null = null;

  // `who` tells one person on a platform from another.
  const add = (message: ChatMessage, sender: ConciergeSender, who?: string) => {
    const at = Date.parse(message.createdAt);
    const before = previous ? Date.parse(previous.createdAt) : Number.NaN;
    const known = !Number.isNaN(at) && !Number.isNaN(before);
    const gap = known ? at - before : 0;
    const separate =
      !previous ||
      (known && (gap >= SEPARATOR_GAP_MS || !sameLocalDay(new Date(at), new Date(before))));
    if (separate && !Number.isNaN(at)) {
      slots.push({
        kind: "separator",
        anchor: message,
        key: `time:${message.id}`,
        at: message.createdAt,
      });
    }
    if (message.id === opts.unreadFrom) {
      slots.push({ kind: "unread" });
      group = null;
    }
    // A run of replies to one message stays whole: the Concierge answers it
    // in as many messages as it takes, some minutes apart.
    const target = sender === "agent" ? replyTarget(message) : undefined;
    const sameReply =
      target !== undefined &&
      previous !== null &&
      previousSender === "agent" &&
      replyTarget(previous) === target;
    if (
      !group ||
      separate ||
      group.sender !== sender ||
      group.who !== who ||
      (gap >= GROUP_GAP_MS && !sameReply)
    ) {
      group = { kind: "group", sender, who, messages: [] };
      slots.push(group);
    }
    group.messages.push(message);
    previous = message;
    previousSender = sender;
  };

  // Where each turn's input came from, when someone else made the Concierge
  // speak. The chat draws no line for it: the turn's replies carry it as a
  // label. The Concierge's own wake-ups (a check, what it follows, its digest)
  // label nothing.
  const sources = new Map<string, SystemInputSource>();
  const labelSource = (turnId: string, source: SystemInputSource) => {
    if (LABELLED_SOURCES.has(source.type)) sources.set(turnId, source);
  };
  let automaticModel: string | undefined;
  for (const row of rows) {
    if (row.kind === "user") {
      // A Concierge chat holds no automated messages. One from before that
      // rule, sent on the owner's behalf or not, is no owner's bubble: like a
      // newer one, it names the replies of the turn it started.
      const sender = row.message.sender;
      if (sender?.kind === "automated") {
        if (row.message.turnId) {
          labelSource(row.message.turnId, {
            type: sender.sourceType ?? "automation",
            name: sender.name,
          });
        }
      } else if (isRenderable(row.message)) {
        // On a chat on a connection, each person on its platform is on the
        // people's side, in groups of their own.
        add(row.message, "guardian", sender?.kind === "participant" ? sender.accountId : undefined);
      }
    } else if (row.kind === "agent") {
      for (const message of row.messages) {
        // Only a Concierge chat's transcript is grouped here, and any of them may switch.
        const parts = parseMessageEntries(message);
        const quota = parts.find((part): part is QuotaSwitchPart => part.type === "quota_switch");
        if (quota) {
          slots.push({ kind: "notice", key: message.id, model: quota.model, quota });
          automaticModel = quota.model;
          group = null;
          continue;
        }
        // A provider outage for waiting task chats is a notice too, not a bubble.
        const outage = parts.find(
          (part): part is ProviderOutagePart => part.type === "provider_outage",
        );
        if (outage) {
          slots.push({ kind: "notice", key: message.id, model: "", outage });
          group = null;
          continue;
        }
        const call = parts.find((part): part is VoiceCallPart => part.type === "voice_call");
        if (call) {
          slots.push({ kind: "notice", key: message.id, model: "", call });
          group = null;
          continue;
        }
        // Beside other parts it is drawn among them, so none of them is lost.
        const line = parts.length === 1 && parts[0].type === "status_line" ? parts[0] : undefined;
        if (line) {
          slots.push({ kind: "notice", key: message.id, model: "", line });
          group = null;
        } else if (isRenderable(message)) add(message, "agent");
      }
    } else if (row.kind === "automated_input") {
      labelSource(row.turnId, row.source);
    } else if (row.kind === "model_switch") {
      if (row.quota) {
        // Rome's own note about a move it made, already a row of its own.
        slots.push({ kind: "notice", key: row.key, model: row.model, quota: row.quota });
        automaticModel = row.model;
        group = null;
        continue;
      }
      if (row.model === automaticModel) {
        automaticModel = undefined;
        continue;
      }
      slots.push({ kind: "notice", key: row.key, model: row.model, fromModel: row.fromModel });
      group = null;
    }
  }

  // A turn can span several rows (a guardian message lands mid-turn), so the
  // last text-bearing message is found across all of them.
  const turnEnds = new Map<string, ChatMessage>();
  for (const slot of slots) {
    if (slot.kind !== "group" || slot.sender !== "agent") continue;
    for (const message of slot.messages) {
      const { turnId, sessionId } = message;
      if (turnId && hasVisibleText(message)) turnEnds.set(`${sessionId}:${turnId}`, message);
    }
  }

  const items: ConciergeItem[] = [];
  for (const slot of slots) {
    if (slot.kind === "unread") {
      items.push(UNREAD_DIVIDER);
    } else if (slot.kind === "separator") {
      items.push(itemFor(slot.anchor, { kind: "separator", key: slot.key, at: slot.at }));
    } else if (slot.kind === "notice") {
      items.push(slot);
    } else {
      const entries = slot.messages.map((message) =>
        entryFor(
          message,
          slot.sender === "agent" &&
            !!message.turnId &&
            turnEnds.get(`${message.sessionId}:${message.turnId}`) === message,
          slot.sender === "agent" && message.turnId ? sources.get(message.turnId) : undefined,
        ),
      );
      items.push(
        itemFor(slot.messages[0], {
          kind: "group",
          key: slot.messages[0].id,
          sender: slot.sender,
          entries,
          typing: false,
        }),
      );
    }
  }

  if (opts.typing) {
    const last = items.at(-1);
    if (last?.kind === "group" && last.sender === "agent") {
      items[items.length - 1] = itemFor(last.entries[0].message, { ...last, typing: true });
    } else {
      items.push({ kind: "group", key: "typing", sender: "agent", entries: [], typing: true });
    }
  }
  return items;
}

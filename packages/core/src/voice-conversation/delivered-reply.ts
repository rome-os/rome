// A reply as the guardian gets it from an agent whose text is private, such as
// the Concierge. Such an agent answers with the messages its tools add to the
// chat, and its own text, such as a closing "done", is never shown. So the
// conversation reads the messages the turn adds instead of the turn's text:
// each text part is said, and anything else, such as a card, is shown. Where
// the provider streams a message call's input as it is written, its text is
// said as it comes, and the stored message is not said again.

import type { StreamAgentEvent } from "@rome-os/app-runtime";
import { isMessageTool } from "../core/message-writing.js";
import type { ReplyEvent, ReplyTurn } from "./conversation.js";

// How long a reply waits, after its turn ends, for the turn's messages to be stored.
const STORED_WITHIN_MS = 5_000;

/** A message added to a chat, as far as the reply reads it. */
export interface AddedMessage {
  /** Its id in the chat. */
  id?: string;
  /** The chat it was added to. */
  sessionId: string;
  turnId: string | null;
  role: string;
  /** The stored parts, as JSON. */
  content: string;
}

/** The turn whose delivered messages make the reply. */
interface AnsweringTurn {
  id: string;
  events(): AsyncIterable<StreamAgentEvent>;
}

export interface DeliveredReply {
  /**
   * The reply of `turn`: its messages, and its events that are not its own
   * text. `stored` resolves once the chat has stored every message of the
   * turn, such as a card its stream writes after the turn ends. The reply
   * waits for it up to 5 s.
   */
  of(turn: AnsweringTurn, stored?: () => Promise<unknown>): ReplyTurn;
  /** Stops gathering messages, for a send that started no turn. */
  stop(): void;
}

/**
 * Starts gathering the messages added to chat `chatId` now, before the turn
 * that adds them is known, so none is missed. `subscribe` calls its listener
 * with each message added to any chat and returns the unsubscribe.
 */
export function gatherDelivered(
  chatId: string,
  subscribe: (listener: (message: AddedMessage) => void) => () => void,
): DeliveredReply {
  const early: AddedMessage[] = [];
  let take: ((message: AddedMessage) => void) | null = null;
  const stop = subscribe((message) => (take ? take(message) : early.push(message)));
  return {
    stop,
    of: (turn, stored) => ({
      id: turn.id,
      events: () =>
        readDelivered(chatId, turn, stored, early, stop, (listener) => {
          take = listener;
        }),
    }),
  };
}

async function* readDelivered(
  chatId: string,
  turn: AnsweringTurn,
  stored: (() => Promise<unknown>) | undefined,
  early: AddedMessage[],
  stop: () => void,
  listen: (listener: (message: AddedMessage) => void) => void,
): AsyncGenerator<ReplyEvent> {
  const queue: ReplyEvent[] = [];
  let ended = false;
  let wake = () => {};
  // The message calls said as they are written, by tool-use id.
  const writing = new Map<string, WrittenCall>();
  // Messages said whole that no such call has claimed yet: the chat may store
  // a message before the last of its call's input reaches the reply.
  const landed: string[] = [];
  // Every message said in this turn. A call that repeats one, as a retry or a
  // word-for-word repeat the chat does not store again, is not said twice.
  const said: string[] = [];

  // A stored message's text: the rest of a call said as it was written, or the whole.
  const store = (text: string) => {
    for (const call of writing.values()) {
      if (call.settled || !call.text) continue;
      const written = call.text.trimEnd();
      if (call.closed ? written !== text : !text.startsWith(written)) continue;
      call.settled = true;
      if (!call.closed) {
        said.push(text);
        queue.push({ type: "said", text: text.slice(call.sent) });
      }
      return;
    }
    landed.push(text);
    said.push(text);
    queue.push({ type: "said", text });
  };

  // More of a message call's input: says what more of its text is written.
  const write = (toolUseId: string, input: string) => {
    let call = writing.get(toolUseId);
    if (!call) {
      call = { input: "", text: "", sent: 0, closed: false, settled: false };
      writing.set(toolUseId, call);
    }
    if (call.closed || call.settled) return;
    call.input += input;
    const field = writtenText(call.input);
    if (!field) return;
    call.text = field.text.trimStart();
    call.closed = field.closed;
    const written = call.text.trimEnd();
    // Its message may be stored and said already.
    const at = landed.findIndex((text) =>
      call.closed ? text === written : written !== "" && text.startsWith(written),
    );
    if (at >= 0) {
      if (call.closed) {
        landed.splice(at, 1);
        call.settled = true;
      }
      return;
    }
    // It may repeat a message said already: held while it does, and dropped
    // when it ends the same. Its own stored message, if any, is said then.
    const repeated = said.some((text) =>
      call.closed ? text === written : written !== "" && text.startsWith(written),
    );
    if (repeated) {
      if (call.closed) call.settled = true;
      return;
    }
    const more = call.text.slice(call.sent);
    call.sent = call.text.length;
    if (more) queue.push({ type: "writing", text: more });
    // The message ends its sentence.
    if (call.closed) {
      said.push(written);
      queue.push({ type: "said", text: "" });
    }
  };

  const add = (message: AddedMessage) => {
    // The turn may also send to other chats: only this chat's messages are the reply.
    if (message.sessionId !== chatId || message.turnId !== turn.id) return;
    if (message.role !== "assistant") return;
    for (const part of partsOf(message.content)) {
      if (part.type === "said") store(part.text);
      else queue.push(part);
    }
    wake();
  };
  for (const message of early.splice(0)) add(message);
  listen(add);
  // The turn's events run beside the messages. Its own text is private.
  void (async () => {
    try {
      for await (const event of turn.events()) {
        if (event.type === "text" || event.type === "text_delta") continue;
        queue.push(event);
        if (event.type === "tool_input_delta" && isMessageTool(event.tool)) {
          write(event.toolUseId, event.content);
        }
        wake();
      }
      // A message the turn's tools add is stored before the turn ends. A card
      // its stream writes may come after, so the reply waits for the chat.
      if (stored) await storedOrLate(stored);
    } finally {
      ended = true;
      stop();
      wake();
    }
  })();
  try {
    while (true) {
      const next = queue.shift();
      if (next) {
        yield next;
        continue;
      }
      if (ended) return;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  } finally {
    stop();
  }
}

// Resolves once `stored` does, or after STORED_WITHIN_MS, whichever comes first.
async function storedOrLate(stored: () => Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, STORED_WITHIN_MS);
  });
  try {
    await Promise.race([stored().catch(() => {}), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** A message call said as its input is written. */
interface WrittenCall {
  /** Its input so far, as JSON text. */
  input: string;
  /** Its text so far, without leading space. */
  text: string;
  /** How much of `text` has been said. */
  sent: number;
  /** Its text is written to the end. */
  closed: boolean;
  /** Its stored message came: nothing more of it is said. */
  settled: boolean;
}

const TEXT_FIELD = /"text"\s*:\s*"/u;

/**
 * The `text` of a message call's input as far as `input`, its JSON so far, has
 * written it, and whether it is written to its end. Null until it starts.
 */
export function writtenText(input: string): { text: string; closed: boolean } | null {
  const field = TEXT_FIELD.exec(input);
  if (!field) return null;
  const start = field.index + field[0].length;
  let end = start;
  let closed = false;
  while (end < input.length) {
    const char = input[end];
    if (char === '"') {
      closed = true;
      break;
    }
    if (char !== "\\") {
      end++;
      continue;
    }
    // An escape is read only once it is whole.
    const size = input[end + 1] === "u" ? 6 : 2;
    if (end + size > input.length) break;
    end += size;
  }
  try {
    return { text: JSON.parse(`"${input.slice(start, end)}"`) as string, closed };
  } catch {
    return null;
  }
}

// What a message says: its text parts. A quote of the message it answers is
// not said, and any other part, such as a card, is shown.
export function partsOf(content: string): ReplyEvent[] {
  let parts: unknown;
  try {
    parts = JSON.parse(content);
  } catch {
    return [];
  }
  if (!Array.isArray(parts)) return [];
  const events: ReplyEvent[] = [];
  for (const part of parts) {
    const { type, content: text } = (part ?? {}) as { type?: unknown; content?: unknown };
    if (type === "reply_to") continue;
    if (type === "text" && typeof text === "string") events.push({ type: "said", text });
    else events.push({ type: "shown" });
  }
  return events;
}

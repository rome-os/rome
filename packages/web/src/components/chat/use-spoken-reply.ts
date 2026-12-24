import { useMemo, useState } from "react";
import type { ChatMessage } from "@/lib/chat-types";
import { useVoiceCallSelect } from "@/lib/voice-conversation/call";
import { parseMessageEntries } from "@/components/chat/entries/parse-entries";

interface Round {
  /** The call's round this is about; null while no reply is under way here. */
  round: number | null;
  /** The messages on the page as the round began, which stay. */
  shown: ReadonlySet<string>;
  /** How many of the reply's sentences stand in messages on the page already. */
  from: number;
  /** Every message that waited for its words to be heard: it comes in with no entrance. */
  voiced: ReadonlySet<string>;
}

const NOTHING: ReadonlySet<string> = new Set();

/**
 * On a voice conversation the reply shows as it is heard. A provider may store
 * a message before Rome speaks it, or only after, as Rome speaks while it is
 * written. So the reply's messages wait, `spoken` holds the sentences heard so
 * far, and the messages take its place once what was said has played. Without a
 * reply under way in `chatId`, every message shows.
 */
export function useSpokenReply(
  chatId: string | null | undefined,
  messages: ChatMessage[],
): { messages: ChatMessage[]; spoken: string; voiced: ReadonlySet<string> } {
  const round = useVoiceCallSelect((call) =>
    call.active && call.replying && call.chatId === chatId ? call.round : null,
  );
  const said = useVoiceCallSelect((call) => call.said);
  const [kept, setKept] = useState<Round>({
    round: null,
    shown: NOTHING,
    from: 0,
    voiced: NOTHING,
  });

  let current = kept;
  // A chat opened during a reply has no messages yet: its first ones are history.
  if (kept.round !== round || (round !== null && kept.shown.size === 0 && messages.length > 0)) {
    const waited = kept.round === null ? [] : waiting(messages, kept.shown);
    current = {
      round,
      shown: round === null ? NOTHING : new Set(messages.map((message) => message.id)),
      // With no message to take their place, the sentences stay in the bubble.
      from: waited.length > 0 ? said.length : Math.min(kept.from, said.length),
      voiced:
        waited.length > 0
          ? new Set([...kept.voiced, ...waited.map((message) => message.id)])
          : kept.voiced,
    };
    setKept(current);
  }

  const { shown, from, voiced } = current;
  const holding = round !== null && shown.size > 0;
  const drawn = useMemo(() => {
    if (!holding) return messages;
    const held = new Set(waiting(messages, shown));
    return held.size > 0 ? messages.filter((message) => !held.has(message)) : messages;
  }, [holding, messages, shown]);
  const spoken = useMemo(
    () => (round === null ? "" : join(unshown(said.slice(from), drawn))),
    [round, said, from, drawn],
  );
  return { messages: drawn, spoken, voiced };
}

/** Rome's messages with words that came after all of `shown`. */
function waiting(messages: ChatMessage[], shown: ReadonlySet<string>): ChatMessage[] {
  const last = messages.findLastIndex((message) => shown.has(message.id));
  return messages
    .slice(last + 1)
    .filter((message) => message.role === "assistant" && wordsOf(message) !== "");
}

/** The sentences in none of the messages that answer the guardian's last one, such as a message read out later. */
function unshown(sentences: string[], messages: ChatMessage[]): string[] {
  if (sentences.length === 0) return sentences;
  const last = messages.findLastIndex((message) => message.role === "user");
  const words = messages
    .slice(last + 1)
    .filter((message) => message.role === "assistant")
    .map(wordsOf);
  return sentences.filter((sentence) => {
    const plain = letters(sentence);
    return plain === "" || !words.some((text) => text.includes(plain));
  });
}

const wordsOf = (message: ChatMessage): string =>
  letters(
    parseMessageEntries(message)
      .map((part) => (part.type === "text" ? part.content : ""))
      .join(" "),
  );

// Spoken text has no Markdown marks, so only letters and digits compare.
const letters = (text: string): string => text.replace(/[^\p{L}\p{N}]/gu, "");

// Chinese sentences follow each other with no space.
const join = (sentences: string[]): string =>
  sentences.reduce(
    (text, sentence) =>
      text && /[\p{ASCII}]$/u.test(text) ? `${text} ${sentence}` : text + sentence,
    "",
  );

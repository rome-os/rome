/** Asks a thread's model for the user's next message (`thread/sample`). */
export const NEXT_INPUT_PROMPT = `[SUGGESTION MODE] Predict what the user would naturally type next in this chat, in the user's own voice and language.
The test: would they think "I was just about to type that"?
One short message, at most 12 words or 30 Chinese characters. Never speak as the assistant, never ask the user for something, never thank or evaluate.
If the next message is not clear, reply with nothing at all.
Do not call tools. Reply with only the message, no quotes.`;

/** Far past what the prompt allows: the model explained itself instead. */
const MAX_LENGTH = 120;

/** The model's reply as a message to suggest, or null when it is none. */
export function nextInputOf(reply: string | null): string | null {
  const text = (reply ?? "")
    .trim()
    .replace(/^["'“‘「`](.*)["'”’」`]$/s, "$1")
    .trim();
  return text && !text.includes("\n") && text.length <= MAX_LENGTH ? text : null;
}

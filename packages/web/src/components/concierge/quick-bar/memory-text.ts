/** Drops blank lines, and keeps the first line's indent, which Markdown reads. */
const withoutBlankStart = (text: string) => text.replace(/^(?:[^\S\n]*\n)+/, "");

/**
 * A chat's memory file as its title line, which names the chat on the Memory
 * page, and the text under it. `title` is empty for a file that opens with no
 * heading. docs/domains/chats.md#chat-memory
 */
export function splitMemory(content: string): { title: string; text: string } {
  // A text field answers with bare line feeds, so the text to compare has them too.
  const whole = content.replace(/\r\n?/g, "\n").trimEnd();
  const title = /^# .*/.exec(whole)?.[0] ?? "";
  return { title: title.trimEnd(), text: withoutBlankStart(whole.slice(title.length)) };
}

/** The file for a title line and text. Without text it is empty: the chat then has no memory. */
export function joinMemory({ title, text }: { title: string; text: string }): string {
  const body = withoutBlankStart(text.trimEnd());
  return body && `${title}\n\n${body}\n`;
}

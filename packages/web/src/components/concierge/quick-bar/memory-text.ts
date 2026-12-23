/**
 * A chat's memory file as its title line, which names the chat on the Memory
 * page, and the text under it. `title` is empty for a file that opens with no
 * heading. docs/domains/chats.md#chat-memory
 */
export function splitMemory(content: string): { title: string; text: string } {
  const whole = content.trim();
  const title = /^# .*/.exec(whole)?.[0] ?? "";
  return { title: title.trimEnd(), text: whole.slice(title.length).trim() };
}

/** The file for a title line and text. Without text it is empty: the chat then has no memory. */
export function joinMemory({ title, text }: { title: string; text: string }): string {
  const body = text.trim();
  if (!body) return "";
  return `${title ? `${title}\n\n` : ""}${body}\n`;
}

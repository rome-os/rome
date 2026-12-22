// How Discord spells what Rome reads and sends: a message's text and an
// account's avatar.

import { isStopCommand } from "@rome-os/app-runtime";

const USER_MENTION = /<@!?([^\s>&]+)>/g;

/**
 * The text of an inbound message as a person sees it: each user mention
 * shows as `@name`, Rome's own accounts included, so the text is the same
 * whichever of Rome's accounts heard it. A mention whose name the message
 * does not carry stays as typed. A `/stop` after mentions alone reads as the
 * bare command, so its rule matches it; whom it addresses is Participation's
 * to work out from the mentions.
 */
export function discordInboundText(
  content: string,
  nameOf: (userId: string) => string | undefined,
): string {
  const command = withoutMentions(content);
  if (isStopCommand(command)) return "/stop";
  return content
    .replace(USER_MENTION, (token, id: string) => {
      const name = nameOf(id)?.trim();
      return name ? `@${name}` : token;
    })
    .trim();
}

/** The message with its user mentions removed, as a command reads it. */
function withoutMentions(content: string): string {
  return content.replace(USER_MENTION, "").trim();
}

/** Breaks at newlines where possible. */
export function splitMessage(text: string, maxLength = 2000): string[] {
  if (text.length <= maxLength) return [text];

  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > maxLength) {
    let splitAt = remaining.lastIndexOf("\n", maxLength);
    if (splitAt <= 0) splitAt = maxLength;
    chunks.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt).trimStart();
  }

  if (remaining) chunks.push(remaining);
  return chunks;
}

/** An account's avatar on Discord's CDN, from its avatar hash. Without a
 *  hash, or with anything that is not one, it is the default avatar Discord
 *  itself shows for the account, so nothing else ends up in the URL. */
export function discordAvatarUrl(userId: string, hash: unknown): string {
  if (typeof hash === "string" && /^(a_)?[0-9a-f]{32}$/.test(hash)) {
    return `https://cdn.discordapp.com/avatars/${userId}/${hash}.png?size=64`;
  }
  return `https://cdn.discordapp.com/embed/avatars/${(BigInt(userId) >> 22n) % 6n}.png`;
}

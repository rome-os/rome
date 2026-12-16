import type { ConciergeChatConnection } from "@rome/api-types/concierge";

/** Platforms whose names are not their id capitalized. */
const PLATFORM_NAMES: Readonly<Record<string, string>> = {
  whatsapp: "WhatsApp",
  wechat: "WeChat",
  imessage: "iMessage",
  github: "GitHub",
  linkedin: "LinkedIn",
};

/** A platform's name as its people know it, such as "Discord" for `discord`. */
export function platformName(platform: string | undefined): string {
  if (!platform) return "";
  return (
    PLATFORM_NAMES[platform] ??
    platform.replace(/[_-]+/g, " ").replace(/\b\w/g, (character) => character.toUpperCase())
  );
}

/**
 * Where a chat on a connection is, in one line, such as "Discord · plans":
 * its platform and the platform's name for it, the platform alone for a DM.
 */
export function connectionPlace(connection: ConciergeChatConnection): string {
  return [platformName(connection.platform), connection.direct ? "" : (connection.place ?? "")]
    .filter(Boolean)
    .join(" · ");
}

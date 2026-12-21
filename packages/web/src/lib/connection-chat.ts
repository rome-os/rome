import { createContext } from "react";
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

/** The connection of the chat on a connection on screen, for what its
 *  transcript draws, such as the platform's mark beside a person who is not
 *  on the team. Undefined in any other chat. */
export const ConnectionChatContext = createContext<ConciergeChatConnection | undefined>(undefined);

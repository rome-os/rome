import { openDiscordPage } from "@/components/connections/discord-app-view";
import { reservePlatformPage, type PlatformPage } from "@/lib/external-page";

/**
 * A page to open once connecting is done, such as Discord's page that adds
 * Rome's bot to a server: one click connects and opens it. `reserve` runs in
 * the click (null when the browser blocked it), `open` after the connect;
 * `failedKey` words an `open` that failed.
 */
export interface PageAfterConnect {
  reserve: () => PlatformPage | null;
  open: (page: PlatformPage | null) => Promise<void>;
  failedKey: string;
}

/** The page each kind opens after connecting, keyed by setup service id. */
export const PAGE_AFTER_CONNECT: Partial<Record<string, PageAfterConnect>> = {
  discord_app: {
    reserve: reservePlatformPage,
    open: openDiscordPage,
    failedKey: "channels.discordApp.addFailed",
  },
};

import { SERVICE_ICON_FILES } from "./service-icon-files.js";

/** Where a service's mark is: a PNG for each mode, or none. */
export interface ServiceIconUrls {
  /** The mark in light mode, or null when this instance has none for it. */
  iconUrl: string | null;
  /** The mark in dark mode, only where it differs from the light one. */
  iconDarkUrl?: string;
}

/** Services drawn with another service's mark: a Slack bot is still Slack,
 *  and a Telegram personal account is still Telegram. */
const SAME_MARK_AS: Readonly<Record<string, string>> = {
  "brand:telegram_user": "brand:telegram",
  "brand:slack_bot": "brand:slack",
  "brand:slack_app": "brand:slack",
  "brand:discord_app": "brand:discord",
  "brand:github_app": "brand:github",
  "brand:notion": "glyph:notion",
};

/**
 * The URLs of a service's mark, from the id its connector entry carries
 * (`brand:<connection kind>` or `glyph:<id>`). Each is a public file this
 * instance serves, with its content hash in the query, so a client may keep
 * it for good under its URL.
 */
export function serviceIconUrls(icon: string | null | undefined): ServiceIconUrls {
  if (!icon) return { iconUrl: null };
  const name = (SAME_MARK_AS[icon] ?? icon).replace(":", "-");
  const files = Object.hasOwn(SERVICE_ICON_FILES, name) ? SERVICE_ICON_FILES[name] : undefined;
  if (!files) return { iconUrl: null };
  return {
    iconUrl: `/service-icons/${name}.png?v=${files.light}`,
    ...(files.dark ? { iconDarkUrl: `/service-icons/${name}-dark.png?v=${files.dark}` } : {}),
  };
}

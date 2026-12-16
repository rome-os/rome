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

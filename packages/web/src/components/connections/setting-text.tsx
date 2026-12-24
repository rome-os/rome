import type { TFunction } from "i18next";
import type { Setting } from "@/lib/connections-api";

/** A setting's text, with the page it names linked where the text says it,
 *  or all of it linked when core names no page. */
export function SettingText({ setting }: { setting: Setting }) {
  const { text, page, url } = setting;
  if (!url) return <>{text}</>;
  const at = page ? text.indexOf(page) : -1;
  const link = (words: string) => (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      className="text-foreground underline underline-offset-2"
    >
      {words}
    </a>
  );
  if (!page || at < 0) return link(text);
  return (
    <>
      {text.slice(0, at)}
      {link(page)}
      {text.slice(at + page.length)}
    </>
  );
}

/** The dashboard's words for settings it knows, by id; core's English
 *  `text` for the rest. */
const SETTING_WORDS: Readonly<Record<string, string>> = {
  "github-app.install": "connections.oauth.githubApp.settings.install",
  "github-app.permissions.personal": "connections.oauth.githubApp.settings.personal",
  "github-app.permissions.organization": "connections.oauth.githubApp.settings.organization",
};

export function wordedSetting(setting: Setting, t: TFunction<"settings">): Setting {
  const key = SETTING_WORDS[setting.id];
  return key
    ? { ...setting, text: t(key, { ...setting.params, defaultValue: setting.text }) }
    : setting;
}

import { useTranslation } from "react-i18next";
import { Spinner } from "@rome-os/ui/spinner";
import { SettingText } from "@/components/connections/account-guide";
import type { TFunction } from "i18next";
import { connectionStatus, StatusIndicator } from "@/lib/connection-status";
import type {
  Connect,
  GithubAppInstall,
  GithubAppInstallAccount,
  NeededSetting,
  NotionPages,
  Status,
} from "@/lib/connections-api";

/** One line per installation of Rome's GitHub App: the account, and all its
 *  repositories or the first picked ones and how many more. */
function githubAppRepositoriesLine(
  account: GithubAppInstallAccount,
  t: TFunction<"settings">,
): string {
  const key = "connections.oauth.githubApp.repositories";
  const { login, repositories, repositoryCount } = account;
  if (account.allRepositories) return t(`${key}.all`, { login });
  if (!repositories?.length) return t(`${key}.unlisted`, { login });
  const names = repositories.join(t(`${key}.separator`));
  const more = (repositoryCount ?? repositories.length) - repositories.length;
  return more > 0
    ? t(`${key}.pickedMore`, { login, names, more })
    : t(`${key}.picked`, { login, names });
}

/** The pages shared with a Notion connection: the first few and how many
 *  more. Null when there is nothing to say. */
function notionPagesLine(pages: NotionPages, t: TFunction<"settings">): string | null {
  const key = "connections.oauth.notion.pages";
  if (pages.titles.length === 0) return pages.more ? null : t(`${key}.none`);
  const names = pages.titles
    .map((title) => title || t(`${key}.untitled`))
    .join(t(`${key}.separator`));
  if (pages.more) return t(`${key}.listedUncounted`, { names });
  const more = pages.count - pages.titles.length;
  return more > 0 ? t(`${key}.listedMore`, { names, more }) : t(`${key}.listed`, { names });
}

/**
 * A connection's status under its name in the detail header, as core gives
 * it. An account that needs setting up lists each setting, linked to where it
 * is done. Rome's GitHub App adds which repositories it reaches, one line per
 * installation, and Notion the pages shared with it.
 */
export function ConnectionHeaderStatus({
  status,
  connect = null,
  install,
  notionPages,
}: {
  status: Status | null;
  /** Words a kind with no account: unavailable, or not connected. */
  connect?: Connect | null;
  install?: GithubAppInstall;
  notionPages?: NotionPages;
}) {
  const { t } = useTranslation("settings");
  const accounts = install?.accounts ?? [];
  const pagesLine = notionPages ? notionPagesLine(notionPages, t) : null;
  return (
    <div className="space-y-1">
      <StatusIndicator status={connectionStatus(status, connect)} />
      {status?.state === "needs-setup" && <SettingsList settings={status.settings} />}
      {accounts.length > 0 && (
        <ul className="space-y-1 pl-4 text-ui text-muted-foreground">
          {accounts.map((account) => (
            <li key={account.login} className="wrap-anywhere">
              {githubAppRepositoriesLine(account, t)}
            </li>
          ))}
        </ul>
      )}
      {pagesLine && <p className="pl-4 text-ui text-muted-foreground wrap-anywhere">{pagesLine}</p>}
    </div>
  );
}

/** The dashboard's words for settings it knows, by id; core's English
 *  `text` for the rest. */
const SETTING_WORDS: Readonly<Record<string, string>> = {
  "github-app.install": "connections.oauth.githubApp.settings.install",
  "github-app.permissions.personal": "connections.oauth.githubApp.settings.personal",
  "github-app.permissions.organization": "connections.oauth.githubApp.settings.organization",
};

function worded<S extends Pick<NeededSetting, "id" | "params" | "text">>(
  setting: S,
  t: TFunction<"settings">,
): S {
  const key = SETTING_WORDS[setting.id];
  return key
    ? { ...setting, text: t(key, { ...setting.params, defaultValue: setting.text }) }
    : setting;
}

/** What an account needs set up, each linked to where it is done, while
 *  Rome checks it again. */
export function SettingsList({
  settings,
}: {
  settings: Extract<Status, { state: "needs-setup" }>["settings"];
}) {
  const { t } = useTranslation("settings");
  return (
    <ul className="space-y-1 text-ui text-muted-foreground">
      {settings.map((setting) => (
        <li key={setting.id} className="flex items-start gap-2 wrap-anywhere">
          {/* Core reads every setting again on its own, so the list clears
              once the guardian changes it (docs/design/connections.md). */}
          <Spinner
            size="sm"
            label={t("connections.accountGuide.rechecking")}
            className="mt-1 shrink-0"
          />
          <span>
            <SettingText setting={worded(setting, t)} />
          </span>
        </li>
      ))}
    </ul>
  );
}

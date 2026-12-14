import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { connectionStatus, StatusIndicator } from "@/lib/connection-status";
import type {
  Connect,
  GithubAppInstall,
  GithubAppInstallAccount,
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

/**
 * A connection's status under its name in the detail header, as core gives
 * it. An account that needs setting up lists each setting, linked to where it
 * is done. Rome's GitHub App adds which repositories it reaches, one line per
 * installation.
 */
export function ConnectionHeaderStatus({
  status,
  connect = null,
  install,
}: {
  status: Status | null;
  /** Words a kind with no account: unavailable, or not connected. */
  connect?: Connect | null;
  install?: GithubAppInstall;
}) {
  const { t } = useTranslation("settings");
  const accounts = install?.accounts ?? [];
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
    </div>
  );
}

/** What an account needs set up, each linked to where it is done. */
export function SettingsList({
  settings,
  className,
}: {
  settings: Extract<Status, { state: "needs-setup" }>["settings"];
  className?: string;
}) {
  return (
    <ul className={className ?? "space-y-1 pl-4 text-ui text-muted-foreground"}>
      {settings.map((setting) => (
        <li key={setting.id} className="wrap-anywhere">
          {setting.url ? (
            <a
              href={setting.url}
              target="_blank"
              rel="noreferrer"
              className="text-foreground underline underline-offset-2"
            >
              {setting.text}
            </a>
          ) : (
            setting.text
          )}
        </li>
      ))}
    </ul>
  );
}

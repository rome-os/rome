import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { StatusIndicator } from "@/lib/connection-status";
import type { ConnectionCard } from "@/lib/connection-cards";
import type { GithubAppInstallAccount } from "@/lib/connections-api";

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
 * A connection's status under its name in the detail header. Rome's GitHub App
 * adds which repositories it reaches, one line per installation, under the dot.
 */
export function ConnectionHeaderStatus({ card }: { card: ConnectionCard }) {
  const { t } = useTranslation("settings");
  const accounts = card.install?.accounts ?? [];
  return (
    <div className="space-y-1">
      <StatusIndicator card={card} />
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

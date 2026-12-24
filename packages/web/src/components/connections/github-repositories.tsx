import { useId } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { SettingsList } from "@/components/connections/connection-header-status";
import { Button } from "@/components/ui/button";
import {
  List,
  ListRow,
  ListRowContent,
  ListRowDescription,
  ListRowTitle,
} from "@/components/ui/list-row";
import type { GithubAppInstall, GithubAppInstallAccount, Status } from "@/lib/connections-api";

/** Which of an account's repositories Rome reaches: all, or the first picked
 *  ones and how many more. */
function reachedRepositories(account: GithubAppInstallAccount, t: TFunction<"settings">): string {
  const key = "connections.oauth.githubApp.repositories";
  const { repositories, repositoryCount } = account;
  if (account.allRepositories) return t(`${key}.all`);
  if (!repositories?.length) return t(`${key}.unlisted`);
  const names = repositories.join(t(`${key}.separator`));
  const more = (repositoryCount ?? repositories.length) - repositories.length;
  return more > 0 ? t(`${key}.pickedMore`, { names, more }) : names;
}

/**
 * The repositories Rome's GitHub App reaches, one row per account or
 * organization, beside the button that picks them on GitHub. An account that
 * has not approved the app's new permissions says so in its row. While GitHub
 * has not answered, only the button shows.
 */
export function GithubRepositories({
  install,
  status,
}: {
  install: GithubAppInstall;
  status: Status | null;
}) {
  const { t } = useTranslation("settings");
  const titleId = useId();
  const accounts = install.accounts ?? [];
  const none = install.installations === 0;
  const settings = status?.state === "needs-setup" ? status.settings : [];
  if (!install.url && !none && accounts.length === 0) return null;
  return (
    <section aria-labelledby={titleId} className="w-full max-w-md space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={titleId} className="text-ui text-foreground">
          {t("connections.oauth.githubApp.repositories.title")}
        </h3>
        {install.url && (
          <Button asChild variant={none ? "default" : "outline"} size="sm">
            <a href={install.url} target="_blank" rel="noreferrer">
              {t("connections.oauth.githubApp.install")}
            </a>
          </Button>
        )}
      </div>
      {none ? (
        <p className="rounded-12 border border-dashed border-border p-4 text-ui text-muted-foreground">
          {t("connections.oauth.githubApp.repositories.none")}
        </p>
      ) : (
        accounts.length > 0 && (
          <List asChild className="overflow-hidden rounded-12 border border-border">
            <ul>
              {accounts.map((account) => {
                const needed = settings.filter(({ params }) => params.login === account.login);
                return (
                  <ListRow key={account.login} asChild>
                    <li>
                      <ListRowContent className="wrap-anywhere">
                        <ListRowTitle>{account.login}</ListRowTitle>
                        <ListRowDescription>{reachedRepositories(account, t)}</ListRowDescription>
                        {needed.length > 0 && (
                          <div className="mt-1">
                            <SettingsList settings={needed} />
                          </div>
                        )}
                      </ListRowContent>
                    </li>
                  </ListRow>
                );
              })}
            </ul>
          </List>
        )
      )}
    </section>
  );
}

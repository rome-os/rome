import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link2, Unlink, X } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { GithubIcon } from "@/components/brand-icons/github-icon";
import { useConfirm } from "@/components/rome-confirm-dialog";
import { AccountPanel } from "@/components/team-platforms";
import { IconButton } from "@/components/ui/icon-button";
import { reservePlatformPage, openReservedPage } from "@/lib/external-page";
import { fetchJson } from "@/lib/fetch-json";

// A member's GitHub account, in a panel under their own line on Settings →
// Team: the commits Rome's agent makes for them name this account as author.
// A member shows theirs on GitHub's page through Rome Cloud, which gives Rome
// no access to GitHub, or keeps their name off. The guardian has no panel:
// their commits keep this Rome's own identity. Rule:
// docs/adrs/commit-author-follows-who-asked.md.

/** A GitHub account a member showed. */
export interface GitHubAccountSeen {
  userId: string;
  login: string;
  name: string | null;
  avatarUrl: string | null;
}

/** `GET /api/team/github`. */
export type TeamGitHub =
  | { member: false }
  | {
      member: true;
      /** Whether this Rome can check a GitHub account. */
      available: boolean;
      choice: "github" | "declined" | "undecided";
      account: GitHubAccountSeen | null;
    };

/** Taking an account off needs no callback from GitHub. */
export function showTeamGitHub(
  github: TeamGitHub | undefined,
): github is Extract<TeamGitHub, { member: true }> {
  return !!github?.member && (github.available || github.account !== null);
}

const BASE = "/api/team/github";
export const TEAM_GITHUB_QUERY_KEY = ["team-github"] as const;

/** The signed-in member's GitHub row, read again whenever the page comes back
 *  into view, as after GitHub's page in another tab. */
export function useTeamGitHub() {
  return useQuery({
    queryKey: TEAM_GITHUB_QUERY_KEY,
    queryFn: () => fetchJson<TeamGitHub>(BASE, { fallback: "Failed to load GitHub." }),
    refetchOnWindowFocus: "always",
  });
}

/** What came back from GitHub, as Rome put it on the page's address. */
const OUTCOMES = ["linked", "taken", "failed", "wrong_person"] as const;

/** Says once what came back from GitHub, then takes it off the address. */
export function useGitHubLinkOutcome() {
  const { t } = useTranslation("settings");
  const [params, setParams] = useSearchParams();
  const outcome = params.get("github");
  useEffect(() => {
    if (!outcome) return;
    if (outcome === "linked") toast.success(t("team.github.linked"));
    else if ((OUTCOMES as readonly string[]).includes(outcome))
      toast.error(t(`team.github.${outcome as Exclude<(typeof OUTCOMES)[number], "linked">}`));
    const next = new URLSearchParams(params);
    next.delete("github");
    setParams(next, { replace: true });
  }, [outcome, params, setParams, t]);
}

/** The GitHub panel under the signed-in member's own line. Nothing for the guardian. */
export function GitHubPanel({ github }: { github: TeamGitHub | undefined }) {
  const { t } = useTranslation("settings");
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const { confirm, dialog } = useConfirm();

  async function connect() {
    const tab = reservePlatformPage();
    setBusy(true);
    try {
      await openReservedPage(tab, async () => {
        const { url } = await fetchJson<{ url: string }>(`${BASE}/link`, {
          method: "POST",
          fallback: t("team.github.connectFailed"),
        });
        return url;
      });
    } catch (error) {
      toast.error((error instanceof Error && error.message) || t("team.github.connectFailed"));
    } finally {
      setBusy(false);
    }
  }

  async function decline() {
    setBusy(true);
    try {
      await fetchJson(`${BASE}/decline`, {
        method: "POST",
        fallback: t("team.github.declineFailed"),
      });
    } catch (error) {
      toast.error((error instanceof Error && error.message) || t("team.github.declineFailed"));
    } finally {
      setBusy(false);
      void queryClient.invalidateQueries({ queryKey: TEAM_GITHUB_QUERY_KEY });
    }
  }

  if (!showTeamGitHub(github)) return null;
  const account = github.account;
  let actions: ReactNode;
  if (account) {
    actions = (
      <IconButton
        size="sm"
        label={t("team.github.disconnect")}
        icon={<Unlink />}
        className="text-muted-foreground hover:text-foreground"
        disabled={busy}
        onClick={() =>
          confirm(
            {
              title: t("team.github.disconnectTitle"),
              description: t("team.github.disconnectBody"),
              confirmLabel: t("common.disconnect"),
            },
            () => void decline(),
          )
        }
      />
    );
  } else {
    actions = (
      <>
        <IconButton
          size="sm"
          label={t("team.github.connect")}
          icon={<Link2 />}
          disabled={busy}
          onClick={() => void connect()}
        />
        {github.choice === "undecided" && (
          <IconButton
            size="sm"
            label={t("team.github.decline")}
            icon={<X />}
            className="text-muted-foreground hover:text-foreground"
            disabled={busy}
            onClick={() => void decline()}
          />
        )}
      </>
    );
  }
  return (
    <>
      <AccountPanel
        icon={<GithubIcon className="size-4 shrink-0 text-muted-foreground" />}
        platform="GitHub"
        shown={account ? { name: account.login, avatarUrl: account.avatarUrl } : null}
        empty={
          github.choice === "declined" ? t("team.github.declined") : t("team.github.notConnected")
        }
        tone={account ? "filled" : "open"}
        actions={actions}
      />
      {dialog}
    </>
  );
}

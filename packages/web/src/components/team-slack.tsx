import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link2, Unlink } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { SlackIcon } from "@/components/brand-icons/slack-icon";
import { AccountPanel } from "@/components/team-discord";
import { IconButton } from "@/components/ui/icon-button";
import { isElectronShell } from "@/lib/electron-shell";
import { fetchJson } from "@/lib/fetch-json";

// Each person's Slack account, in a panel under their line on Settings → Team,
// one for each workspace connected to this Rome. A person connects only their
// own, on Slack's page through Rome Cloud, with no code. Everyone else's panel
// only says which account it is. Contract: rome-cloud docs/slack-gateway.md
// (account links).

/** A Slack account someone connected, with the name and avatar it showed. */
export interface SlackAccountSeen {
  userId: string;
  name: string | null;
  avatarUrl: string | null;
}

/** One workspace connected to this Rome, and the team's accounts in it. */
export interface TeamSlackWorkspace {
  teamId: string;
  teamName: string;
  /** The signed-in person's Slack account, or null. */
  you: SlackAccountSeen | null;
  /** The guardian's Slack account, or null. */
  guardian: SlackAccountSeen | null;
  /** The Slack account of each member who connected one, by email. */
  members: Record<string, SlackAccountSeen>;
}

/** `GET /api/connections/slack-app/team`. */
export interface TeamSlack {
  workspaces: TeamSlackWorkspace[];
}

const BASE = "/api/connections/slack-app";
export const TEAM_SLACK_QUERY_KEY = ["team-slack"] as const;

/** The team's Slack accounts. Read again every time the page comes back into
 *  view, also within the usual staleness window, as after Slack's page in
 *  another tab. */
export function useTeamSlack() {
  return useQuery({
    queryKey: TEAM_SLACK_QUERY_KEY,
    queryFn: () =>
      fetchJson<TeamSlack>(`${BASE}/team`, { fallback: "Failed to load Slack accounts." }),
    refetchOnWindowFocus: "always",
  });
}

/** Slack's page where the signed-in person connects their own account in
 *  workspace `teamId`. Rejects with the server's words, or with none. */
async function slackAccountLink(teamId: string): Promise<string> {
  const response = await fetch(`${BASE}/account-link`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ teamId }),
  });
  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as { error?: unknown } | null;
    throw new Error(typeof payload?.error === "string" ? payload.error : "");
  }
  return ((await response.json()) as { url: string }).url;
}

/**
 * The Slack panels under one person's line, one for each workspace. Someone
 * else's panel only shows their account, or that they connected none. The
 * signed-in person's own panel connects it or disconnects it. Null while no
 * workspace is connected to this Rome.
 */
export function SlackPanels({
  slack,
  mine,
  accountIn,
}: {
  slack: TeamSlack | undefined;
  /** Whether the panels are the signed-in person's own. */
  mine: boolean;
  /** Someone else's Slack account in a workspace, or undefined for none. */
  accountIn: (workspace: TeamSlackWorkspace) => SlackAccountSeen | undefined;
}): ReactNode {
  const workspaces = slack?.workspaces ?? [];
  if (workspaces.length === 0) return null;
  return workspaces.map((workspace) => (
    <SlackPanel
      key={workspace.teamId}
      workspace={workspace}
      mine={mine}
      account={accountIn(workspace)}
      // One workspace needs no name: the panel is the person's Slack account.
      named={workspaces.length > 1}
    />
  ));
}

function SlackPanel({
  workspace,
  mine,
  account,
  named,
}: {
  workspace: TeamSlackWorkspace;
  mine: boolean;
  account: SlackAccountSeen | undefined;
  /** Whether to say which workspace the panel is for. */
  named: boolean;
}) {
  const { t } = useTranslation("settings");
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const where = named && workspace.teamName ? workspace.teamName : null;

  async function connect() {
    // Opened during the click, before the link is known, so no popup blocker
    // stops it. The Mac app hands every page to the system browser.
    const tab = isElectronShell() ? null : window.open("", "_blank");
    setBusy(true);
    try {
      const url = await slackAccountLink(workspace.teamId);
      if (tab) {
        tab.opener = null;
        tab.location.href = url;
      } else if (isElectronShell()) {
        window.open(url);
      } else {
        window.location.assign(url);
      }
    } catch (error) {
      tab?.close();
      toast.error((error instanceof Error && error.message) || t("team.slack.connectFailed"));
    } finally {
      setBusy(false);
    }
  }

  async function disconnect() {
    setBusy(true);
    try {
      await fetchJson(`${BASE}/account/${encodeURIComponent(workspace.teamId)}`, {
        method: "DELETE",
        fallback: t("team.slack.disconnectFailed"),
      });
    } catch (error) {
      toast.error((error instanceof Error && error.message) || t("team.slack.disconnectFailed"));
    } finally {
      setBusy(false);
      void queryClient.invalidateQueries({ queryKey: TEAM_SLACK_QUERY_KEY });
    }
  }

  const shown = mine ? (workspace.you ?? undefined) : account;
  let actions: ReactNode = null;
  if (mine && !shown) {
    actions = (
      <IconButton
        size="sm"
        label={where ? t("team.slack.connectIn", { workspace: where }) : t("team.slack.connect")}
        icon={<Link2 />}
        disabled={busy}
        onClick={() => void connect()}
      />
    );
  } else if (mine) {
    actions = (
      <IconButton
        size="sm"
        label={
          where ? t("team.slack.disconnectIn", { workspace: where }) : t("team.slack.disconnect")
        }
        icon={<Unlink />}
        className="text-muted-foreground hover:text-foreground"
        disabled={busy}
        onClick={() => void disconnect()}
      />
    );
  }
  const name = shown ? (shown.name ?? shown.userId) : null;

  return (
    <AccountPanel
      icon={<SlackIcon className="size-4 shrink-0" />}
      platform={where ? `Slack, ${where}` : "Slack"}
      shown={
        shown && name
          ? { name: where ? `${name} · ${where}` : name, avatarUrl: shown.avatarUrl }
          : null
      }
      empty={
        where ? t("team.slack.notConnectedIn", { workspace: where }) : t("team.slack.notConnected")
      }
      tone={mine && !shown ? "open" : "filled"}
      actions={actions}
    />
  );
}

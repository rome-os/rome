import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
  discordAccountLink,
  openDiscordPage,
} from "@/components/connections/discord-servers-section";
import { ArrowLeftRight, Link2, Unlink } from "lucide-react";
import { DiscordIcon } from "@/components/brand-icons/connection-badges";
import { AccountPanel } from "@/components/team-platforms";
import { IconButton } from "@/components/ui/icon-button";
import { useConfirm } from "@/components/rome-confirm-dialog";
import { fetchJson } from "@/lib/fetch-json";
import { reservePageTab } from "@/lib/external-page";

// Each person's Discord account, in a panel of its own under their line on
// Settings → Team. A person connects only their own, on Discord's page through
// Rome Cloud, with no code, and their direct messages to Rome's bot then come
// to this Rome. Everyone else's line only says which account it is. Contract:
// rome-cloud docs/discord-gateway.md (account links).

/** A Discord account someone connected, with the name and avatar it showed. */
export interface DiscordAccountSeen {
  userId: string;
  name: string | null;
  avatarUrl: string | null;
}

/** `GET /api/connections/discord-app/team`. */
export interface TeamDiscord {
  /** Whether Rome's Discord bot is connected on this Rome. */
  on: boolean;
  /** The signed-in person's Discord account, or null. */
  you: DiscordAccountSeen | null;
  /** Whether their direct messages come to this Rome; null when unknown. */
  directHere: boolean | null;
  /** The guardian's Discord account, or null. */
  guardian: DiscordAccountSeen | null;
  /** The Discord account of each member who connected one, by email. */
  members: Record<string, DiscordAccountSeen>;
}

const BASE = "/api/connections/discord-app";
export const TEAM_DISCORD_QUERY_KEY = ["team-discord"] as const;

/** The team's Discord accounts. Read again every time the page comes back
 *  into view, also within the usual staleness window, as after Discord's page
 *  in another tab. */
export function useTeamDiscord() {
  return useQuery({
    queryKey: TEAM_DISCORD_QUERY_KEY,
    queryFn: () =>
      fetchJson<TeamDiscord>(`${BASE}/team`, { fallback: "Failed to load Discord accounts." }),
    refetchOnWindowFocus: "always",
  });
}

/**
 * The Discord panel under one person's line: Discord's mark, then the
 * account's avatar and name, as wide as the row. Someone else's panel only
 * shows their account, or that they connected none. The signed-in person's own
 * panel connects it, disconnects it, or moves their direct messages here, and
 * turns to a warning while those go to another Rome. Nothing while Rome's
 * Discord bot is off.
 */
export function DiscordPanel({
  discord,
  mine,
  account,
}: {
  discord: TeamDiscord | undefined;
  /** Whether the panel is the signed-in person's own. */
  mine: boolean;
  /** Someone else's Discord account, or undefined when they connected none. */
  account?: DiscordAccountSeen | undefined;
}) {
  const { t } = useTranslation("settings");
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const { confirm, dialog } = useConfirm();

  async function connect() {
    const tab = reservePageTab();
    setBusy(true);
    try {
      await openDiscordPage(tab, discordAccountLink);
    } catch (error) {
      toast.error((error instanceof Error && error.message) || t("team.discord.connectFailed"));
    } finally {
      setBusy(false);
    }
  }

  async function disconnect() {
    setBusy(true);
    try {
      await fetchJson(`${BASE}/account`, {
        method: "DELETE",
        fallback: t("team.discord.disconnectFailed"),
      });
    } catch (error) {
      toast.error((error instanceof Error && error.message) || t("team.discord.disconnectFailed"));
    } finally {
      setBusy(false);
      void queryClient.invalidateQueries({ queryKey: TEAM_DISCORD_QUERY_KEY });
    }
  }

  const shown = mine ? (discord?.you ?? undefined) : account;
  const away = mine && shown !== undefined && discord?.directHere === false;
  let actions: ReactNode = null;
  if (mine && !shown) {
    actions = (
      <IconButton
        size="sm"
        label={t("team.discord.connect")}
        icon={<Link2 />}
        disabled={busy}
        onClick={() => void connect()}
      />
    );
  } else if (mine) {
    actions = (
      <>
        {away && (
          <IconButton
            size="sm"
            label={t("team.discord.useHere")}
            icon={<ArrowLeftRight />}
            disabled={busy}
            onClick={() => void connect()}
          />
        )}
        <IconButton
          size="sm"
          label={t("team.discord.disconnect")}
          icon={<Unlink />}
          className="text-muted-foreground hover:text-foreground"
          disabled={busy}
          onClick={() =>
            confirm(
              {
                title: t("team.discord.disconnectTitle"),
                description: t("team.discord.disconnectBody"),
                confirmLabel: t("common.disconnect"),
              },
              () => void disconnect(),
            )
          }
        />
      </>
    );
  }

  if (!discord?.on) return null;
  return (
    <>
      <AccountPanel
        icon={<DiscordIcon className="size-4 shrink-0 text-muted-foreground" />}
        platform="Discord"
        shown={shown ? { name: shown.name ?? shown.userId, avatarUrl: shown.avatarUrl } : null}
        empty={t("team.discord.notConnected")}
        tone={away ? "warning" : mine && !shown ? "open" : "filled"}
        actions={actions}
        note={away ? t("team.discord.directElsewhere") : undefined}
      />
      {dialog}
    </>
  );
}

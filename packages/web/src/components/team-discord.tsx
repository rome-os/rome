import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
  discordAccountLink,
  openDiscordPage,
  reserveDiscordTab,
} from "@/components/connections/discord-servers-section";
import { DiscordIcon } from "@/components/brand-icons/connection-badges";
import { Button } from "@/components/ui/button";
import { fetchJson } from "@/lib/fetch-json";
import { cn } from "@/lib/utils";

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
  /** The guardian, by name, and their Discord account. */
  guardian: { name: string | null; discord: DiscordAccountSeen | null };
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
  if (!discord?.on) return null;

  async function connect() {
    const tab = reserveDiscordTab();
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

  const shown = mine ? (discord.you ?? undefined) : account;
  const away = mine && shown !== undefined && discord.directHere === false;
  let actions: ReactNode = null;
  if (mine && !shown) {
    actions = (
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={busy}
        onClick={() => void connect()}
      >
        {t("team.discord.connect")}
      </Button>
    );
  } else if (mine) {
    actions = (
      <>
        {away && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => void connect()}
          >
            {t("team.discord.useHere")}
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={() => void disconnect()}
        >
          {t("team.discord.disconnect")}
        </Button>
      </>
    );
  }

  return (
    <div
      className={cn(
        "flex flex-col gap-1 rounded-8 px-3 py-2",
        away
          ? "bg-warning-bg"
          : mine && !shown
            ? "border border-dashed border-border-strong"
            : "bg-surface-muted",
      )}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <DiscordIcon className="size-4 shrink-0 text-muted-foreground" />
        <span className="sr-only">Discord</span>
        {shown?.avatarUrl && (
          <img src={shown.avatarUrl} alt="" className="size-6 shrink-0 rounded-full" />
        )}
        <span
          className={cn(
            "flex min-w-24 flex-1 truncate text-ui",
            shown ? "text-foreground" : "text-muted-foreground",
          )}
        >
          {shown ? (shown.name ?? shown.userId) : t("team.discord.notConnected")}
        </span>
        {actions && <div className="ml-auto flex shrink-0 items-center gap-2">{actions}</div>}
      </div>
      {away && (
        <span className="text-aux text-warning-fg">{t("team.discord.directElsewhere")}</span>
      )}
    </div>
  );
}

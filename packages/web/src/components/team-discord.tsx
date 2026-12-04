import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
  discordAccountLink,
  openDiscordPage,
  reserveDiscordTab,
} from "@/components/connections/discord-servers-section";
import { ArrowLeftRight, Link2, Plus, Unlink } from "lucide-react";
import {
  DiscordIcon,
  FeishuIcon,
  TelegramIcon,
  WhatsAppIcon,
} from "@/components/brand-icons/connection-badges";
import { SlackIcon } from "@/components/brand-icons/slack-icon";
import { IconButton } from "@/components/ui/icon-button";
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
  alone = false,
}: {
  discord: TeamDiscord | undefined;
  /** Whether the panel is the signed-in person's own. */
  mine: boolean;
  /** Someone else's Discord account, or undefined when they connected none. */
  account?: DiscordAccountSeen | undefined;
  /** Shows the panel by itself, as wide as its column, with no "Connect more
   *  platforms" card beside it. */
  alone?: boolean;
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
          onClick={() => void disconnect()}
        />
      </>
    );
  }

  const panel = (
    <div
      className={cn(
        "flex min-h-11 w-full flex-col justify-center gap-1 rounded-8 px-3 py-2",
        away
          ? "bg-warning-bg"
          : mine && !shown
            ? "border border-dashed border-border-strong"
            : "bg-surface-muted",
      )}
    >
      <div className="flex items-center gap-3">
        <DiscordIcon className="size-4 shrink-0 text-muted-foreground" />
        <span className="sr-only">Discord</span>
        {shown?.avatarUrl && (
          <img src={shown.avatarUrl} alt="" className="size-6 shrink-0 rounded-full" />
        )}
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-ui",
            shown ? "text-foreground" : "text-muted-foreground",
          )}
        >
          {shown ? (shown.name ?? shown.userId) : t("team.discord.notConnected")}
        </span>
        {actions && <div className="flex shrink-0 items-center gap-1">{actions}</div>}
      </div>
      {away && (
        <span className="text-aux text-warning-fg">{t("team.discord.directElsewhere")}</span>
      )}
    </div>
  );
  if (alone) return panel;

  return (
    // Side by side, each a column of a grid that holds two on a dialog-wide
    // row and three on a wider one, and one under the other on a phone.
    <div className="@container">
      <div className="grid grid-cols-1 gap-2 @xl:grid-cols-2 @4xl:grid-cols-3">
        {panel}
        {mine && <MorePlatforms />}
      </div>
    </div>
  );
}

/** The platforms a person will connect here next. */
const MORE_PLATFORMS = [
  { name: "Slack", Icon: SlackIcon },
  { name: "Feishu", Icon: FeishuIcon },
  { name: "Telegram", Icon: TelegramIcon },
  { name: "WhatsApp", Icon: WhatsAppIcon },
] as const;

/** "Connect more platforms": a card the size of the Discord panel, beside it
 *  on a wide screen and under it on a phone, that answers it is coming soon. */
function MorePlatforms() {
  const { t } = useTranslation("settings");
  return (
    <button
      type="button"
      onClick={() => toast(t("team.discord.comingSoonAll"))}
      className="flex min-h-11 w-full items-center gap-3 rounded-8 border border-dashed border-border-strong px-3 py-2 text-left text-muted-foreground transition-colors hover:bg-surface-muted hover:text-foreground"
    >
      <Plus className="size-4 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1 truncate text-ui">{t("team.discord.morePlatforms")}</span>
      <span className="flex shrink-0 items-center gap-1" aria-hidden>
        {MORE_PLATFORMS.map(({ name, Icon }) => (
          <Icon key={name} className="size-4 opacity-70" />
        ))}
      </span>
    </button>
  );
}

import { useState, type ComponentType, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { User } from "lucide-react";
import { ConnectionBrandBadge } from "@/components/brand-icons/connection-badges";
import { ConnectionSlotCard } from "@/components/connection-slot-card";
import {
  AccountActions,
  disconnectCost,
  useDisconnect,
} from "@/components/connections/account-actions";
import { connectionIdentitySubtitle, type ConnectionSlot } from "@/lib/connection-cards";
import { startPath } from "@rome/api-types/connection-kind-entries";
import { reservePlatformPage, type PlatformPage } from "@/lib/external-page";
import { TileConnect } from "@/components/connections/tile-connect";
import { DiscordAppView, openDiscordPage } from "@/components/connections/discord-app-view";
import { SlackAppView } from "@/components/connections/slack-app-view";

// Every Talk channel connects through the setup, driven by `TileConnect` as
// every other entry point is: a form or a QR code in its dialog, a platform
// page opened for the guardian. What used to be seven near-identical
// per-service cards is a single component driven by the
// {@link ChannelConnectConfig} table below; the only things a channel varies
// are a couple of copy keys and its connected view.

// ── Config ──────────────────────────────────────────────────────────────────

/** What a channel's own connected view gets from the card. */
export interface ConnectedViewProps {
  slot: ConnectionSlot;
  /** What the connection lets the agent do, as every connection says it. */
  intro: ReactNode;
  /** Disconnects the whole connection at once: the view asks first, in its
   *  own words. */
  disconnect: () => void;
  disconnecting: boolean;
}

export interface ChannelConnectConfig {
  /** Setup service id — addresses the setup (`useSetup`/`SetupRenderer`) and,
   *  by default, the brand badge and copy namespace. */
  service: string;
  /** Setup header icon override; defaults to the service brand badge. */
  icon?: ReactNode;
  /** Copy key for the connected title when the slot has no folded identity. */
  identityFallbackKey?: string;
  /** Disconnect-failed fallback copy key; defaults to
   *  `channels.disconnectFailedFallback`. */
  disconnectFailedKey?: string;
  /** What a working connection shows in place of the card, such as one
   *  card per Slack workspace or Discord server Rome is in. */
  connectedView?: ComponentType<ConnectedViewProps>;
  /** The one line an unconnected card shows in place of its bullets. */
  blurbKey?: string;
  /** Copy key of the connect button; defaults to `common.connect`. */
  connectLabelKey?: string;
  /** A page to open once connecting is done, such as Discord's page that adds
   *  Rome's bot to a server: one click connects and opens it. `reserve` runs
   *  in the click (null when the browser blocked it), `open` after the
   *  connect; `failedKey` words an `open` that failed. */
  pageAfterConnect?: {
    reserve: () => PlatformPage | null;
    open: (page: PlatformPage | null) => Promise<void>;
    failedKey: string;
  };
}

/** The personal-account glyph — a muted user circle instead of the brand badge,
 *  which Telegram's bots show. */
function PersonalAccountIcon() {
  return (
    <div className="flex size-9 items-center justify-center rounded-full bg-muted text-muted-foreground">
      <User className="size-5" aria-hidden />
    </div>
  );
}

/** Per-service channel-card config, keyed by setup service id. */
export const CHANNEL_CONFIGS: Record<string, ChannelConnectConfig> = {
  telegram: {
    service: "telegram",
  },
  telegram_user: {
    service: "telegram_user",
    icon: <PersonalAccountIcon />,
    identityFallbackKey: "channels.telegramUser.fallbackName",
    disconnectFailedKey: "channels.telegramUser.disconnectFailedFallback",
  },
  line: {
    service: "line",
  },
  whatsapp: {
    service: "whatsapp",
  },
  linkedin: {
    service: "linkedin",
  },
  discord: {
    service: "discord",
  },
  feishu: {
    service: "feishu",
  },
  email: {
    service: "email",
  },
  slack_app: {
    service: "slack_app",
    connectedView: SlackAppView,
  },
  discord_app: {
    service: "discord_app",
    identityFallbackKey: "common:appName",
    connectedView: DiscordAppView,
    blurbKey: "channels.discordApp.blurb",
    connectLabelKey: "channels.discordApp.link",
    pageAfterConnect: {
      reserve: reservePlatformPage,
      open: openDiscordPage,
      failedKey: "channels.discordApp.addFailed",
    },
  },
  agents: {
    service: "agents",
  },
};

// ── ChannelConnectCard ──────────────────────────────────────────────────────

export interface ChannelConnectCardProps {
  config: ChannelConnectConfig;
  /** The kind's name, as connecting says it. */
  name: string;
  slot: ConnectionSlot;
  role: "primary" | "secondary";
  onRefresh: () => void | Promise<void>;
  /** Connect a new account of the service rather than the slot's own. */
  another?: boolean;
  /** Cancel the setup when the card goes away. Defaults to `another`. */
  cancelOnLeave?: boolean;
  /** Fired after a setup connects, in place of the refresh, with the
   *  connection it connected when core reports it. */
  onConnected?: (connectionId: string | null) => void;
}

/**
 * The single channel connect card. When connected it shows the folded identity +
 * Disconnect (and, per config, a "linked as guardian" note); when not, it runs
 * the setup through the standard renderers (plus any per-service custom
 * renderer). A channel that reads connected was guardian-linked during the
 * terminal grant, so there is no separate verify-status polling.
 */
export function ChannelConnectCard({
  config,
  name,
  slot,
  role,
  onRefresh,
  another = false,
  cancelOnLeave,
  onConnected,
}: ChannelConnectCardProps) {
  const { t } = useTranslation("settings");
  const connected = slot.state !== null;
  // A broken connection is fixed in place: disconnecting would remove the
  // account, and an account that connects again starts with no history.
  const broken = slot.status?.state === "broken";

  const [error, setError] = useState<string | null>(null);

  // The setup starts where core starts it: at the account to fix it, or at
  // the kind to connect one, which is another account once the kind has one.
  const target = (another ? null : slot.connectionId) ?? config.service;
  const connect = (again: boolean, prominent: boolean) => (
    <TileConnect
      service={config.service}
      name={name}
      start={startPath(target)}
      again={again}
      label={again ? undefined : config.connectLabelKey && t(config.connectLabelKey)}
      prominent={prominent}
      resume={slot.activeSetupCid ?? undefined}
      cancelOnLeave={cancelOnLeave ?? another}
      onConnected={
        onConnected &&
        ((connectionId) => {
          setError(null);
          onConnected(connectionId);
        })
      }
      onRefresh={() => {
        // A connect that went through answers an earlier failure.
        setError(null);
        void onRefresh();
      }}
      onFlash={setError}
    />
  );

  const identityTitle = connected
    ? (slot.identity ?? (config.identityFallbackKey ? t(config.identityFallbackKey) : null))
    : null;
  const { disconnect, disconnecting } = useDisconnect({
    connectionId: slot.connectionId,
    // A fallback title, such as "Rome" for Discord, does not name the account.
    name: slot.identity,
    onDisconnected: async () => {
      setError(null);
      await onRefresh();
    },
    onFailed: (message: string) =>
      setError(message || t(config.disconnectFailedKey ?? "channels.disconnectFailedFallback")),
  });

  const accountActions = connected ? (
    <AccountActions
      name={slot.identity}
      disconnect={disconnect}
      disconnecting={disconnecting}
      cost={disconnectCost(config.service, slot.link)}
      reconnect={broken ? connect(true, false) : undefined}
    />
  ) : undefined;

  // A working connection of a kind with its own view, such as one card per
  // Slack workspace or Discord server, draws that view in place of the card,
  // with what the connection lets the agent do in it.
  if (config.connectedView && connected && !broken) {
    return (
      <div className="space-y-4">
        {error && <p className="text-aux text-destructive-fg">{error}</p>}
        <config.connectedView
          slot={slot}
          intro={
            <ConnectionSlotCard
              service={config.service}
              slot={slot}
              state="connected"
              role={role}
              headerless
            />
          }
          disconnect={() => void disconnect?.()}
          disconnecting={disconnecting}
        />
      </div>
    );
  }

  return (
    <ConnectionSlotCard
      service={config.service}
      slot={slot}
      state={connected ? "connected" : "unconnected"}
      role={role}
      icon={config.icon ?? <ConnectionBrandBadge connection={config.service} />}
      identityTitle={identityTitle}
      connectedSubtitle={connectionIdentitySubtitle(slot.display, identityTitle)}
      action={accountActions}
      plain={Boolean(config.blurbKey) && !connected}
    >
      {error && <p className="text-aux text-destructive-fg">{error}</p>}

      {connected ? null : (
        <div
          className={
            config.blurbKey
              ? "flex flex-wrap items-center gap-4 rounded-12 border border-border bg-surface p-4"
              : "space-y-3"
          }
        >
          {config.blurbKey && (
            <div className="min-w-0 flex-1 space-y-1">
              <p className="text-ui font-medium text-foreground">{t(config.blurbKey)}</p>
              <p className="text-aux text-muted-foreground">{t(`${config.blurbKey}Detail`)}</p>
            </div>
          )}
          {connect(false, role === "primary")}
        </div>
      )}
    </ConnectionSlotCard>
  );
}

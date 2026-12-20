import { type ReactNode, useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Plus } from "lucide-react";
import type { ConnectedViewProps } from "@/components/channels/channel-connect-card";
import { CommunityCard } from "@/components/connections/community-card";
import { CommunityTrustSwitch } from "@/components/connections/community-trust";
import { RomeConfirmDialog } from "@/components/rome-confirm-dialog";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { openReservedPage, reservePlatformPage, type PlatformPage } from "@/lib/external-page";

/** A server bound to this Rome, as the Discord bot's Worker lists it. */
interface DiscordServer {
  serverId: string;
  serverName: string;
  /** Its icon on Discord's CDN, or null when it has none. */
  serverIcon: string | null;
  /** Its installation, or null while Rome Cloud names none. */
  installationId: string | null;
  /** Whether someone trusts the installation. */
  trusted: boolean;
}

const BASE = "/api/connections/discord-app";

async function readError(response: Response): Promise<string | null> {
  const payload = (await response.json().catch(() => null)) as {
    error?: unknown;
  } | null;
  return typeof payload?.error === "string" ? payload.error : null;
}

/** A Discord page Rome Cloud signs for this Rome, from `path`. Rejects with
 *  the server's words, or with none. */
async function discordLink(path: string): Promise<string> {
  const response = await fetch(`${BASE}/${path}`, { method: "POST" });
  if (!response.ok) throw new Error((await readError(response)) ?? "");
  const { url } = (await response.json()) as { url: string };
  return url;
}

/** Discord's page that adds Rome's bot to a server and connects this server to Rome. */
const discordInstallLink = () => discordLink("install-link");

/** Discord's page where the signed-in person connects their own Discord account. */
export const discordAccountLink = () => discordLink("account-link");

/** When Rome last sent the guardian to Discord's page. Coming back to this
 *  tab soon after reads the server list again; any other focus does not, so
 *  the shared bot is not asked on every tab switch. */
let sentToDiscordAt = 0;
const BACK_FROM_DISCORD_MS = 10 * 60_000;

/** Opens Discord's page in `tab`, from `reservePlatformPage`, and notes when, so
 *  coming back reads the server list again. */
export async function openDiscordPage(
  tab: PlatformPage | null,
  link: () => Promise<string> = discordInstallLink,
): Promise<void> {
  await openReservedPage(tab, async () => {
    const url = await link();
    sentToDiscordAt = Date.now();
    return url;
  });
}

/**
 * The page of Rome's working Discord bot: one card per server it was added
 * to, two to a row where the page is wide, each with Remove and whether
 * everyone there can use Rome, then Add server, or Add another server once
 * Rome is in one; then what the connection lets the agent do; last a quiet
 * Disconnect Discord, which ends the whole connection once confirmed.
 * Removing the last server keeps the connection, so direct messages still
 * reach Rome. Adding happens on Discord's own page, in a new tab; the list
 * reads again when the guardian comes back to this one.
 */
export function DiscordAppView({ intro, disconnect, disconnecting }: ConnectedViewProps) {
  const { t } = useTranslation("settings");
  const [servers, setServers] = useState<DiscordServer[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  // Whether Disconnect Discord waits for the guardian to confirm it.
  const [confirmingDisconnect, setConfirmingDisconnect] = useState(false);
  // The server whose Remove waits for the guardian to confirm it.
  const [confirming, setConfirming] = useState<DiscordServer | null>(null);
  const [reads, setReads] = useState(0);
  const load = useCallback(async () => {
    try {
      const response = await fetch(`${BASE}/servers`);
      if (!response.ok) throw new Error(String(response.status));
      const data = (await response.json()) as { servers: DiscordServer[] };
      setServers(data.servers);
      setReads((n) => n + 1);
      setLoadError(false);
    } catch {
      setLoadError(true);
    }
  }, []);

  useEffect(() => {
    void load();
    // Discord's page runs in another tab: coming back from it reads the list again.
    const again = () => {
      if (
        document.visibilityState === "visible" &&
        Date.now() - sentToDiscordAt < BACK_FROM_DISCORD_MS
      ) {
        void load();
      }
    };
    window.addEventListener("focus", again);
    document.addEventListener("visibilitychange", again);
    return () => {
      window.removeEventListener("focus", again);
      document.removeEventListener("visibilitychange", again);
    };
  }, [load]);

  async function addToServer() {
    setActionError(null);
    const tab = reservePlatformPage();
    setAdding(true);
    try {
      await openDiscordPage(tab);
    } catch (error) {
      setActionError(
        (error instanceof Error && error.message) || t("channels.discordApp.addFailed"),
      );
    } finally {
      setAdding(false);
    }
  }

  async function remove(server: DiscordServer) {
    setActionError(null);
    setRemoving(server.serverId);
    try {
      const response = await fetch(`${BASE}/servers/${encodeURIComponent(server.serverId)}`, {
        method: "DELETE",
      });
      if (!response.ok) throw new Error();
      await load();
    } catch {
      setActionError(t("channels.discordApp.removeFailed", { name: server.serverName }));
    } finally {
      setRemoving(null);
    }
  }

  const listed = servers ?? [];
  const loadFailed = loadError && (
    <div className="flex items-center gap-2">
      <p className="text-aux text-destructive-fg">{t("channels.discordApp.loadFailed")}</p>
      <Button variant="outline" size="sm" onClick={() => void load()}>
        {t("channels.discordApp.retry")}
      </Button>
    </div>
  );

  let cards: ReactNode;
  if (servers === null) {
    cards = loadError ? null : <Skeleton className="h-28 w-full max-w-md rounded-12" />;
  } else if (listed.length === 0) {
    cards = loadError ? null : (
      <div className="w-full max-w-md rounded-12 border border-dashed border-border-strong px-4 py-6 text-center text-ui text-muted-foreground">
        {t("channels.discordApp.empty")}
      </div>
    );
  } else {
    // Two cards to a row where the page is wide enough, one where it is not.
    cards = (
      <div className="grid w-full max-w-4xl gap-4 @xl:grid-cols-2">
        {listed.map((server) => {
          const name = server.serverName || server.serverId;
          return (
            <CommunityCard
              key={server.serverId}
              name={name}
              icon={server.serverIcon}
              action={
                removing === server.serverId ? (
                  <span className="text-aux text-muted-foreground">
                    {t("channels.discordApp.removing")}
                  </span>
                ) : (
                  <Button
                    variant="destructive"
                    size="sm"
                    disabled={removing !== null}
                    onClick={() => setConfirming(server)}
                    aria-label={t("channels.discordApp.removeNamed", { name })}
                  >
                    {t("channels.discordApp.remove")}
                  </Button>
                )
              }
            >
              {server.installationId && (
                <CommunityTrustSwitch
                  community="server"
                  installationId={server.installationId}
                  trusted={server.trusted}
                  readAt={reads}
                  disabled={removing === server.serverId}
                  onChanged={load}
                />
              )}
            </CommunityCard>
          );
        })}
      </div>
    );
  }

  return (
    <div className="@container flex flex-col gap-4">
      {cards}
      {loadFailed}
      {actionError && <p className="text-aux text-destructive-fg">{actionError}</p>}
      <Button className="self-start" onClick={() => void addToServer()} disabled={adding}>
        <Plus data-icon="inline-start" aria-hidden />
        {listed.length > 0 ? t("channels.discordApp.addAnother") : t("channels.discordApp.add")}
      </Button>
      {intro}
      {/* Ends the whole connection, so it stays quiet at the very end. */}
      <Button
        variant="ghost"
        size="sm"
        className="-ml-2 self-start text-muted-foreground"
        onClick={() => setConfirmingDisconnect(true)}
        disabled={disconnecting}
        aria-label={
          disconnecting
            ? undefined
            : t("connections.accounts.disconnectConfirm", { name: "Discord" })
        }
      >
        {disconnecting ? t("common.disconnecting") : t("common.disconnect")}
      </Button>
      <RomeConfirmDialog
        open={confirmingDisconnect}
        destructive
        title={t("channels.discordApp.disconnectConfirmTitle")}
        description={t("channels.discordApp.disconnectConfirmBody")}
        confirmLabel={t("common.disconnect")}
        onCancel={() => setConfirmingDisconnect(false)}
        onConfirm={() => {
          setConfirmingDisconnect(false);
          disconnect();
        }}
      />
      <RomeConfirmDialog
        open={confirming !== null}
        destructive
        title={t("channels.discordApp.removeTitle", {
          name: confirming?.serverName || confirming?.serverId,
        })}
        description={t("channels.discordApp.removeBody")}
        confirmLabel={t("channels.discordApp.remove")}
        onCancel={() => setConfirming(null)}
        onConfirm={() => {
          const server = confirming;
          setConfirming(null);
          if (server) void remove(server);
        }}
      />
    </div>
  );
}

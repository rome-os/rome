import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { CommunityTrustSwitch } from "@/components/connections/community-trust";
import { RomeConfirmDialog } from "@/components/rome-confirm-dialog";
import { Button } from "@/components/ui/button";
import {
  ListRow,
  ListRowContent,
  ListRowDescription,
  ListRowTitle,
} from "@/components/ui/list-row";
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
 * The servers Rome's working Discord bot was added to, as rows of its account's
 * card: each with Remove and whether everyone there can use Rome, under a row
 * that adds it to another. Removing the last server keeps the connection, so
 * direct messages still reach Rome. Adding happens on Discord's own page, in a
 * new tab; the list reads again when the guardian comes back to this one.
 */
export function DiscordServers() {
  const { t } = useTranslation("settings");
  const [servers, setServers] = useState<DiscordServer[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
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

  const failure = loadError ? t("channels.discordApp.loadFailed") : actionError;
  return (
    <>
      <ListRow className="flex-wrap">
        <ListRowContent>
          <ListRowTitle>{t("channels.discordApp.servers")}</ListRowTitle>
          {servers?.length === 0 && !loadError ? (
            <ListRowDescription>{t("channels.discordApp.empty")}</ListRowDescription>
          ) : null}
        </ListRowContent>
        <Button
          variant={servers?.length === 0 ? "default" : "outline"}
          size="sm"
          onClick={() => void addToServer()}
          disabled={adding}
        >
          {t("channels.discordApp.add")}
        </Button>
      </ListRow>
      {failure ? (
        <ListRow>
          <ListRowContent className="text-aux text-destructive-fg">{failure}</ListRowContent>
          {loadError ? (
            <Button variant="outline" size="sm" onClick={() => void load()}>
              {t("channels.discordApp.retry")}
            </Button>
          ) : null}
        </ListRow>
      ) : null}
      {servers === null && !loadError ? (
        <ListRow>
          <Skeleton className="h-5 w-40" />
        </ListRow>
      ) : null}
      {(servers ?? []).map((server) => {
        const name = server.serverName || server.serverId;
        return (
          <ListRow key={server.serverId} role="group" aria-label={name}>
            <ListRowContent className="space-y-1">
              <div className="flex items-center gap-3">
                <p className="min-w-0 flex-1 wrap-anywhere">{name}</p>
                {removing === server.serverId ? (
                  <span className="text-aux text-muted-foreground">
                    {t("channels.discordApp.removing")}
                  </span>
                ) : (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="-mr-2"
                    disabled={removing !== null}
                    onClick={() => setConfirming(server)}
                    aria-label={t("channels.discordApp.removeNamed", { name })}
                  >
                    {t("channels.discordApp.remove")}
                  </Button>
                )}
              </div>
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
            </ListRowContent>
          </ListRow>
        );
      })}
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
    </>
  );
}

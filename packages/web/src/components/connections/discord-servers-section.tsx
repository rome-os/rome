import { type ReactNode, useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Ellipsis, Plus, Trash2, Unlink } from "lucide-react";
import {
  Section,
  SectionActions,
  SectionDescription,
  SectionHeader,
  SectionHeading,
  SectionTitle,
} from "@rome-os/ui/page";
import { CommunityTrustSwitch } from "@/components/connections/community-trust";
import { DetailPaneActions } from "@/components/connections/detail-pane";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { IconButton } from "@/components/ui/icon-button";
import { useConfirm } from "@/components/rome-confirm-dialog";
import { openReservedPage, reservePageTab } from "@/lib/external-page";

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

/** Opens Discord's page in `tab`, from `reservePageTab`, and notes when, so
 *  coming back reads the server list again. */
export async function openDiscordPage(
  tab: Window | null,
  link: () => Promise<string> = discordInstallLink,
): Promise<void> {
  await openReservedPage(tab, async () => {
    const url = await link();
    sentToDiscordAt = Date.now();
    return url;
  });
}

/** The first letters of a name's first two words, as Discord marks a server
 *  that has no icon. */
function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  return words
    .slice(0, 2)
    .map((word) => Array.from(word)[0] ?? "")
    .join("")
    .toUpperCase();
}

/** A server's mark: its icon, or its initials until one loads. */
function Mark({ name, icon }: { name: string; icon: string | null }) {
  return (
    <Avatar className="rounded-8 after:rounded-8">
      {icon && <AvatarImage src={icon} alt="" className="rounded-8" />}
      <AvatarFallback className="rounded-8 text-aux">{initials(name)}</AvatarFallback>
    </Avatar>
  );
}

/** A "…" menu holding one destructive item. */
function RowMenu({
  label,
  item,
  icon,
  disabled,
  onSelect,
}: {
  label: string;
  item: string;
  icon: ReactNode;
  disabled?: boolean;
  onSelect: () => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton label={label} icon={<Ellipsis />} size="sm" disabled={disabled} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem variant="destructive" onSelect={onSelect}>
          {icon}
          {item}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The servers Rome's Discord bot was added to, one tile each with Remove in
 * its menu, and Disconnect in the menu at the end of the pane's header.
 * Adding happens on Discord's own page, in a new tab; the list reads again
 * when the guardian comes back to this one.
 */
export function DiscordServersSection({
  onDisconnect,
  disconnecting,
}: {
  onDisconnect: () => void;
  disconnecting: boolean;
}) {
  const { t } = useTranslation("settings");
  const [servers, setServers] = useState<DiscordServer[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const [reads, setReads] = useState(0);
  const { confirm, dialog } = useConfirm();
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
    const tab = reservePageTab();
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

  const addButton = (
    <Button size="sm" onClick={() => void addToServer()} disabled={adding}>
      <Plus data-icon="inline-start" aria-hidden />
      {t("channels.discordApp.add")}
    </Button>
  );
  const serverMenu = (server: DiscordServer) => (
    <RowMenu
      label={t("channels.discordApp.manage")}
      item={t("channels.discordApp.remove")}
      icon={<Trash2 className="size-4" aria-hidden />}
      disabled={removing !== null}
      onSelect={() => {
        const name = server.serverName || server.serverId;
        confirm(
          {
            title: t("channels.discordApp.removeTitle", { name }),
            description: t("channels.discordApp.removeBody"),
            confirmLabel: t("channels.discordApp.remove"),
          },
          () => void remove(server),
        );
      }}
    />
  );
  const loadFailed = loadError && (
    <div className="flex items-center gap-2">
      <p className="text-aux text-destructive-fg">{t("channels.discordApp.loadFailed")}</p>
      <Button variant="outline" size="sm" onClick={() => void load()}>
        {t("channels.discordApp.retry")}
      </Button>
    </div>
  );
  const errorLine = actionError && <p className="text-aux text-destructive-fg">{actionError}</p>;

  return (
    <Section className="gap-3">
      <SectionHeader className="items-center">
        <SectionHeading>
          <SectionTitle className="text-ui font-medium">
            {t("channels.discordApp.servers")}
          </SectionTitle>
          {servers !== null && servers.length > 0 && (
            <SectionDescription>{t("channels.discordApp.howTo")}</SectionDescription>
          )}
        </SectionHeading>
        <SectionActions>{addButton}</SectionActions>
      </SectionHeader>
      {servers !== null && servers.length === 0 && !loadError ? (
        <div className="rounded-12 border border-dashed border-border-strong px-4 py-8 text-center text-ui text-muted-foreground">
          {t("channels.discordApp.empty")}
        </div>
      ) : (
        <ul className="grid gap-2">
          {servers?.map((server) => (
            <li key={server.serverId} className="grid">
              <Card className="gap-3 p-3">
                <div className="flex items-center gap-3">
                  <Mark name={server.serverName || "?"} icon={server.serverIcon} />
                  <span className="min-w-0 flex-1 truncate text-ui font-medium text-foreground">
                    {server.serverName || server.serverId}
                  </span>
                  {removing === server.serverId ? (
                    <span className="text-aux text-muted-foreground">
                      {t("channels.discordApp.removing")}
                    </span>
                  ) : (
                    serverMenu(server)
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
              </Card>
            </li>
          ))}
        </ul>
      )}
      {loadFailed}
      {errorLine}
      <DetailPaneActions>
        <RowMenu
          label={t("channels.discordApp.manage")}
          item={t("channels.discordApp.disconnect")}
          icon={<Unlink className="size-4" aria-hidden />}
          disabled={disconnecting}
          onSelect={onDisconnect}
        />
      </DetailPaneActions>
      {dialog}
    </Section>
  );
}

import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { CommunityTrustSwitch } from "@/components/connections/community-trust";
import { RomeConfirmDialog } from "@/components/rome-confirm-dialog";
import { Button } from "@/components/ui/button";
import { ListRow, ListRowContent } from "@/components/ui/list-row";
import { useMounted } from "@/hooks/use-mounted";
import { openReservedPage, reservePlatformPage, type PlatformPage } from "@/lib/external-page";
import { fetchJson } from "@/lib/fetch-json";
import { useRereadSpaces } from "@/lib/spaces";

/** A server bound to this Rome, as the Discord bot's Worker lists it. */
interface DiscordServer {
  serverId: string;
  serverName: string;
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

const SERVERS_KEY = ["discord-servers"] as const;

function useDiscordServers() {
  return useQuery({
    queryKey: SERVERS_KEY,
    queryFn: async () => {
      const { servers } = await fetchJson<{ servers: DiscordServer[] }>(`${BASE}/servers`, {
        fallback: "",
      });
      return servers;
    },
  });
}

/** Reads again which servers Rome is in, and so the places it can listen in. */
function useRereadServers() {
  const client = useQueryClient();
  const rereadSpaces = useRereadSpaces();
  return () => Promise.all([client.invalidateQueries({ queryKey: SERVERS_KEY }), rereadSpaces()]);
}

/** Adds Rome's bot to a server on Discord's own page, in a new tab. Coming back
 *  to this one reads the servers again. */
export function AddToServer({ prominent }: { prominent: boolean }) {
  const { t } = useTranslation("settings");
  const [adding, setAdding] = useState(false);
  const reread = useRereadServers();
  const latest = useRef(reread);
  latest.current = reread;
  useEffect(() => {
    const again = () => {
      if (
        document.visibilityState === "visible" &&
        Date.now() - sentToDiscordAt < BACK_FROM_DISCORD_MS
      ) {
        void latest.current();
      }
    };
    window.addEventListener("focus", again);
    document.addEventListener("visibilitychange", again);
    return () => {
      window.removeEventListener("focus", again);
      document.removeEventListener("visibilitychange", again);
    };
  }, []);

  async function add() {
    const tab = reservePlatformPage();
    setAdding(true);
    try {
      await openDiscordPage(tab);
    } catch (error) {
      toast.error((error instanceof Error && error.message) || t("channels.discordApp.addFailed"));
    } finally {
      setAdding(false);
    }
  }

  return (
    <Button
      variant={prominent ? "default" : "outline"}
      size="sm"
      onClick={() => void add()}
      disabled={adding}
    >
      {t("channels.discordApp.add")}
    </Button>
  );
}

/** Whether everyone in the server can use Rome, once Rome Cloud names the
 *  server's installation. */
export function ServerTrust({ serverId }: { serverId: string }) {
  const { t } = useTranslation("settings");
  const { data, dataUpdatedAt, isError, refetch } = useDiscordServers();
  if (!data && isError) {
    return (
      <ListRow>
        <ListRowContent className="text-aux text-destructive-fg">
          {t("channels.discordApp.loadFailed")}
        </ListRowContent>
        <Button variant="outline" size="sm" onClick={() => void refetch()}>
          {t("channels.discordApp.retry")}
        </Button>
      </ListRow>
    );
  }
  const server = data?.find((each) => each.serverId === serverId);
  if (!server?.installationId) return null;
  return (
    <ListRow>
      <ListRowContent>
        <CommunityTrustSwitch
          community="server"
          installationId={server.installationId}
          trusted={server.trusted}
          readAt={dataUpdatedAt}
          onChanged={refetch}
        />
      </ListRowContent>
    </ListRow>
  );
}

/** Takes Rome out of the server, after a confirm. Removing the last server keeps
 *  the connection, so direct messages still reach Rome. */
export function ServerLeave({
  serverId,
  name,
  onLeft,
}: {
  serverId: string;
  name: string;
  onLeft: () => void;
}) {
  const { t } = useTranslation("settings");
  const { data } = useDiscordServers();
  const reread = useRereadServers();
  const [confirming, setConfirming] = useState(false);
  const [leaving, setLeaving] = useState(false);
  // A leave can end after the guardian has gone to another page.
  const open = useMounted();
  if (!data?.some((server) => server.serverId === serverId)) return null;

  async function leave() {
    setConfirming(false);
    setLeaving(true);
    try {
      await fetchJson(`${BASE}/servers/${encodeURIComponent(serverId)}`, {
        method: "DELETE",
        fallback: "",
      });
      await reread();
      if (open.current) onLeft();
    } catch {
      toast.error(t("channels.discordApp.removeFailed", { name }));
      setLeaving(false);
    }
  }

  return (
    <div>
      <Button
        variant="ghost"
        size="sm"
        className="-ml-2"
        disabled={leaving}
        onClick={() => setConfirming(true)}
      >
        {t(leaving ? "channels.discordApp.removing" : "channels.discordApp.leave")}
      </Button>
      <RomeConfirmDialog
        open={confirming}
        destructive
        title={t("channels.discordApp.removeTitle", { name })}
        description={t("channels.discordApp.removeBody")}
        confirmLabel={t("channels.discordApp.remove")}
        onCancel={() => setConfirming(false)}
        onConfirm={() => void leave()}
      />
    </div>
  );
}

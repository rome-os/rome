import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Spinner } from "@rome-os/ui/spinner";
import type { AccountLink } from "@rome/api-types/account-agents";
import { RomeConfirmDialog } from "@/components/rome-confirm-dialog";
import { Button } from "@/components/ui/button";
import { warnIfAccessKept } from "@/components/connections/access-kept-warning";
import { disconnectAccount } from "@/lib/connections-api";

/** What a guardian loses when an account is disconnected, which the confirm
 *  states before it disconnects. */
export type DisconnectCost = "chats" | "mail" | "access" | "address" | "servers" | "workspace";

/** Kinds whose account is a mailbox. */
const MAIL_KINDS = new Set(["google", "microsoft"]);

/**
 * The cost of disconnecting an account of `kind`. Rome leaves the servers its
 * Discord bot is in, and stops answering in its Slack workspace. It stops answering in
 * the chats of an account an agent is linked to (they keep their history); a
 * mailbox keeps its mail, and Rome only stops reaching it; any other account
 * only stops working for Rome.
 */
export function disconnectCost(kind: string, link: AccountLink | null | undefined): DisconnectCost {
  if (kind === "discord_app") return "servers";
  if (kind === "slack_app") return "workspace";
  if (link) return "chats";
  if (MAIL_KINDS.has(kind)) return "mail";
  return "access";
}

const COST_KEYS: Record<DisconnectCost, string> = {
  chats: "channels.disconnectConfirmBody",
  mail: "channels.disconnectConfirmBodyMail",
  access: "channels.disconnectConfirmBodyAccess",
  address: "connections.addByUrl.disconnectBody",
  servers: "channels.discordApp.disconnectConfirmBody",
  workspace: "channels.slackApp.disconnectConfirmBody",
};

/**
 * Disconnects one account. On success it tells the guardian once, with core's
 * warning in place of the plain notice when the platform may still hold
 * Rome's access, then calls `onDisconnected`. On failure it calls `onFailed`
 * with core's message. `disconnect` is null while there is no connection id.
 */
export function useDisconnect({
  connectionId,
  name,
  onDisconnected,
  onFailed,
}: {
  connectionId: string | null;
  name: string | null;
  onDisconnected: () => void | Promise<void>;
  onFailed: (message: string) => void;
}): { disconnect: (() => Promise<void>) | null; disconnecting: boolean } {
  const { t } = useTranslation("settings");
  const [disconnecting, setDisconnecting] = useState(false);
  const run = async (id: string) => {
    setDisconnecting(true);
    const result = await disconnectAccount(id);
    if (!result.ok) {
      onFailed(result.error || t("channels.disconnectFailedFallback"));
    } else {
      if (result.warning) warnIfAccessKept(result);
      else if (name) toast(t("connections.accounts.disconnected", { name }));
      else toast(t("connections.accounts.disconnectedUnnamed"));
      await onDisconnected();
    }
    setDisconnecting(false);
  };
  return { disconnect: connectionId ? () => run(connectionId) : null, disconnecting };
}

/**
 * An account's Reconnect, where the caller offers one, and its Disconnect,
 * which asks first and states what disconnecting costs. Every place that
 * shows one account (a row in a kind's list, an account's page) uses it, so
 * the same account disconnects the same way wherever the guardian is. The
 * caller owns the disconnect (`useDisconnect`), so a view that also
 * disconnects elsewhere shares one in-flight state with it. The open
 * confirm keeps the account it was opened for (its `disconnect`, name and
 * cost), so a refresh that swaps the account underneath does not retarget it.
 */
export function AccountActions({
  name,
  cost,
  reconnect,
  disconnect,
  disconnecting,
}: {
  /** The account as the guardian knows it, such as "@rome_bot"; null when
   *  Rome has no name for it. */
  name: string | null;
  cost: DisconnectCost;
  /** The caller's Reconnect button, drawn before Disconnect. */
  reconnect?: ReactNode;
  /** Null draws Disconnect disabled, for an account with no connection id. */
  disconnect: (() => Promise<void>) | null;
  disconnecting: boolean;
}) {
  const { t } = useTranslation("settings");
  // The account the open confirm is for; null while it is closed.
  const [confirming, setConfirming] = useState<{
    run: () => Promise<void>;
    name: string | null;
    cost: DisconnectCost;
  } | null>(null);
  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {reconnect}
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="-mr-2"
        aria-label={
          name && !disconnecting ? t("connections.accounts.disconnectConfirm", { name }) : undefined
        }
        disabled={!disconnect || disconnecting}
        onClick={() => disconnect && setConfirming({ run: disconnect, name, cost })}
      >
        {disconnecting && (
          <Spinner data-icon="inline-start" size="sm" label={t("common.disconnecting")} />
        )}
        {t("common.disconnect")}
      </Button>
      <RomeConfirmDialog
        open={confirming !== null}
        destructive
        title={
          confirming?.name
            ? t("channels.disconnectConfirmTitle", { name: confirming.name })
            : t("channels.disconnectConfirmTitleUnnamed")
        }
        description={confirming ? t(COST_KEYS[confirming.cost]) : undefined}
        confirmLabel={t("common.disconnect")}
        confirmDisabled={disconnecting}
        onCancel={() => setConfirming(null)}
        onConfirm={() => {
          const run = confirming?.run;
          setConfirming(null);
          void run?.();
        }}
      />
    </div>
  );
}

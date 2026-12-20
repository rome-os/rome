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
export type DisconnectCost = "chats" | "mail" | "access";

/** Kinds whose disconnect deletes the mail Rome collected from the mailbox. */
const MAIL_KINDS = new Set(["google", "microsoft"]);

/**
 * The cost of disconnecting an account of `kind`. An account an agent is
 * linked to loses its chats; a mailbox loses the mail Rome collected; any
 * other account only stops working for Rome.
 */
export function disconnectCost(kind: string, link: AccountLink | null | undefined): DisconnectCost {
  if (link) return "chats";
  if (MAIL_KINDS.has(kind)) return "mail";
  return "access";
}

const COST_KEYS: Record<DisconnectCost, string> = {
  chats: "channels.disconnectConfirmBody",
  mail: "channels.disconnectConfirmBodyMail",
  access: "channels.disconnectConfirmBodyAccess",
};

/**
 * Disconnects one account. On success it tells the guardian once, with core's
 * warning in place of the plain notice when the platform may still hold
 * Rome's access, then calls `onDisconnected`. On failure it calls `onFailed`
 * with core's message.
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
}): { disconnect: () => Promise<void>; disconnecting: boolean } {
  const { t } = useTranslation("settings");
  const [disconnecting, setDisconnecting] = useState(false);
  const disconnect = async () => {
    if (!connectionId) return;
    setDisconnecting(true);
    const result = await disconnectAccount(connectionId);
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
  return { disconnect, disconnecting };
}

/**
 * An account's Reconnect, where the caller offers one, and its Disconnect,
 * which asks first and states what disconnecting costs. Every place that
 * shows one account (a row in a kind's list, an account's page) uses it, so
 * the same account disconnects the same way wherever the guardian is.
 */
export function AccountActions({
  connectionId,
  name,
  cost,
  reconnect,
  onDisconnected,
  onFailed,
}: {
  /** The account's connection id; null draws Disconnect disabled. */
  connectionId: string | null;
  /** The account as the guardian knows it, such as "@rome_bot"; null when
   *  Rome has no name for it. */
  name: string | null;
  cost: DisconnectCost;
  /** The caller's Reconnect button, drawn before Disconnect. */
  reconnect?: ReactNode;
  onDisconnected: () => void | Promise<void>;
  onFailed: (message: string) => void;
}) {
  const { t } = useTranslation("settings");
  const [confirming, setConfirming] = useState(false);
  const { disconnect, disconnecting } = useDisconnect({
    connectionId,
    name,
    onDisconnected,
    onFailed,
  });
  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {reconnect}
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={!connectionId || disconnecting}
        onClick={() => setConfirming(true)}
      >
        {disconnecting && (
          <Spinner data-icon="inline-start" size="sm" label={t("common.disconnecting")} />
        )}
        {t("common.disconnect")}
      </Button>
      <RomeConfirmDialog
        open={confirming}
        destructive
        title={
          name
            ? t("channels.disconnectConfirmTitle", { name })
            : t("channels.disconnectConfirmTitleUnnamed")
        }
        description={t(COST_KEYS[cost])}
        confirmLabel={t("common.disconnect")}
        confirmDisabled={disconnecting}
        onCancel={() => setConfirming(false)}
        onConfirm={() => {
          setConfirming(false);
          void disconnect();
        }}
      />
    </div>
  );
}

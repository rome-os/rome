import { toast } from "sonner";
import i18n from "@/i18n";
import { accountTitle } from "@/lib/connection-status";
import { fetchConnectionsView } from "@/lib/connections-api";

const noticeOf = (asked: string) => `other-account:${asked}`;

/** Takes the notice of `connectionId` away, once it is connected after all. */
export function dropOtherAccountNotice(connectionId: string): void {
  toast.dismiss(noticeOf(connectionId));
}

/** Tells the guardian that a reconnect reached `connected`, another account, and
 *  left `asked` as it was. It reads the list for their names, since the first may
 *  be new. The notice stays until dismissed: the account asked for still needs them. */
export async function warnOtherAccount(asked: string, connected: string): Promise<void> {
  const kinds = await fetchConnectionsView().then(
    (view) => view.kinds,
    () => [],
  );
  const titleOf = (id: string) => {
    const kind = kinds.find(({ accounts }) => accounts.some((account) => account.id === id));
    const account = kind?.accounts.find((each) => each.id === id);
    return kind && account && accountTitle(kind, account);
  };
  const [account, other] = [titleOf(asked), titleOf(connected)];
  const t = i18n.getFixedT(null, "settings");
  toast.warning(
    account && other
      ? t("connections.connectedOther", { account, other })
      : t("connections.connectedOtherUnnamed"),
    // One notice per account, though a tile and its follower both hear the end.
    { id: noticeOf(asked), duration: Number.POSITIVE_INFINITY, closeButton: true },
  );
}

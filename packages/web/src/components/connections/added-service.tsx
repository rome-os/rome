import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { LinkMark } from "@/components/brand-icons/connector-icon";
import { AccountActions, useDisconnect } from "@/components/connections/account-actions";
import { DetailPane } from "@/components/connections/detail-pane";
import { TileConnect } from "@/components/connections/tile-connect";
import { Button } from "@/components/ui/button";
import { accountTitle, AttentionStatus, StatusIndicator } from "@/lib/connection-status";
import type { Account, Kind } from "@/lib/connections-api";

/** How many of the things a service does its page lists before Show all. */
const LISTED = 10;

/** What connects an account of a service added by its address: the dialog names its
 *  host, and stays open while the service answers. */
export const byAddress = (kind: Kind, account?: Account) =>
  kind.host === undefined
    ? null
    : {
        host: account?.host ?? kind.host,
        mark: <LinkMark />,
        inDialog: true as const,
        cancelOnLeave: true,
        // The service cannot say who signs in, so the guardian has to know which
        // of several accounts the sign-in is for.
        ...(account && kind.accounts.length > 1 ? { name: accountTitle(kind, account) } : {}),
      };

/** The page of a service the guardian added by its address: what it lets the
 *  agent do, as the service says it, and its accounts. The one account of a service
 *  that takes no other is the service, so its actions stand on the page itself. */
export function AddedService({
  kind,
  account,
  mark,
  accounts,
  onClose,
  onRefresh,
  onFlash,
}: {
  kind: Kind;
  /** The service's first account. */
  account: Account;
  mark: ReactNode;
  /** The list of accounts; null for a service that has one and takes no other. */
  accounts: ReactNode;
  onClose: () => void;
  onRefresh: () => void;
  onFlash: (message: string) => void;
}) {
  const { t } = useTranslation("settings");
  const [all, setAll] = useState(false);
  const { disconnect, disconnecting } = useDisconnect({
    connectionId: account.id,
    name: kind.name,
    onDisconnected: onRefresh,
    onFailed: onFlash,
  });
  const lines = kind.about?.lines ?? [];
  const broken = kind.accounts.every(({ status }) => status.state === "broken");
  // A broken account takes a new address where it takes its access again.
  const start = account.reconnect ?? account.changeAddress;
  const again = start &&
    "start" in start && {
      service: kind.kind,
      name: kind.name,
      start: start.start,
      again: true,
      ...byAddress(kind),
      onRefresh,
      onFlash,
    };
  return (
    <DetailPane
      label={kind.name}
      onClose={onClose}
      mark={mark}
      detail={
        <div className="flex flex-wrap items-center gap-x-3">
          <p className="text-ui text-muted-foreground wrap-anywhere">{kind.host}</p>
          {accounts ? null : account.status.state === "working" ? (
            <StatusIndicator
              status={{ label: t("connections.tile.connected"), tone: "success" }}
              className="gap-1 text-aux"
            />
          ) : (
            <AttentionStatus account={account} />
          )}
        </div>
      }
      action={broken && again && !accounts ? <TileConnect {...again} prominent /> : null}
    >
      {accounts}
      {lines.length > 0 ? (
        <section className="space-y-2 text-ui text-foreground">
          <h3 className="font-medium">{t("connections.addByUrl.can")}</h3>
          <ul className="list-disc space-y-2 pl-5">
            {(all ? lines : lines.slice(0, LISTED)).map((line, index) => (
              <li key={index} className="wrap-anywhere">
                {line}
              </li>
            ))}
          </ul>
          {lines.length > LISTED && !all ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="-ml-2 text-muted-foreground"
              onClick={() => setAll(true)}
            >
              {t("connections.addByUrl.showAll", { count: lines.length })}
            </Button>
          ) : null}
          {broken ? null : (
            <p className="text-muted-foreground">{t("connections.addByUrl.askInChat")}</p>
          )}
        </section>
      ) : (
        <p className="text-ui text-muted-foreground">{t("connections.addByUrl.nothing")}</p>
      )}
      {accounts ? null : (
        <div className="flex">
          <AccountActions
            name={kind.name}
            disconnect={disconnect}
            disconnecting={disconnecting}
            cost="address"
            reconnect={again ? <TileConnect {...again} moves /> : null}
          />
        </div>
      )}
    </DetailPane>
  );
}

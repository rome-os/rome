import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { LinkMark } from "@/components/brand-icons/connector-icon";
import { AccountActions, useDisconnect } from "@/components/connections/account-actions";
import { DetailPane } from "@/components/connections/detail-pane";
import { TileConnect } from "@/components/connections/tile-connect";
import { Button } from "@/components/ui/button";
import { AttentionStatus, StatusIndicator } from "@/lib/connection-status";
import type { Account, Kind } from "@/lib/connections-api";

/** How many of the things a service does its page lists before Show all. */
const LISTED = 10;

/** The page of a service the guardian added by its address: what it lets the
 *  agent do, as the service says it, and its one account's actions. */
export function AddedService({
  kind,
  account,
  mark,
  onClose,
  onRefresh,
  onFlash,
}: {
  kind: Kind;
  account: Account;
  mark: ReactNode;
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
  const broken = account.status.state === "broken";
  // A broken account takes a new address where it takes its access again.
  const start = account.reconnect ?? account.changeAddress;
  const again = start &&
    "start" in start && {
      service: kind.kind,
      name: kind.name,
      start: start.start,
      again: true,
      cancelOnLeave: true,
      host: kind.host,
      mark: <LinkMark />,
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
          {account.status.state === "working" ? (
            <StatusIndicator
              status={{ label: t("connections.tile.connected"), tone: "success" }}
              className="gap-1 text-aux"
            />
          ) : (
            <AttentionStatus account={account} />
          )}
        </div>
      }
      action={broken && again ? <TileConnect {...again} inDialog prominent /> : null}
    >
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
      <div className="flex">
        <AccountActions
          name={kind.name}
          disconnect={disconnect}
          disconnecting={disconnecting}
          cost="address"
          reconnect={again ? <TileConnect {...again} moves /> : null}
        />
      </div>
    </DetailPane>
  );
}

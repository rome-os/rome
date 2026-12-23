import { useState } from "react";
import { useTranslation } from "react-i18next";
import { LinkMark } from "@/components/brand-icons/connector-icon";
import { AccountActions, useDisconnect } from "@/components/connections/account-actions";
import { TileConnect } from "@/components/connections/tile-connect";
import { Button } from "@/components/ui/button";
import type { Account, Kind } from "@/lib/connections-api";

/** How many of the things a service does its page lists before Show all. */
const LISTED = 10;

/** The page of a service the guardian added by its address, below its name and
 *  status: how to fix it when it is broken, what it lets the agent do, and its
 *  one account's actions. */
export function AddedService({
  kind,
  account,
  onRefresh,
  onFlash,
}: {
  kind: Kind;
  account: Account;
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
  const signedInAs = accountOf(kind, account);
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
    <div className="space-y-5 text-ui text-foreground">
      {broken ? (
        <div className="space-y-3 rounded-12 border border-border-subtle p-4">
          <p>{t("connections.addByUrl.broken", { name: kind.name })}</p>
          {signedInAs ? (
            <p className="text-muted-foreground wrap-anywhere">
              {t("connections.addByUrl.signInAs", { account: signedInAs })}
            </p>
          ) : null}
          {again ? (
            <div>
              <TileConnect {...again} inDialog prominent />
            </div>
          ) : null}
          {start && "unavailable" in start ? (
            <p className="text-muted-foreground">{start.unavailable}</p>
          ) : null}
        </div>
      ) : null}
      {lines.length > 0 ? (
        <div className="space-y-2">
          <p>{t("connections.headings.connected")}</p>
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
        </div>
      ) : (
        <p className="text-muted-foreground">{t("connections.addByUrl.nothing")}</p>
      )}
      <div className="flex">
        <AccountActions
          name={kind.name}
          disconnect={disconnect}
          disconnecting={disconnecting}
          cost="address"
          reconnect={again ? <TileConnect {...again} byAddress /> : null}
        />
      </div>
    </div>
  );
}

/** The account the guardian said they signed in with. Rome keeps the service's
 *  name as the account where they said none. */
export function accountOf(kind: Kind, account: Account | undefined): string | null {
  return account && account.name !== kind.name ? account.name : null;
}

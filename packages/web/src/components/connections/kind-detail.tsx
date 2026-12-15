import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { ConnectionBrandBadge } from "@/components/brand-icons/connection-badges";
import { ServiceMark } from "@/components/brand-icons/connector-icon";
import { ConnectionDetailBody } from "@/components/ConnectionDetail";
import { AddAccount } from "@/components/connections/account-controls";
import { AccountGuide } from "@/components/connections/account-guide";
import {
  ConnectionHeaderStatus,
  SettingsList,
} from "@/components/connections/connection-header-status";
import { DetailPane } from "@/components/connections/detail-pane";
import { TileConnect } from "@/components/connections/tile-connect";
import { Button } from "@/components/ui/button";
import {
  List,
  ListRow,
  ListRowContent,
  ListRowDescription,
  ListRowTitle,
} from "@/components/ui/list-row";
import {
  kindCard,
  listedAccountCard,
  listsAccounts,
  type ConnectionView,
  composioCard,
} from "@/lib/connection-cards";
import { connectionStatus, StatusIndicator } from "@/lib/connection-status";
import {
  disconnectAccount,
  type Account,
  type ApiConnection,
  type Kind,
} from "@/lib/connections-api";
import type { ComposioCliStatus } from "@/lib/provider-types";

/** A kind's mark, as core names its icon. */
export function KindBadge({ kind, className }: { kind: Kind; className?: string }) {
  return (
    <ServiceMark
      iconUrl={kind.icon.url}
      iconDarkUrl={kind.icon.darkUrl}
      label={kind.name}
      className={className}
    />
  );
}

/**
 * What the guardian does to fix an account, as core says it: Reconnect for a
 * broken one. For one that needs setting up, a button into the page that lists
 * the settings, or the settings themselves on that page. Nothing for a working
 * one.
 */
export function AccountFix({
  kind,
  account,
  onSetUp,
  onRefresh,
  onFlash,
}: {
  kind: Kind;
  account: Account;
  /** Opens the page that lists what the account needs set up. */
  onSetUp?: () => void;
  onRefresh: () => void;
  onFlash: (message: string) => void;
}) {
  const { t } = useTranslation("settings");
  if (account.status.state === "needs-setup") {
    if (onSetUp) {
      const title = account.name ?? account.handle ?? kind.name;
      return (
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={onSetUp}
          aria-label={t("connections.accounts.finishSetupOf", { name: title })}
        >
          {t("connections.accounts.finishSetup")}
        </Button>
      );
    }
    return (
      <SettingsList
        settings={account.status.settings}
        className="flex flex-col gap-1 text-aux text-muted-foreground"
      />
    );
  }
  if (account.status.state !== "broken" || !account.reconnect) return null;
  if ("unavailable" in account.reconnect) {
    return <span className="text-aux text-muted-foreground">{account.reconnect.unavailable}</span>;
  }
  return (
    <TileConnect
      service={kind.kind}
      name={kind.name}
      start={account.reconnect.start}
      again
      onRefresh={onRefresh}
      onFlash={onFlash}
    />
  );
}

/**
 * A kind's accounts, each with its status, its fix and Disconnect, then "Add
 * another account" where core says one can be added. Rome's own accounts open
 * their own detail (agent, chat rules) from their row.
 */
function KindAccounts({
  kind,
  onOpen,
  onRefresh,
  onFlash,
  onOpenAccount,
}: {
  kind: Kind;
  onOpen: (accountId: string) => void;
  onRefresh: () => void;
  onFlash: (message: string) => void;
  onOpenAccount?: (connectionId: string) => void | Promise<void>;
}) {
  return (
    <div className="space-y-4">
      {kind.accounts.length > 0 && (
        <List className="overflow-hidden rounded-12 border border-border-subtle">
          {kind.accounts.map((account) => (
            <AccountRow
              key={account.id}
              kind={kind}
              account={account}
              onOpen={kind.origin === "rome" ? () => onOpen(account.id) : undefined}
              onRefresh={onRefresh}
              onFlash={onFlash}
            />
          ))}
        </List>
      )}
      {kind.connect && "start" in kind.connect ? (
        <AddAccount
          card={{ service: kind.kind, kindLabel: kind.name }}
          start={kind.connect.start}
          first={kind.accounts.length === 0}
          onRefresh={onRefresh}
          onFlash={onFlash}
          onOpenAccount={onOpenAccount ?? (() => onRefresh())}
        />
      ) : kind.connect ? (
        <p className="text-ui text-muted-foreground">{kind.connect.unavailable}</p>
      ) : null}
    </div>
  );
}

function AccountRow({
  kind,
  account,
  onOpen,
  onRefresh,
  onFlash,
}: {
  kind: Kind;
  account: Account;
  onOpen?: () => void;
  onRefresh: () => void;
  onFlash: (message: string) => void;
}) {
  const { t } = useTranslation("settings");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const title = account.name ?? account.handle ?? kind.name;
  const disconnect = async () => {
    setBusy(true);
    const result = await disconnectAccount(account.id);
    setBusy(false);
    setConfirming(false);
    if (!result.ok) {
      onFlash(result.error);
      return;
    }
    toast(result.warning ?? t("connections.accounts.disconnected", { name: title }));
    onRefresh();
  };
  return (
    <ListRow className="flex-wrap">
      <ListRowContent>
        <ListRowTitle className="truncate">{title}</ListRowTitle>
        {account.name && account.handle ? (
          <ListRowDescription className="truncate">{account.handle}</ListRowDescription>
        ) : null}
        <StatusIndicator status={connectionStatus(account.status)} className="text-aux" />
      </ListRowContent>
      <div className="flex flex-wrap items-center gap-2">
        <AccountFix
          kind={kind}
          account={account}
          onSetUp={onOpen}
          onRefresh={onRefresh}
          onFlash={onFlash}
        />
        {onOpen ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={onOpen}
            aria-label={t("connections.accounts.open", { name: title })}
          >
            {t("connections.accounts.openShort")}
          </Button>
        ) : null}
        {confirming ? (
          <>
            <Button type="button" size="sm" variant="outline" onClick={() => setConfirming(false)}>
              {t("common.cancel")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              disabled={busy}
              onClick={() => void disconnect()}
              aria-label={t("connections.accounts.disconnectConfirm", { name: title })}
            >
              {t("common.disconnect")}
            </Button>
          </>
        ) : (
          <Button type="button" size="sm" variant="outline" onClick={() => setConfirming(true)}>
            {t("common.disconnect")}
          </Button>
        )}
      </div>
    </ListRow>
  );
}

/**
 * A kind's detail, or one account's, as a pane in place of the Connections
 * grids or on its own page. A kind of at most one Rome account shows that
 * account's own detail, its other ways under Advanced. A kind of several
 * accounts, or a Composio one, lists them (`KindAccounts`); each Rome account
 * there opens its own detail.
 */
export function KindDetailPane({
  view,
  connections,
  composio,
  backLabel,
  notice,
  onClose,
  onOpen,
  onRefresh,
  onFlash,
  onOpenAccount,
}: {
  view: ConnectionView;
  connections: readonly ApiConnection[];
  composio: ComposioCliStatus | null;
  backLabel: string;
  /** Shown above the detail, such as the Shopify store to finish connecting. */
  notice?: ReactNode;
  onClose: () => void;
  /** Open one account of a kind that lists several, by its id. */
  onOpen: (accountId: string) => void;
  onRefresh: () => void;
  onFlash: (message: string) => void;
  onOpenAccount?: (connectionId: string) => void | Promise<void>;
}) {
  const { kind, account } = view;
  const card = account
    ? listedAccountCard({ kind, account }, connections)
    : listsAccounts(kind)
      ? null
      : kindCard(kind, connections);
  const addStart = kind.connect && "start" in kind.connect ? kind.connect.start : null;
  const shown = account ?? (card && kind.accounts.length === 1 ? kind.accounts[0] : null);
  return (
    <DetailPane
      label={card?.label ?? kind.name}
      backLabel={backLabel}
      onClose={onClose}
      mark={<KindBadge kind={kind} />}
      status={
        <ConnectionHeaderStatus
          status={account ? account.status : kind.status}
          connect={kind.connect}
          install={card?.install}
        />
      }
    >
      {notice}
      {shown && <AccountGuide account={shown} kindName={kind.name} />}
      {card ? (
        <ConnectionDetailBody
          key={card.route}
          card={card}
          addStart={account ? null : addStart}
          composio={composio}
          onRefresh={onRefresh}
          onFlash={onFlash}
          onOpenAccount={onOpenAccount}
        />
      ) : (
        <KindAccounts
          kind={account ? { ...kind, accounts: [account], connect: null } : kind}
          onOpen={onOpen}
          onRefresh={onRefresh}
          onFlash={onFlash}
          onOpenAccount={onOpenAccount}
        />
      )}
    </DetailPane>
  );
}

/** Composio's own detail: its sign-in, which every Composio service rides on. */
export function ComposioDetailPane({
  composio,
  backLabel,
  onClose,
  onRefresh,
  onFlash,
}: {
  composio: ComposioCliStatus | null;
  backLabel: string;
  onClose: () => void;
  onRefresh: () => void;
  onFlash: (message: string) => void;
}) {
  return (
    <DetailPane
      label="Composio"
      backLabel={backLabel}
      onClose={onClose}
      mark={<ConnectionBrandBadge connection="composio" />}
      status={
        <StatusIndicator
          status={connectionStatus(composio?.loggedIn ? { state: "working" } : null)}
        />
      }
    >
      <ConnectionDetailBody
        card={composioCard(composio)}
        composio={composio}
        onRefresh={onRefresh}
        onFlash={onFlash}
      />
    </DetailPane>
  );
}

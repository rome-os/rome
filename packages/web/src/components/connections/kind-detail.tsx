import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { AccountLink } from "@rome/api-types/account-agents";
import { LinkMark, ServiceMark } from "@/components/brand-icons/connector-icon";
import { ConnectionDetailBody } from "@/components/ConnectionDetail";
import {
  AccountActions,
  disconnectCost,
  useDisconnect,
} from "@/components/connections/account-actions";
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
  accountsHavePages,
  kindCard,
  listedAccountCard,
  listsAccounts,
  type ConnectionView,
} from "@/lib/connection-cards";
import { connectionStatus, StatusIndicator } from "@/lib/connection-status";
import { type Account, type ApiConnection, type Kind } from "@/lib/connections-api";

/** A kind's mark, as core names its icon. */
export function KindBadge({ kind, className }: { kind: Kind; className?: string }) {
  return (
    <ServiceMark
      iconUrl={kind.icon.url}
      iconDarkUrl={kind.icon.darkUrl}
      label={kind.name}
      fallback={kind.host ? <LinkMark className={className} /> : undefined}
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
    return <SettingsList settings={account.status.settings} />;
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
      byAddress={kind.host !== undefined}
      cancelOnLeave={kind.host !== undefined}
      host={kind.host}
      mark={<KindBadge kind={kind} />}
      onRefresh={onRefresh}
      onFlash={onFlash}
    />
  );
}

/**
 * A kind's accounts, each with its status, its fix and Disconnect, then "Add
 * another account" where core says one can be added. An account with a detail
 * of its own (agent, chat rules) opens it from its row.
 */
function KindAccounts({
  kind,
  connections,
  onOpen,
  onRefresh,
  onFlash,
  onOpenAccount,
}: {
  kind: Kind;
  /** Where each account's agent link is read from. */
  connections: readonly ApiConnection[];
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
              link={connections.find((c) => c.id === account.id)?.link ?? null}
              onOpen={accountsHavePages(kind) ? () => onOpen(account.id) : undefined}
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
  link,
  onOpen,
  onRefresh,
  onFlash,
}: {
  kind: Kind;
  account: Account;
  link: AccountLink | null;
  onOpen?: () => void;
  onRefresh: () => void;
  onFlash: (message: string) => void;
}) {
  const { t } = useTranslation("settings");
  const title = account.name ?? account.handle ?? kind.name;
  // Two accounts can share a name, so the confirm names the handle too.
  const name = account.name && account.handle ? `${title} (${account.handle})` : title;
  // A service added by its address has its own name as its account, unless the
  // guardian gave another after signing in.
  const namedAsKind = kind.host !== undefined && account.name === kind.name;
  // Rome cannot tell who signed in to such a service, so the guardian has to
  // pick the same account again.
  const signInAs =
    kind.host && account.status.state === "broken" && !namedAsKind ? account.name : null;
  const { disconnect, disconnecting } = useDisconnect({
    connectionId: account.id,
    name,
    onDisconnected: onRefresh,
    onFailed: onFlash,
  });
  return (
    <ListRow className="flex-wrap">
      {/* Narrow, the buttons go below the name rather than cutting it off. */}
      <ListRowContent className="min-w-32">
        {namedAsKind ? null : <ListRowTitle className="truncate">{title}</ListRowTitle>}
        {account.name && account.handle ? (
          <ListRowDescription className="truncate">{account.handle}</ListRowDescription>
        ) : null}
        <StatusIndicator status={connectionStatus(account.status)} className="text-aux" />
        {signInAs ? (
          <ListRowDescription>
            {t("connections.addByUrl.signInAs", { account: signInAs })}
          </ListRowDescription>
        ) : null}
      </ListRowContent>
      <AccountActions
        name={name}
        disconnect={disconnect}
        disconnecting={disconnecting}
        cost={disconnectCost(kind.kind, link)}
        reconnect={
          <>
            <AccountFix
              kind={kind}
              account={account}
              onSetUp={onOpen}
              onRefresh={onRefresh}
              onFlash={onFlash}
            />
            {account.changeAddress && "start" in account.changeAddress ? (
              <TileConnect
                service={kind.kind}
                name={kind.name}
                start={account.changeAddress.start}
                again
                byAddress
                cancelOnLeave
                host={kind.host}
                change
                mark={<KindBadge kind={kind} />}
                onRefresh={onRefresh}
                onFlash={onFlash}
              />
            ) : null}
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
          </>
        }
      />
    </ListRow>
  );
}

/**
 * A kind's detail, or one account's, as a pane in place of the Connections
 * grids or on its own page. A kind of at most one Rome account shows that
 * account's own detail, its other ways under Advanced. A kind of several
 * accounts, a Composio one, or a service added by its address lists them
 * (`KindAccounts`).
 */
export function KindDetailPane({
  view,
  connections,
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
        <>
          {kind.host ? (
            <p className="mb-1 text-aux text-muted-foreground wrap-anywhere">{kind.host}</p>
          ) : null}
          <ConnectionHeaderStatus
            status={account ? account.status : kind.status}
            connect={kind.connect}
            install={card?.install}
            notionPages={card?.notionPages}
          />
        </>
      }
    >
      {notice}
      {shown && <AccountGuide account={shown} kindName={kind.name} />}
      {card ? (
        <ConnectionDetailBody
          key={card.route}
          card={card}
          addStart={account ? null : addStart}
          onRefresh={onRefresh}
          onFlash={onFlash}
          onOpenAccount={onOpenAccount}
        />
      ) : (
        <KindAccounts
          kind={account ? { ...kind, accounts: [account], connect: null } : kind}
          connections={connections}
          onOpen={onOpen}
          onRefresh={onRefresh}
          onFlash={onFlash}
          onOpenAccount={onOpenAccount}
        />
      )}
    </DetailPane>
  );
}

import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronRight } from "lucide-react";
import { toast } from "sonner";
import { LinkMark, ServiceMark } from "@/components/brand-icons/connector-icon";
import {
  AccountActions,
  disconnectCost,
  useDisconnect,
} from "@/components/connections/account-actions";
import { AccountBlocks, AccountChatRules } from "@/components/connections/account-blocks";
import { AddedService } from "@/components/connections/added-service";
import { DetailPane } from "@/components/connections/detail-pane";
import { TileConnect } from "@/components/connections/tile-connect";
import { type InstallStep, useInstallStep } from "@/components/connections/use-install-step";
import { Button } from "@/components/ui/button";
import {
  List,
  ListRow,
  ListRowContent,
  ListRowDescription,
  ListRowTitle,
} from "@/components/ui/list-row";
import { accountParts, hasParts } from "@/lib/account-parts";
import { accountHasPage, connectionOf, type ConnectionView } from "@/lib/connection-routes";
import { accountTitle, AttentionStatus } from "@/lib/connection-status";
import { type Account, type ApiConnection, type Kind, runningSetup } from "@/lib/connections-api";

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

/** What each part of a service's page gets from whoever shows the page. */
interface PageProps {
  kind: Kind;
  connections: readonly ApiConnection[];
  onRefresh: () => void;
  onFlash: (message: string) => void;
}

/**
 * A service's page, or the page of one of its several accounts, as a pane in
 * place of the Connections list or on its own page.
 *
 * Every service has the same page: what Rome does with it, then its accounts.
 * One account shows all it has right there. Several show a row each, those that
 * need the guardian first, and a row opens the account's own page with the same
 * content. A service added by its address has one account that Rome knows
 * nothing of, so its page lists what the service says it can do (`AddedService`).
 */
export function ServicePane({
  view,
  notice,
  onClose,
  onOpen,
  onOpenAccount,
  ...page
}: Omit<PageProps, "kind"> & {
  view: ConnectionView;
  /** Shown above the page, such as the Shopify store to finish connecting. */
  notice?: ReactNode;
  /** Steps back: from an account's page to its service's, from there to the list. */
  onClose: () => void;
  /** Opens one of several accounts, by its id. */
  onOpen: (accountId: string) => void;
  /** Opens an account just added, once the list has it. */
  onOpenAccount: (connectionId: string) => void | Promise<void>;
}) {
  const { kind, account } = view;
  const props = { ...page, kind };
  const added = kind.host === undefined ? undefined : kind.accounts[0];
  if (added) {
    return (
      <AddedService {...props} account={added} mark={<KindBadge kind={kind} />} onClose={onClose} />
    );
  }
  if (account) return <AccountPane {...props} account={account} onClose={onClose} />;
  return (
    <KindPane
      {...props}
      notice={notice}
      onClose={onClose}
      onOpen={onOpen}
      onOpenAccount={onOpenAccount}
    />
  );
}

function KindPane({
  notice,
  onClose,
  onOpen,
  onOpenAccount,
  ...props
}: PageProps & {
  notice?: ReactNode;
  onClose: () => void;
  onOpen: (accountId: string) => void;
  onOpenAccount: (connectionId: string) => void | Promise<void>;
}) {
  const { t } = useTranslation("settings");
  const { kind, connections, onRefresh, onFlash } = props;
  const headingId = useId();
  const installStep = useInstallStep(kind, connections);
  const [first, ...others] = kind.accounts;
  return (
    <DetailPane
      label={kind.name}
      onClose={onClose}
      mark={<KindBadge kind={kind} />}
      detail={
        kind.about?.summary ? (
          <p className="text-ui text-muted-foreground">{kind.about.summary}</p>
        ) : null
      }
      action={first ? null : <ConnectKind {...props} prominent installStep={installStep} />}
    >
      {notice}
      {first ? (
        <section aria-labelledby={headingId} className="space-y-3">
          <div className="flex min-h-[var(--control-h-sm)] items-center justify-between gap-3">
            <h3 id={headingId} className="text-ui font-medium text-foreground">
              {t("connections.accounts.heading")}
            </h3>
            {kind.connect && "start" in kind.connect ? (
              <AddAccount
                kind={kind}
                start={kind.connect.start}
                onRefresh={onRefresh}
                onFlash={onFlash}
                onOpenAccount={onOpenAccount}
              />
            ) : null}
          </div>
          {others.length > 0 ? (
            <AccountRows {...props} onOpen={onOpen} />
          ) : (
            <OnlyAccount {...props} account={first} installStep={installStep} />
          )}
        </section>
      ) : null}
      <OwnShopifyApp {...props} />
      {(kind.otherWays ?? []).map((way) => (
        <OtherWay key={way.kind} {...props} way={way} />
      ))}
    </DetailPane>
  );
}

/** Connects a kind that has no account, or says why this Rome cannot. */
function ConnectKind({
  kind,
  connections,
  prominent = false,
  installStep,
  onRefresh,
  onFlash,
}: PageProps & { prominent?: boolean; installStep?: InstallStep }) {
  const { t } = useTranslation("settings");
  const label = t("connections.connectService", { name: kind.name });
  if (!kind.connect) return null;
  if ("unavailable" in kind.connect) {
    return (
      <div className="space-y-1">
        <Button variant="outline" disabled>
          {label}
        </Button>
        <p className="max-w-56 text-aux text-muted-foreground">{kind.connect.unavailable}</p>
      </div>
    );
  }
  return (
    <span className="contents" onClickCapture={installStep?.watch}>
      <TileConnect
        service={kind.kind}
        name={kind.name}
        start={kind.connect.start}
        label={label}
        prominent={prominent}
        resume={
          // Shopify's running setup is always the one its own-app button started.
          kind.kind === "shopify"
            ? undefined
            : runningSetup(connections.filter((c) => c.connectionKind === kind.kind))
        }
        onConnected={() => {
          installStep?.connected();
          onRefresh();
        }}
        onRefresh={onRefresh}
        onFlash={onFlash}
      />
    </span>
  );
}

/** "Add account": connects a new account of the kind, then opens it. */
function AddAccount({
  kind,
  start,
  onRefresh,
  onFlash,
  onOpenAccount,
}: Omit<PageProps, "connections"> & {
  start: string;
  onOpenAccount: (connectionId: string) => void | Promise<void>;
}) {
  const { t } = useTranslation("settings");
  const opened = async (connectionId: string | null) => {
    try {
      if (!connectionId) throw new Error("Core did not name the new account.");
      await onOpenAccount(connectionId);
    } catch {
      onRefresh();
      // Not an error: the account is connected. The Settings tab's `onFlash`
      // shows errors, so this one goes out as a plain toast.
      toast(t("connections.accounts.addedNotShown"));
    }
  };
  return (
    <TileConnect
      service={kind.kind}
      name={kind.name}
      start={start}
      label={t("connections.accounts.add")}
      cancelOnLeave
      onConnected={(connectionId) => void opened(connectionId)}
      onRefresh={onRefresh}
      onFlash={onFlash}
    />
  );
}

/** Reconnect for a broken account, and nothing for any other. */
function Reconnect({
  kind,
  account,
  connections,
  installStep,
  onRefresh,
  onFlash,
}: PageProps & { account: Account; installStep?: InstallStep }) {
  if (account.status.state !== "broken" || !account.reconnect) return null;
  if ("unavailable" in account.reconnect) return null;
  return (
    <span className="contents" onClickCapture={installStep?.watch}>
      <TileConnect
        service={kind.kind}
        name={kind.name}
        start={account.reconnect.start}
        again
        prominent
        size="sm"
        resume={
          kind.kind === "shopify" ? undefined : runningSetup([connectionOf(account, connections)])
        }
        onConnected={() => {
          installStep?.connected();
          onRefresh();
        }}
        onRefresh={onRefresh}
        onFlash={onFlash}
      />
    </span>
  );
}

/** An account's Reconnect, when it needs it, and Disconnect. */
function Actions({
  account,
  name,
  installStep,
  onDisconnected,
  ...props
}: PageProps & {
  account: Account;
  /** What the confirm says is disconnected. */
  name: string;
  installStep?: InstallStep;
  onDisconnected?: () => void;
}) {
  const { kind, connections, onRefresh, onFlash } = props;
  const { disconnect, disconnecting } = useDisconnect({
    connectionId: account.id,
    name,
    onDisconnected: () => {
      onDisconnected?.();
      onRefresh();
    },
    onFailed: onFlash,
  });
  return (
    <AccountActions
      name={name}
      disconnect={disconnect}
      disconnecting={disconnecting}
      cost={disconnectCost(kind.kind, connectionOf(account, connections)?.link)}
      reconnect={<Reconnect {...props} account={account} installStep={installStep} />}
    />
  );
}

/** The one account of a kind: a card with all it has, open on the kind's page. */
function OnlyAccount({
  account,
  installStep,
  ...props
}: PageProps & { account: Account; installStep: InstallStep }) {
  const { kind, connections, onRefresh, onFlash } = props;
  const parts = accountParts(kind, account, connectionOf(account, connections));
  return (
    <>
      <List className="overflow-hidden rounded-12 border border-border">
        <ListRow className="min-h-13 flex-wrap bg-surface-muted/60">
          <ListRowContent className="min-w-32">
            <ListRowTitle className="font-medium wrap-anywhere">
              {accountTitle(kind, account)}
            </ListRowTitle>
            <AttentionStatus account={account} />
          </ListRowContent>
          {/* The only account is the service to the guardian, so the confirm names that. */}
          <Actions {...props} account={account} name={kind.name} installStep={installStep} />
        </ListRow>
        <AccountBlocks
          kind={kind}
          account={account}
          connection={connectionOf(account, connections)}
          onRefresh={onRefresh}
          onFlash={onFlash}
        />
      </List>
      {parts.chatRules ? <AccountChatRules connectionId={account.id} /> : null}
    </>
  );
}

/** Several accounts, one row each. A row opens the account's page, and one with
 *  nothing inside holds Disconnect instead. */
function AccountRows({ onOpen, ...props }: PageProps & { onOpen: (accountId: string) => void }) {
  const { kind, connections } = props;
  const calm = (account: Account) => (account.status.state === "working" ? 1 : 0);
  const accounts = kind.accounts
    .map((account) => ({ account, title: accountTitle(kind, account) }))
    .sort((a, b) => calm(a.account) - calm(b.account) || a.title.localeCompare(b.title));
  return (
    <List className="overflow-hidden rounded-12 border border-border">
      {accounts.map(({ account, title }) =>
        accountHasPage(kind, account, connections) ? (
          <ListRow
            key={account.id}
            role="group"
            aria-label={title}
            className="relative min-h-13 transition-colors has-[>[data-open]:hover]:bg-surface-hover"
          >
            {/* The name opens the account from anywhere on the row but Reconnect. */}
            <button
              type="button"
              data-open=""
              onClick={() => onOpen(account.id)}
              className="min-w-0 flex-1 text-left outline-none after:absolute after:inset-0 focus-visible:after:outline focus-visible:after:-outline-offset-1 focus-visible:after:outline-ring/50"
            >
              <span className="block wrap-anywhere">{title}</span>
              <AttentionStatus account={account} />
            </button>
            <span className="relative z-10 flex shrink-0 items-center">
              <Reconnect {...props} account={account} />
            </span>
            <ChevronRight className="size-4 shrink-0 text-subtle-foreground" aria-hidden />
          </ListRow>
        ) : (
          <ListRow key={account.id} role="group" aria-label={title} className="min-h-13 flex-wrap">
            <ListRowContent className="min-w-32">
              <ListRowTitle className="wrap-anywhere">{title}</ListRowTitle>
              <AttentionStatus account={account} />
            </ListRowContent>
            <Actions {...props} account={account} name={title} />
          </ListRow>
        ),
      )}
    </List>
  );
}

/** The page of one of several accounts, with what the card of an only account has. */
function AccountPane({
  account,
  onClose,
  ...props
}: PageProps & { account: Account; onClose: () => void }) {
  const { kind, connections, onRefresh, onFlash } = props;
  const connection = connectionOf(account, connections);
  const parts = accountParts(kind, account, connection);
  const title = accountTitle(kind, account);
  // A disconnect can end after the guardian has gone to another page.
  const open = useRef(false);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);
  return (
    <DetailPane
      label={title}
      onClose={onClose}
      backLabel={kind.name}
      mark={<KindBadge kind={kind} />}
      detail={<AttentionStatus account={account} />}
      action={
        <Actions
          {...props}
          account={account}
          name={title}
          onDisconnected={() => {
            if (open.current) onClose();
          }}
        />
      }
    >
      {hasParts({ ...parts, chatRules: false }) ? (
        <List className="overflow-hidden rounded-12 border border-border">
          <AccountBlocks
            kind={kind}
            account={account}
            connection={connection}
            onRefresh={onRefresh}
            onFlash={onFlash}
          />
        </List>
      ) : null}
      {parts.chatRules ? <AccountChatRules connectionId={account.id} /> : null}
    </DetailPane>
  );
}

/**
 * Another way to reach the kind's account, folded away: GitHub for the whole
 * account, under Rome's GitHub App. It opens by itself while a connect through
 * it is under way, so a guardian back from the platform sees where it stands.
 */
function OtherWay({ way, ...props }: PageProps & { way: Kind }) {
  const { t } = useTranslation("settings");
  const running = runningSetup(props.connections.filter((c) => c.connectionKind === way.kind));
  const [open, setOpen] = useState(running !== undefined);
  const panelId = useId();
  return (
    <section className="space-y-3">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="-ml-2 text-muted-foreground"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen((value) => !value)}
      >
        {t(`connections.advanced.${props.kind.kind}`)}
        <ChevronDown
          data-icon="inline-end"
          className={open ? "rotate-180 transition-transform" : "transition-transform"}
          aria-hidden
        />
      </Button>
      {open && (
        <List id={panelId} className="overflow-hidden rounded-12 border border-border">
          <ListRow className="flex-wrap">
            <ListRowContent className="min-w-48">
              <ListRowDescription>{t(`connections.oauth.advanced.${way.kind}`)}</ListRowDescription>
            </ListRowContent>
            <ConnectKind {...props} kind={way} />
          </ListRow>
        </List>
      )}
    </section>
  );
}

/**
 * Shopify connects through its own install page. A guardian who made a Shopify
 * app of their own starts the setup that asks for its store here instead, while
 * the store is not connected or its access was refused.
 */
function OwnShopifyApp({ kind, connections, onRefresh, onFlash }: PageProps) {
  const { t } = useTranslation("settings");
  const connection = connections.find((entry) => entry.connectionKind === kind.kind);
  if (kind.kind !== "shopify" || !connection?.connect?.url) return null;
  if (connection.state === "working") return null;
  const grant = Object.keys(connection.grants)[0] ?? "";
  return (
    <section className="space-y-2">
      <p className="text-ui text-muted-foreground">{t("connections.oauth.shopify.installNote")}</p>
      <TileConnect
        service={kind.kind}
        name={kind.name}
        start={`/api/connections/${encodeURIComponent(connection.id ?? kind.kind)}/grants/${encodeURIComponent(grant)}/setup`}
        again={connection.state === "broken"}
        label={t("connections.oauth.shopify.ownApp")}
        resume={runningSetup([connection])}
        onRefresh={onRefresh}
        onFlash={onFlash}
      />
    </section>
  );
}

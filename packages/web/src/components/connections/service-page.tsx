import { type ReactNode, useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ListedSpace } from "@rome/api-types/spaces";
import { ChevronDown, ChevronRight } from "lucide-react";
import { toast } from "sonner";
import { LinkMark, ServiceMark } from "@/components/brand-icons/connector-icon";
import {
  AccountActions,
  disconnectCost,
  useDisconnect,
} from "@/components/connections/account-actions";
import { ChatRulesSection } from "@/components/connections/chat-rules-section";
import { AccountBlocks } from "@/components/connections/account-blocks";
import { AddedService, byAddress } from "@/components/connections/added-service";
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
import type { SetupDoneView } from "@/lib/setup-api";
import { accountTitle, AttentionStatus } from "@/lib/connection-status";
import { SearchField } from "@/components/connections/search-field";
import {
  ListeningWord,
  matches,
  NoMatch,
  OpeningRow,
  PlaceRow,
  SEARCH_FROM,
  spaceName,
  SpacePane,
} from "@/components/connections/spaces";
import { useMounted } from "@/hooks/use-mounted";
import { type AccountSpaces, DIRECT_MESSAGES, spacesOf, useSpaces } from "@/lib/spaces";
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

/** What opens inside a service's page, and its search. None has an address of its own. */
interface Inside {
  onOpenSpace: (accountId: string, space: ListedSpace) => void;
  onOpenChatRules: (accountId: string) => void;
  /** What the page's list is searched for, kept while a place is open. */
  query: string;
  onQuery: (query: string) => void;
}

/** What each part of a service's page gets from whoever shows the page. */
interface PageProps extends Inside {
  kind: Kind;
  connections: readonly ApiConnection[];
  onRefresh: () => void;
  onFlash: (message: string) => void;
}

const ofKind = (kind: Kind, connections: readonly ApiConnection[]) =>
  connections.filter(({ connectionKind }) => connectionKind === kind.kind);

/**
 * A service's page, or the page of one of its several accounts, as a pane in
 * place of the Connections list or on its own page.
 *
 * Every service has the same page: what Rome does with it, then its accounts.
 * One account shows all it has right there. Several show a row each, those that
 * need the guardian first, and a row opens the account's own page with the same
 * content. The page of a service added by its address also lists what the
 * service says it can do (`AddedService`).
 */
export function ServicePane({
  view,
  notice,
  onClose,
  onOpen,
  onOpenAccount,
  ...page
}: Omit<PageProps, "kind" | keyof Inside> & {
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
  const { t } = useTranslation("settings");
  const { kind, account } = view;
  // The place open from an account's list. It has no address of its own.
  const [opened, setOpened] = useState<{ accountId: string; space: ListedSpace } | null>(null);
  // The account whose chat rules are open.
  const [rulesOf, setRulesOf] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const props = {
    ...page,
    kind,
    onOpenSpace: (accountId: string, space: ListedSpace) => setOpened({ accountId, space }),
    onOpenChatRules: setRulesOf,
    query,
    onQuery: setQuery,
  };
  const connections = ofKind(kind, page.connections);
  const spaces = useSpaces(connections).data;
  const inside = kind.accounts.find(({ id }) => id === opened?.accountId);
  const connection = inside && connectionOf(inside, connections);
  const now = spaces && connection && spacesOf(spaces, connection);
  const listed = now?.places.find(({ id }) => id === opened?.space.id);
  // A list with only what is off leaves out the place just turned on.
  const space = listed ?? (now?.partial ? opened?.space : undefined);
  const gone = opened !== null && spaces !== undefined && !space;
  useEffect(() => {
    if (gone) setOpened(null);
  }, [gone]);
  const added = kind.host === undefined ? undefined : kind.accounts[0];
  if (added) {
    return (
      <AddedService
        {...props}
        account={added}
        mark={<KindBadge kind={kind} />}
        accounts={
          kind.accounts.length > 1 || addStart(kind) ? (
            <Accounts {...props} onOpen={onOpen} onOpenAccount={onOpenAccount} />
          ) : null
        }
        onClose={onClose}
      />
    );
  }
  const ruled = kind.accounts.find(({ id }) => id === rulesOf);
  if (ruled) {
    return (
      <DetailPane
        label={t("channels.conversationSettings.chatRules.title")}
        onClose={() => setRulesOf(null)}
        backLabel={account ? accountTitle(kind, ruled) : kind.name}
        mark={<KindBadge kind={kind} />}
        detail={
          <p className="text-ui text-muted-foreground wrap-anywhere">{accountTitle(kind, ruled)}</p>
        }
      >
        <ChatRulesSection connectionId={ruled.id} />
      </DetailPane>
    );
  }
  if (space && inside && connection) {
    return (
      <SpacePane
        key={space.id}
        space={space}
        connection={connection}
        mark={<KindBadge kind={kind} />}
        backLabel={kind.accounts.length > 1 ? accountTitle(kind, inside) : kind.name}
        status={<AttentionStatus account={inside} />}
        reconnect={<Reconnect {...props} account={inside} />}
        onChanged={(listening) =>
          setOpened((was) => was && { ...was, space: { ...was.space, listening } })
        }
        onClose={() => setOpened(null)}
      />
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
  const { kind, connections } = props;
  const installStep = useInstallStep(kind, connections);
  const connected = kind.accounts.length > 0;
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
      action={connected ? null : <ConnectKind {...props} prominent installStep={installStep} />}
    >
      {notice}
      {connected ? (
        <Accounts
          {...props}
          installStep={installStep}
          onOpen={onOpen}
          onOpenAccount={onOpenAccount}
        />
      ) : null}
      <OwnShopifyApp {...props} />
      {(kind.otherWays ?? []).map((way) => (
        <OtherWay key={way.kind} {...props} way={way} />
      ))}
    </DetailPane>
  );
}

/** Where another account of the kind is added; null where none can be. */
const addStart = ({ connect }: Kind) => (connect && "start" in connect ? connect.start : null);

/** A kind's accounts, and "Add account" where it takes another. */
function Accounts({
  installStep,
  onOpen,
  onOpenAccount,
  ...props
}: PageProps & {
  installStep?: InstallStep;
  onOpen: (accountId: string) => void;
  onOpenAccount: (connectionId: string) => void | Promise<void>;
}) {
  const { t } = useTranslation("settings");
  const { kind, onRefresh, onFlash } = props;
  const headingId = useId();
  const start = addStart(kind);
  const [first, ...others] = kind.accounts;
  return (
    <section aria-labelledby={headingId} className="space-y-3">
      <div className="flex min-h-[var(--control-h-sm)] items-center justify-between gap-3">
        <h3 id={headingId} className="text-ui font-medium text-foreground">
          {t("connections.accounts.heading")}
        </h3>
        {start ? (
          <AddAccount
            kind={kind}
            start={start}
            onRefresh={onRefresh}
            onFlash={onFlash}
            onOpenAccount={onOpenAccount}
          />
        ) : null}
      </div>
      {others.length > 0 ? (
        <AccountRows {...props} onOpen={onOpen} />
      ) : first ? (
        <OnlyAccount {...props} account={first} installStep={installStep} />
      ) : null}
    </section>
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
}: Omit<PageProps, "connections" | keyof Inside> & {
  start: string;
  onOpenAccount: (connectionId: string) => void | Promise<void>;
}) {
  const { t } = useTranslation("settings");
  const opened = async ({ connectionId }: SetupDoneView) => {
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
      {...byAddress(kind)}
      onConnected={(done) => void opened(done)}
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
        {...byAddress(kind, account)}
        resume={
          // The running setup may be another button's: Shopify's own-app one, or
          // Change URL's. Neither service takes one up after a reload; pressing
          // Reconnect starts it again.
          kind.kind === "shopify" || kind.host !== undefined
            ? undefined
            : runningSetup([connectionOf(account, connections)])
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

/** Moves an account to the service's new address, where the service has one. A
 *  broken account does so where it takes its access again. */
function ChangeAddress({ kind, account, onRefresh, onFlash }: PageProps & { account: Account }) {
  const at = kind.host === undefined ? undefined : (account.reconnect ?? account.changeAddress);
  if (!at || "unavailable" in at) return null;
  return (
    <TileConnect
      service={kind.kind}
      name={kind.name}
      start={at.start}
      again
      moves
      {...byAddress(kind, account)}
      onRefresh={onRefresh}
      onFlash={onFlash}
    />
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
      cost={
        // Rome keeps the address while another account uses it.
        kind.host !== undefined && kind.accounts.length === 1
          ? "address"
          : disconnectCost(kind.kind, connectionOf(account, connections)?.link)
      }
      reconnect={
        <>
          <Reconnect {...props} account={account} installStep={installStep} />
          <ChangeAddress {...props} account={account} />
        </>
      }
    />
  );
}

/** The one account of a kind: a card with all it has, open on the kind's page. */
function OnlyAccount({
  account,
  installStep,
  ...props
}: PageProps & { account: Account; installStep?: InstallStep }) {
  const { kind, connections, onOpenSpace, onRefresh, onFlash } = props;
  return (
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
        connections={ofKind(kind, connections)}
        onOpenSpace={(space) => onOpenSpace(account.id, space)}
        onOpenChatRules={() => props.onOpenChatRules(account.id)}
        query={props.query}
        onQuery={props.onQuery}
        onRefresh={onRefresh}
        onFlash={onFlash}
      />
    </List>
  );
}

/** Several accounts, one row each. A row opens the account's page, and one with
 *  nothing inside holds Disconnect instead. A long list has a search, which also
 *  finds the servers inside the accounts. */
function AccountRows({ onOpen, ...props }: PageProps & { onOpen: (accountId: string) => void }) {
  const { t } = useTranslation("settings");
  const { kind, connections, onOpenSpace, query, onQuery } = props;
  const page = useSpaces(ofKind(kind, connections)).data;
  const calm = (account: Account) => (account.status.state === "working" ? 1 : 0);
  const accounts = kind.accounts
    .map((account) => {
      const connection = connectionOf(account, connections);
      const chats = accountParts(kind, account, connection).chats;
      return {
        account,
        title: accountTitle(kind, account),
        spaces: page && connection && chats ? spacesOf(page, connection) : null,
      };
    })
    .sort((a, b) => calm(a.account) - calm(b.account) || a.title.localeCompare(b.title));
  const servers = accounts.flatMap(({ account, title, spaces }) =>
    (spaces?.places ?? [])
      .filter(({ id }) => id !== DIRECT_MESSAGES)
      .map((space) => ({ account, title, space })),
  );
  const found = accounts.filter(({ title }) => matches(title, query));
  const foundServers = query.trim()
    ? servers.filter(({ space }) => matches(spaceName(space, t), query))
    : [];
  return (
    <>
      {accounts.length + servers.length >= SEARCH_FROM ? (
        <SearchField
          label={t(
            servers.length > 0
              ? "connections.accounts.searchWithServers"
              : "connections.accounts.search",
          )}
          value={query}
          onChange={onQuery}
        />
      ) : null}
      <List className="overflow-hidden rounded-12 border border-border">
        {found.map(({ account, title, spaces }) =>
          accountHasPage(kind, account, connections) ? (
            <OpeningRow
              key={account.id}
              label={title}
              onOpen={() => onOpen(account.id)}
              end={
                calm(account) && spaces?.whole ? <ListeningWord space={spaces.whole} /> : undefined
              }
              action={<Reconnect {...props} account={account} />}
            >
              <span className="block wrap-anywhere">{title}</span>
              {calm(account) ? (
                <PlacesSummary spaces={spaces} />
              ) : (
                <AttentionStatus account={account} />
              )}
            </OpeningRow>
          ) : (
            <ListRow
              key={account.id}
              role="group"
              aria-label={title}
              className="min-h-13 flex-wrap"
            >
              <ListRowContent className="min-w-32">
                <ListRowTitle className="wrap-anywhere">{title}</ListRowTitle>
                <AttentionStatus account={account} />
              </ListRowContent>
              <Actions {...props} account={account} name={title} />
            </ListRow>
          ),
        )}
        {foundServers.map(({ account, title, space }) => (
          <PlaceRow
            key={`${account.id}/${space.id}`}
            space={space}
            of={title}
            onOpen={() => onOpenSpace(account.id, space)}
          />
        ))}
        {found.length + foundServers.length === 0 ? <NoMatch query={query} /> : null}
      </List>
    </>
  );
}

/** How many servers an account is in, and in how many places Rome is off. */
function PlacesSummary({ spaces }: { spaces: AccountSpaces | null }) {
  const { t } = useTranslation("settings");
  if (!spaces || spaces.whole) return null;
  const { places, partial } = spaces;
  if (places.length === 0 && !partial) return null;
  const servers = t("connections.spaces.servers", {
    count: places.filter(({ id }) => id !== DIRECT_MESSAGES).length,
  });
  const off = places.filter(({ listening }) => !listening).length;
  return (
    <span className="block text-aux text-muted-foreground">
      {partial
        ? t("connections.spaces.silent")
        : off > 0
          ? t("connections.spaces.someOff", { servers, off })
          : servers}
    </span>
  );
}

/** The page of one of several accounts, with what the card of an only account has. */
function AccountPane({
  account,
  onClose,
  ...props
}: PageProps & { account: Account; onClose: () => void }) {
  const { kind, connections, onOpenSpace, onRefresh, onFlash } = props;
  const connection = connectionOf(account, connections);
  const parts = accountParts(kind, account, connection);
  const title = accountTitle(kind, account);
  // A disconnect can end after the guardian has gone to another page.
  const open = useMounted();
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
      {hasParts(parts) ? (
        <List className="overflow-hidden rounded-12 border border-border">
          <AccountBlocks
            kind={kind}
            account={account}
            connection={connection}
            connections={ofKind(kind, connections)}
            onOpenSpace={(space) => onOpenSpace(account.id, space)}
            onOpenChatRules={() => props.onOpenChatRules(account.id)}
            query={props.query}
            onQuery={props.onQuery}
            onRefresh={onRefresh}
            onFlash={onFlash}
          />
        </List>
      ) : null}
    </DetailPane>
  );
}

/**
 * The kind's other way of connecting, folded away while it has no account: GitHub for the
 * whole account, under Rome's GitHub App, or the reverse. It opens by itself while a connect through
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
 * app of their own starts the setup that asks for its store here instead, for a
 * store whose access was refused or, where Shopify takes another, a new one.
 */
function OwnShopifyApp({ kind, connections, onRefresh, onFlash }: PageProps) {
  const { t } = useTranslation("settings");
  const own = ofKind(kind, connections);
  const [any] = own;
  if (kind.kind !== "shopify" || !any?.connect?.url) return null;
  const open = own.find(({ state }) => state === "broken") ?? own.find(({ state }) => !state);
  if (!open && !addStart(kind)) return null;
  const grant = Object.keys(any.grants)[0] ?? "";
  return (
    <section className="space-y-2">
      <p className="text-ui text-muted-foreground">
        {t("connections.oauth.shopify.installNote")} {t("connections.oauth.shopify.inReview")}
      </p>
      <TileConnect
        service={kind.kind}
        name={kind.name}
        start={`/api/connections/${encodeURIComponent(open?.id ?? kind.kind)}/grants/${encodeURIComponent(grant)}/setup`}
        again={open?.state === "broken"}
        label={t("connections.oauth.shopify.ownApp")}
        resume={runningSetup([open])}
        onRefresh={onRefresh}
        onFlash={onFlash}
      />
    </section>
  );
}

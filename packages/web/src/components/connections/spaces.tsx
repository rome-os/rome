import { type ReactNode, useId } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { ChevronRight } from "lucide-react";
import type { ListedSpace } from "@rome/api-types/spaces";
import { DetailPane } from "@/components/connections/detail-pane";
import { AddToServer, ServerLeave, ServerTrust } from "@/components/connections/discord-servers";
import { SearchField } from "@/components/connections/search-field";
import { Button } from "@/components/ui/button";
import {
  List,
  ListRow,
  ListRowContent,
  ListRowDescription,
  ListRowTitle,
} from "@/components/ui/list-row";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import type { ApiConnection } from "@/lib/connections-api";
import {
  type AccountSpaces,
  DIRECT_MESSAGES,
  spacesOf,
  useSetListening,
  useSpaces,
} from "@/lib/spaces";

/** How many rows a list has before it gets a search box. */
export const SEARCH_FROM = 9;

export const spaceName = ({ id, name }: ListedSpace, t: TFunction<"settings">): string =>
  id === DIRECT_MESSAGES
    ? t("connections.spaces.direct")
    : (name ?? t("connections.spaces.unknownName"));

export const matches = (name: string, query: string): boolean =>
  name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());

interface PlaceList {
  onOpen: (space: ListedSpace) => void;
  query: string;
  onQuery: (query: string) => void;
}

/**
 * Where Rome listens in one account, as rows of its card: the switch itself for
 * an account its app does not divide, and otherwise a row for each place, which
 * opens the place's own page.
 */
export function SpaceBlock({
  service,
  connection,
  connections,
  ...list
}: {
  service: string;
  connection: ApiConnection;
  /** Those of the kind. */
  connections: readonly ApiConnection[];
} & PlaceList) {
  const { t } = useTranslation("settings");
  const { data, isError, refetch } = useSpaces(connections);
  if (!data) {
    return (
      <ListRow>
        {isError ? (
          <>
            <ListRowContent className="text-aux text-destructive-fg">
              {t("connections.spaces.loadFailed")}
            </ListRowContent>
            <Button variant="outline" size="sm" onClick={() => void refetch()}>
              {t("connections.spaces.retry")}
            </Button>
          </>
        ) : (
          <Skeleton className="h-5 w-40" />
        )}
      </ListRow>
    );
  }
  const spaces = spacesOf(data, connection);
  if (spaces.whole) return <ListeningRow space={spaces.whole} />;
  const divided = spaces.places.length > 0 || spaces.partial;
  return divided ? (
    <Places service={service} spaces={spaces} connection={connection} {...list} />
  ) : null;
}

function Places({
  service,
  spaces: { places, partial },
  connection,
  onOpen,
  query,
  onQuery,
}: {
  service: string;
  spaces: AccountSpaces;
  connection: ApiConnection;
} & PlaceList) {
  const { t } = useTranslation("settings");
  const expired = connection.state === "broken";
  const found = places.filter((space) => matches(spaceName(space, t), query));
  const inNoServer = !partial && places.every(({ id }) => id === DIRECT_MESSAGES);
  return (
    <>
      <ListRow className="flex-wrap">
        <ListRowContent>
          <ListRowTitle>{t("connections.spaces.heading")}</ListRowTitle>
          {inNoServer && connection.connectionKind === "discord_app" ? (
            <ListRowDescription>{t("channels.discordApp.empty")}</ListRowDescription>
          ) : null}
        </ListRowContent>
        {connection.connectionKind === "discord_app" && !expired ? (
          <AddToServer prominent={inNoServer} />
        ) : null}
      </ListRow>
      {places.length >= SEARCH_FROM ? (
        <ListRow>
          <SearchField
            label={t("connections.spaces.searchServers")}
            value={query}
            onChange={onQuery}
          />
        </ListRow>
      ) : null}
      {found.map((space) => (
        <PlaceRow key={space.id} space={space} onOpen={() => onOpen(space)} />
      ))}
      {found.length === 0 && query ? <NoMatch query={query} /> : null}
      {partial ? (
        <ListRow>
          <ListRowDescription>
            {expired
              ? t("connections.spaces.partialExpired")
              : t("connections.spaces.partialSilent", { service })}
          </ListRowDescription>
        </ListRow>
      ) : null}
    </>
  );
}

export function NoMatch({ query }: { query: string }) {
  const { t } = useTranslation("settings");
  return (
    <ListRow>
      <ListRowDescription role="status" className="wrap-anywhere">
        {t("connections.spaces.noMatch", { query: query.trim() })}
      </ListRowDescription>
    </ListRow>
  );
}

/** A place in a list, with whether Rome listens there. */
export function PlaceRow({
  space,
  of,
  onOpen,
}: {
  space: ListedSpace;
  /** The account it belongs to, where the list has several accounts. */
  of?: string;
  onOpen: () => void;
}) {
  const { t } = useTranslation("settings");
  return (
    <OpeningRow onOpen={onOpen} end={<ListeningWord space={space} />}>
      <span className="block wrap-anywhere">{spaceName(space, t)}</span>
      {of ? <span className="block text-aux text-muted-foreground wrap-anywhere">{of}</span> : null}
    </OpeningRow>
  );
}

export function ListeningWord({ space }: { space: ListedSpace }) {
  const { t } = useTranslation("settings");
  return (
    <span className="shrink-0 text-aux text-muted-foreground">
      {t(space.listening ? "connections.spaces.on" : "connections.spaces.off")}
    </span>
  );
}

/** A row that opens a page from anywhere on it but `action`. */
export function OpeningRow({
  label,
  onOpen,
  end,
  action,
  children,
}: {
  /** Names the row where it holds more than what opens it. */
  label?: string;
  onOpen: () => void;
  end?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <ListRow
      role={label ? "group" : undefined}
      aria-label={label}
      className="relative min-h-13 transition-colors has-[>[data-open]:hover]:bg-surface-hover"
    >
      <button
        type="button"
        data-open=""
        onClick={onOpen}
        className="flex min-w-0 flex-1 items-center gap-3 text-left outline-none after:absolute after:inset-0 focus-visible:after:outline focus-visible:after:-outline-offset-1 focus-visible:after:outline-ring/50"
      >
        <span className="min-w-0 flex-1">{children}</span>
        {end}
      </button>
      {action ? <span className="relative z-10 flex shrink-0 items-center">{action}</span> : null}
      <ChevronRight className="size-4 shrink-0 text-subtle-foreground" aria-hidden />
    </ListRow>
  );
}

/** The switch for whether Rome listens in a space. */
function ListeningRow({
  space,
  onChanged,
}: {
  space: ListedSpace;
  onChanged?: (listening: boolean) => void;
}) {
  const { t } = useTranslation("settings");
  const id = useId();
  const change = useSetListening();
  const listening = change.isPending ? change.variables.listening : space.listening;
  return (
    <ListRow>
      <ListRowContent>
        <label htmlFor={id} className="text-ui text-foreground">
          {t("connections.spaces.repliesHere")}
        </label>
        {change.isError ? (
          <p role="alert" className="text-aux text-destructive-fg">
            {t("connections.spaces.changeFailed")}
          </p>
        ) : listening ? null : (
          <ListRowDescription>{t("connections.spaces.offMeans")}</ListRowDescription>
        )}
      </ListRowContent>
      <Switch
        id={id}
        checked={listening}
        disabled={change.isPending}
        onCheckedChange={(next) =>
          change.mutate(
            { account: space.account, id: space.id, listening: next },
            { onSuccess: () => onChanged?.(next) },
          )
        }
      />
    </ListRow>
  );
}

/** The page of one place of an account, such as a Discord server. */
export function SpacePane({
  space,
  connection,
  mark,
  backLabel,
  status,
  reconnect,
  onChanged,
  onClose,
}: {
  space: ListedSpace;
  connection: ApiConnection;
  mark: ReactNode;
  /** The page it steps back to. */
  backLabel: string;
  /** Why the account needs the guardian, when it does. */
  status: ReactNode;
  reconnect: ReactNode;
  onChanged: (listening: boolean) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation("settings");
  const name = spaceName(space, t);
  // Only a server Rome is in now can be left or trusted.
  const server =
    connection.connectionKind === "discord_app" &&
    connection.state === "working" &&
    space.id !== DIRECT_MESSAGES;
  return (
    <DetailPane
      label={name}
      onClose={onClose}
      backLabel={backLabel}
      mark={mark}
      detail={status}
      action={reconnect}
    >
      <List className="overflow-hidden rounded-12 border border-border">
        <ListeningRow space={space} onChanged={onChanged} />
        {server ? <ServerTrust serverId={space.id} /> : null}
      </List>
      {server ? <ServerLeave serverId={space.id} name={name} onLeft={onClose} /> : null}
    </DetailPane>
  );
}

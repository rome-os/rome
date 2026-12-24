import type { ConciergeChatDto } from "@rome/api-types/concierge";
import { useTimestampSettings } from "@rome-os/ui/timestamp";
import { useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowUp,
  ChevronDown,
  AppWindow,
  ChevronRight,
  Ellipsis,
  Hash,
  MessageCircle,
  MessagesSquare,
  Pencil,
  Pin,
  PinOff,
  Trash2,
} from "lucide-react";
import {
  type HTMLAttributes,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { z } from "zod";
import { queueSave } from "@/components/concierge/chat-settings-saves";
import { useTopicChatArchive } from "@/components/concierge/TopicChatArchiveDialog";
import { TopicChatDeleteDialog } from "@/components/concierge/TopicChatDeleteDialog";
import { ServiceMark } from "@/components/brand-icons/connector-icon";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { readStored, writeStored } from "@/lib/stored-preference";
import { IconButton } from "@/components/ui/icon-button";
import {
  archiveSession,
  deleteSession,
  movePinnedChat,
  pinSession,
  updateChatSettings,
} from "@/lib/chat-api";
import { findScrollableYAncestor } from "@/lib/scroll-container";
import { Badge } from "@/components/ui/badge";
import {
  CONCIERGE_CHATS_QUERY_KEY,
  CONCIERGE_SESSION_QUERY_KEY,
  unreadLabel,
  useConciergeChats,
  useConciergeChatsQuery,
  useConciergeUnread,
  useRefreshTopicChats,
  useTopicChats,
} from "@/hooks/use-concierge";
import { chatSessionTopic, useLiveEvents } from "@/hooks/use-live-events";
import { formatChatActivityTime } from "@/lib/chat-activity-time";
import { MAIN_CHAT_PATH } from "@/lib/chat-session";
import { emitSessionsChanged, useSessionsChanged } from "@/lib/session-events";
import {
  type ChatOwner,
  ChatOwnerAvatar,
  ChatOwnerTooltip,
  chatOwner,
  ownerHues,
} from "./chat-owner";
import { ACTIVE_CLASS, IDLE_CLASS, LINK_CLASS } from "./sidebar-shared";
import { useRenameInPlace } from "@/hooks/use-rename-in-place";
import { useListEnd } from "@/hooks/use-list-end";
import { useAppsList } from "@/hooks/use-apps";
import { useDashboardIdentity } from "@/hooks/use-dashboard-identity";
import { appDisplayName } from "@/lib/app-display-name";

const anyEvent = z.unknown();

/** How many topic chats show at first, and how many more each scroll to the end adds. */
export const TOPIC_CHATS_PAGE = 30;

const OLDER_TOPICS_OPEN_KEY = "rome-older-topic-chats-open";
const CHANNEL_CHATS_OPEN_KEY = "rome-channel-chats-open";
const ARCHIVED_TOPICS_OPEN_KEY = "rome-archived-topic-chats-open";

/**
 * A row's unread count, on the bottom right corner of its icon, so the icon
 * still shows. One red in every theme, ringed in the row's fill. Up to 99+;
 * the pill widens to the left, so it never reaches the name.
 */
function UnreadCorner({ count, label }: { count: number; label: string }) {
  const { t } = useTranslation("common");
  return (
    <Badge
      shape="pill"
      className="absolute -right-1.5 -bottom-1 h-2.75 min-w-2.75 justify-center border-0 bg-unread px-[var(--row-count-px)] font-semibold tabular-nums ring-2 ring-background group-hover:ring-surface-hover dark:group-hover:ring-surface"
      data-concierge-unread
      role="img"
      aria-label={t("recentChats.conciergeUnreadBadge", { count, label })}
    >
      {label}
    </Badge>
  );
}

/** A platform's logo or an app's glyph alone, in the color of a topic chat's `#`. */
function TintedMark({ url, ...data }: { url: string } & HTMLAttributes<HTMLSpanElement>) {
  return (
    <span
      {...data}
      aria-hidden
      className="size-4 shrink-0"
      style={{
        backgroundColor: "currentColor",
        maskImage: `url("${url}")`,
        maskSize: "contain",
        maskRepeat: "no-repeat",
        maskPosition: "center",
      }}
    />
  );
}

/** The clock a row's time is told by, read again each time the row is pointed at or focused. */
function useRowClock() {
  const [now, setNow] = useState(() => Date.now());
  const read = () => setNow(Date.now());
  return { now, rowProps: { onPointerEnter: read, onFocus: read } };
}

/**
 * When the chat last moved, at the end of its row while the row is pointed at,
 * focused or has its menu open. It fades the name out into the row's own fill,
 * which the menu button has too. A touch screen has no hover and shows none.
 */
function RowActivityTime({
  activityAt,
  now,
  active,
  className,
}: {
  activityAt: string | undefined;
  now: number;
  active: boolean;
  className: string;
}) {
  const { i18n } = useTranslation("common");
  const { timeZone } = useTimestampSettings();
  const text = formatChatActivityTime(activityAt, { now, locale: i18n.language, timeZone });
  if (text === null) return null;
  return (
    <time
      dateTime={activityAt}
      data-chat-activity-time
      className={`pointer-events-none absolute pr-1 pl-6 text-aux [mask-image:linear-gradient(to_right,transparent,black_1.25rem)] whitespace-nowrap tabular-nums text-muted-foreground opacity-0 transition group-hover/topic:opacity-100 group-has-[:focus-visible]/topic:opacity-100 group-has-[[data-state=open]]/topic:opacity-100 [@media(hover:none)]:hidden ${active ? "bg-surface dark:bg-surface-hover" : "bg-background group-hover/topic:bg-surface-hover dark:group-hover/topic:bg-surface"} ${className}`}
    >
      {text}
    </time>
  );
}

/**
 * The sidebar's main chat entry, with a badge counting the agent messages the
 * guardian has not read. A new message recounts, and a read in this tab clears
 * it; another tab or device catches up on its next message or reconnect. The open
 * chat reads what arrives, so the entry shows no badge while it is active.
 */
export function ConciergeEntry({
  chatId,
  active,
  activityAt,
}: {
  chatId: string;
  active: boolean;
  activityAt?: string;
}) {
  const { t } = useTranslation("common");
  const queryClient = useQueryClient();
  const unread = useConciergeUnread(chatId);
  const recount = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: CONCIERGE_SESSION_QUERY_KEY });
  }, [queryClient]);
  // The row's time comes from the Concierge's list, so a message reads it again too.
  const onMessage = useCallback(() => {
    recount();
    void queryClient.invalidateQueries({ queryKey: CONCIERGE_CHATS_QUERY_KEY });
  }, [queryClient, recount]);
  useLiveEvents(
    chatSessionTopic(chatId),
    { message_insert: { schema: anyEvent, fn: onMessage } },
    { onReconnect: onMessage },
  );
  useSessionsChanged(recount);
  const count = active ? 0 : unread;
  const label = unreadLabel(count);
  const clock = useRowClock();
  return (
    <div className="group/topic relative mb-[var(--row-gap)] flex items-center" {...clock.rowProps}>
      <Link
        to={MAIN_CHAT_PATH}
        className={`${LINK_CLASS} ${active ? ACTIVE_CLASS : IDLE_CLASS}`}
        aria-current={active ? "page" : undefined}
        aria-label={
          count > 0
            ? t("recentChats.conciergeUnread", { name: t("recentChats.mainChat"), count, label })
            : undefined
        }
      >
        <span className="rome-sidebar-icon relative flex h-4 w-4 shrink-0 items-center justify-center text-subtle-foreground">
          <MessageCircle className="size-4 shrink-0" aria-hidden />
          {count > 0 ? <UnreadCorner count={count} label={label} /> : null}
        </span>
        <span className="flex-1 truncate">{t("recentChats.mainChat")}</span>
      </Link>
      <RowActivityTime
        activityAt={activityAt}
        now={clock.now}
        active={active}
        className="right-2"
      />
    </div>
  );
}

/**
 * A collapsible group at the end of the topic list, Channels, Older or
 * Archived: a row with a chevron, its name and how many chats it holds, and
 * nothing else, so no unread or running state shows on it. It starts collapsed,
 * each device remembers whether it is open, and it pages its rows as the list
 * does. The open chat, when it is one of the group's, opens the group and shows
 * in its place there, past the page too.
 */
function TopicChatGroup({
  label,
  chats,
  activeId,
  openKey,
  marker,
  renderTopic,
}: {
  label: string;
  chats: ConciergeChatDto[];
  /** The open chat's id when it is in this group. */
  activeId: string | undefined;
  /** Where the device remembers whether the group is open. */
  openKey: string;
  /** The data attribute on the group's toggle; its end marker adds `-end`. */
  marker: "data-older-topic-chats" | "data-channel-chats" | "data-archived-topic-chats";
  renderTopic: (chat: ConciergeChatDto) => ReactNode;
}) {
  const [limit, setLimit] = useState(TOPIC_CHATS_PAGE);
  const [open, setOpen] = useState(() => readStored(openKey) === "true");
  const id = useId();
  useEffect(() => {
    writeStored(openKey, String(open));
  }, [open, openKey]);
  // A chat opened while its group is closed, from search or a link, opens
  // the group once; closing it again keeps it closed while that chat is open.
  useEffect(() => {
    if (activeId) setOpen(true);
  }, [activeId]);
  const end = useListEnd({
    enabled: open && chats.length > limit,
    page: limit,
    onReached: () => setLimit(limit + TOPIC_CHATS_PAGE),
    rootMargin: "0px 0px 160px 0px",
  });
  if (chats.length === 0) return null;
  return (
    <>
      <Button
        variant="ghost"
        className={`${LINK_CLASS} ${IDLE_CLASS} mb-[var(--row-gap)] justify-start text-subtle-foreground aria-expanded:bg-transparent`}
        aria-expanded={open}
        aria-controls={id}
        {...{ [marker]: true }}
        onClick={() => setOpen(!open)}
      >
        {open ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
        <span>{label}</span>
      </Button>
      <div id={id} hidden={!open}>
        {open
          ? chats
              .filter((chat, index) => index < limit || chat.id === activeId)
              .map((chat) => renderTopic(chat))
          : null}
        {open && chats.length > limit ? (
          <div ref={end.ref} aria-hidden className="h-px" {...{ [`${marker}-end`]: true }} />
        ) : null}
      </div>
    </>
  );
}

/**
 * The dashboard's topic list, in the order the server lists it, with the
 * chats it marks `channels` in the Channels group, those it marks `older` in
 * the Older group and, under "all", the archived ones in the Archived group.
 * Grouping rules: docs/domains/chats.md#topic-chat and #chat-list.
 */
export function ConciergeChats({
  mainChatId,
  activeSessionId,
  statusFilter,
  scope = "mine",
}: {
  mainChatId: string;
  activeSessionId: string | null | undefined;
  statusFilter: "all" | "active" | "archived";
  scope?: "mine" | "all";
}) {
  const { t } = useTranslation("common");
  const navigate = useNavigate();
  const topics = useTopicChats(statusFilter, scope);
  const mainChat = useConciergeChats().find((chat) => chat.main);
  const { data: viewer } = useDashboardIdentity();
  // Only All chats says whose each chat is, and only once someone else has one:
  // until then they are all the viewer's, as under My chats. The active chats
  // count under every status filter, so picking Archived hides no avatar.
  const activeChats = useConciergeChatsQuery(scope).data?.chats;
  const showOwners =
    scope === "all" && [...topics, ...(activeChats ?? [])].some((chat) => chat.owner);
  const owners = useMemo(
    () => new Map(showOwners ? topics.map((chat) => [chat.id, chatOwner(chat, viewer)]) : []),
    [showOwners, topics, viewer],
  );
  // Only the people whose initial shows take a hue.
  const hues = useMemo(
    () =>
      ownerHues(
        topics.flatMap((chat) => {
          const owner = owners.get(chat.id);
          return owner?.name && !owner.avatarUrl && !chat.connection ? [owner.name] : [];
        }),
      ),
    [topics, owners],
  );
  const [limit, setLimit] = useState(TOPIC_CHATS_PAGE);
  // A reply in any topic chat, shown or not yet scrolled to, refetches the
  // list from the chat list's status stream, so no row subscribes on its own.
  const refresh = useRefreshTopicChats();
  useSessionsChanged(refresh);
  // The open chat stays in the group it was in when it was first found in the
  // list, so opening or reading it never moves its row: one outside both
  // groups stays outside while it is open, even once reading it makes it older,
  // and one in Channels stays there once it is a week old.
  const activeChat = topics.find((chat) => chat.id === activeSessionId);
  const place = activeChat
    ? activeChat.channels
      ? "channels"
      : activeChat.older
        ? "older"
        : "outside"
    : null;
  const [held, setHeld] = useState(() => ({ id: activeSessionId, place }));
  if (held.id !== activeSessionId || (held.place === null && place !== null)) {
    setHeld({ id: activeSessionId, place });
  }
  const heldOutside = held.id === activeSessionId && held.place === "outside";
  const heldInChannels = held.id === activeSessionId && held.place === "channels";
  const channels: ConciergeChatDto[] = [];
  const older: ConciergeChatDto[] = [];
  const archived: ConciergeChatDto[] = [];
  const current: ConciergeChatDto[] = [];
  for (const chat of topics) {
    if (statusFilter === "all" && chat.archived) archived.push(chat);
    else if (heldOutside && chat.id === activeSessionId) current.push(chat);
    else if (chat.channels || (heldInChannels && chat.id === activeSessionId && chat.older))
      channels.push(chat);
    else if (chat.older) older.push(chat);
    else current.push(chat);
  }
  const activeIn = (group: ConciergeChatDto[]) =>
    group.some((chat) => chat.id === activeSessionId) ? (activeSessionId ?? undefined) : undefined;
  // Exceptions stay visible without revealing the rows between them and the page.
  const visible = current.filter(
    (chat, index) =>
      index < limit || chat.id === activeSessionId || chat.unread > 0 || Boolean(chat.pinnedAt),
  );
  const hasMore = current.length > visible.length;
  const end = useListEnd({
    enabled: hasMore,
    page: limit,
    onReached: () => setLimit(limit + TOPIC_CHATS_PAGE),
    rootMargin: "0px 0px 160px 0px",
  });
  const pins = topics.filter((chat) => chat.pinnedAt && !chat.archived);
  const renderTopic = (chat: ConciergeChatDto) => (
    <ConciergeTopicEntry
      key={chat.id}
      chat={chat}
      owner={owners.get(chat.id)}
      ownerHue={hues.get(owners.get(chat.id)?.name ?? "")}
      firstPin={pins[0]?.id === chat.id}
      lastPin={pins.at(-1)?.id === chat.id}
      active={activeSessionId === chat.id}
      onChanged={refresh}
      onGone={() => {
        if (activeSessionId === chat.id) navigate(MAIN_CHAT_PATH);
      }}
    />
  );
  return (
    <section aria-label={t("recentChats.conciergeSection")} data-concierge-section>
      {statusFilter === "archived" ? null : (
        <ConciergeEntry
          chatId={mainChatId}
          active={activeSessionId === mainChatId}
          activityAt={mainChat?.activityAt}
        />
      )}
      {visible.map((chat) => renderTopic(chat))}
      {hasMore ? <div ref={end.ref} aria-hidden className="h-px" data-topic-chats-end /> : null}
      <TopicChatGroup
        label={t("recentChats.channelChats", { count: channels.length })}
        chats={channels}
        activeId={activeIn(channels)}
        openKey={CHANNEL_CHATS_OPEN_KEY}
        marker="data-channel-chats"
        renderTopic={renderTopic}
      />
      <TopicChatGroup
        label={t("recentChats.olderTopics", { count: older.length })}
        chats={older}
        activeId={activeIn(older)}
        openKey={OLDER_TOPICS_OPEN_KEY}
        marker="data-older-topic-chats"
        renderTopic={renderTopic}
      />
      <TopicChatGroup
        label={t("recentChats.archivedTopics", { count: archived.length })}
        chats={archived}
        activeId={activeIn(archived)}
        openKey={ARCHIVED_TOPICS_OPEN_KEY}
        marker="data-archived-topic-chats"
        renderTopic={renderTopic}
      />
    </section>
  );
}

function ConciergeTopicEntry({
  chat,
  owner,
  ownerHue,
  firstPin,
  lastPin,
  active,
  onChanged,
  onGone,
}: {
  chat: ConciergeChatDto;
  /** Whose the chat is, where the list says so. */
  owner: ChatOwner | undefined;
  ownerHue: number | undefined;
  /** The first of the pinned chats, which cannot move up. */
  firstPin: boolean;
  /** The last of the pinned chats, which cannot move down. */
  lastPin: boolean;
  active: boolean;
  onChanged: () => void;
  onGone: () => void;
}) {
  const { t } = useTranslation("common");
  // An app chat shows its app's icon (docs/domains/chats.md#app-chat), and an
  // app main chat the app's name as it is now.
  const { apps } = useAppsList({ enabled: chat.appId !== undefined });
  const app = chat.appId ? apps?.find((candidate) => candidate.id === chat.appId) : undefined;
  // A new name shows at once, until the list says it too.
  const [renamed, setRenamed] = useState<{ from: string; to: string } | null>(null);
  if (renamed && renamed.from !== chat.name) setRenamed(null);
  const ownName = renamed?.to ?? chat.name;
  // An untitled chat shows as a new chat until its first message names it.
  const title =
    (chat.appMain && chat.appId ? appDisplayName(chat.appId, apps, chat.name) : ownName) ||
    t("recentChats.newChat");
  // Another owner is named wherever their avatar does not say it: to a screen
  // reader, and in the dialogs that act on the chat.
  const nameWithOwner = chat.owner ? `${title} · ${chat.owner}` : title;
  // A chat on a connection is read here and spoken in on its platform: it
  // keeps its platform's mark, and has no archive or delete
  // (docs/domains/chats.md#chat-on-a-connection).
  const connection = chat.connection;
  // Its owner started none of it, so their avatar would say the wrong thing.
  const avatarOwner = connection ? undefined : owner;
  const [confirmDelete, setConfirmDelete] = useState(false);
  const count = active ? 0 : chat.unread;
  const label = unreadLabel(count);
  // An archived chat is never shown pinned.
  const pinned = Boolean(chat.pinnedAt) && !chat.archived;
  const togglePin = async () => {
    try {
      await pinSession(chat.id, !pinned);
    } catch {
      toast.error(t("recentChats.pinFailed"));
    }
    onChanged();
    emitSessionsChanged();
  };
  const move = async (direction: "up" | "down") => {
    try {
      await movePinnedChat(chat.id, direction);
    } catch {
      toast.error(t("recentChats.moveFailed"));
    }
    emitSessionsChanged();
  };
  const rename = useRenameInPlace({
    onCommit: (id, to) => {
      setRenamed({ from: chat.name, to });
      // After a name the quick bar is still saving, so the later one stays.
      queueSave(id, "name", async () => {
        const stored = await updateChatSettings(id, { name: to }).then(
          () => true,
          () => false,
        );
        if (!stored) {
          setRenamed(null);
          toast.error(t("recentChats.renameFailed"));
        }
        emitSessionsChanged();
        return stored;
      });
    },
  });
  // `choice` stops the follows and open tasks of a delete or an archive, and
  // moves an unarchived chat's follows back.
  const retire = async (how: "archive" | "unarchive" | "delete", choice = false) => {
    try {
      if (how === "delete") await deleteSession(chat.id, choice ? { followsAndTasks: "stop" } : {});
      else if (how === "archive")
        await archiveSession(chat.id, true, choice ? { followsAndTasks: "stop" } : {});
      else await archiveSession(chat.id, false, choice ? { follows: "moveBack" } : {});
    } catch {
      toast.error(t("recentChats.topicChatRetireFailed"));
    }
    onChanged();
    emitSessionsChanged();
    // An unarchived chat stays open where it is.
    if (how !== "unarchive") onGone();
  };
  const archiving = useTopicChatArchive({
    chatId: chat.id,
    name: nameWithOwner,
    topic: true,
    onArchive: (stopWork) => void retire("archive", stopWork),
    onUnarchive: (moveBack) => void retire("unarchive", moveBack),
  });
  const clock = useRowClock();
  // A chat that stays and keeps its name offers only its pin, and only to its owner.
  const hasMenu = !((chat.appMain || connection) && chat.owner);
  return (
    <div
      className="group/topic relative mb-[var(--row-gap)] flex items-center"
      data-concierge-topic={chat.id}
      {...clock.rowProps}
    >
      <ChatOwnerTooltip title={title} owner={owner} connection={connection !== undefined}>
        <Link
          to={`/chat/${chat.id}`}
          // The menu button lies over the link, so the row fills by its own hover.
          className={`${LINK_CLASS} ${active ? ACTIVE_CLASS : `${IDLE_CLASS} group-hover/topic:bg-surface-hover dark:group-hover/topic:bg-surface`}`}
          aria-current={active ? "page" : undefined}
          aria-label={
            count > 0
              ? t("recentChats.topicChatUnread", { name: nameWithOwner, count, label })
              : chat.owner
                ? nameWithOwner
                : undefined
          }
        >
          <span className="rome-sidebar-icon relative flex h-4 w-4 shrink-0 items-center justify-center text-subtle-foreground">
            {/* A pinned app chat keeps its app's icon, with a small pin on
              its top right corner. */}
            {connection?.markUrl ? (
              <TintedMark data-topic-connection-mark url={connection.markUrl} />
            ) : connection ? (
              <ServiceMark
                iconUrl={connection.iconUrl}
                iconDarkUrl={connection.iconDarkUrl}
                className="size-4 rounded-4"
                fallback={<MessagesSquare aria-hidden className="size-4 shrink-0" />}
              />
            ) : chat.appId ? (
              app?.markUrl ? (
                <TintedMark data-topic-app-icon url={app.markUrl} />
              ) : app?.iconUrl ? (
                <img
                  src={app.iconUrl}
                  alt=""
                  aria-hidden
                  data-topic-app-icon
                  className="size-4 shrink-0 rounded-4 object-cover grayscale"
                />
              ) : (
                <AppWindow aria-hidden className="size-4 shrink-0" data-topic-app-icon />
              )
            ) : pinned ? (
              <Pin aria-hidden className="size-4 shrink-0" data-topic-pinned />
            ) : (
              <Hash aria-hidden className="size-4 shrink-0" />
            )}
            {pinned && (chat.appId || connection) ? (
              // On a disc in the row's fill, as the unread count's corner.
              <span
                aria-hidden
                data-topic-pinned
                className={`absolute -top-1.5 -right-1.5 flex size-3 items-center justify-center rounded-full text-subtle-foreground ${active ? "bg-surface dark:bg-surface-hover" : "bg-background group-hover:bg-surface-hover dark:group-hover:bg-surface"}`}
              >
                <Pin className="size-2 fill-current" />
              </span>
            ) : null}
            {count > 0 ? <UnreadCorner count={count} label={label} /> : null}
          </span>
          {/* The name runs to the row's end, and the menu button covers it there
            while it shows. Only where the button always shows does the name
            keep clear of it. With an avatar it always does, so it never moves
            as the button takes the avatar's place. */}
          <span
            className={`flex-1 truncate ${avatarOwner ? "pr-6 [@media(hover:none)]:pr-[calc(var(--control-h-sm)+1.25rem)]" : "[@media(hover:none)]:pr-[var(--control-h-sm)]"} ${chat.archived || connection?.reachable === false ? "text-subtle-foreground" : ""}`}
          >
            {title}
          </span>
        </Link>
      </ChatOwnerTooltip>
      {avatarOwner ? <ChatOwnerAvatar owner={avatarOwner} hue={ownerHue} /> : null}
      <RowActivityTime
        activityAt={chat.activityAt}
        now={clock.now}
        active={active}
        className="right-[calc(0.25rem+var(--control-h-sm))]"
      />
      {hasMenu ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton
              size="sm"
              label={t("recentChats.topicChatActions", { name: nameWithOwner })}
              icon={<Ellipsis aria-hidden />}
              // Filled with the row's own fill, so it hides the name under it.
              className={`touch-show absolute right-1 text-subtle-foreground opacity-0 hover:text-foreground focus-visible:bg-surface-hover focus-visible:opacity-100 data-[state=open]:bg-surface-hover data-[state=open]:opacity-100 group-hover/topic:opacity-100 group-has-[:focus-visible]/topic:opacity-100 ${active ? "bg-surface dark:bg-surface-hover" : "bg-background group-hover/topic:bg-surface-hover dark:group-hover/topic:bg-surface dark:hover:bg-surface-hover"}`}
            />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            side="bottom"
            align="end"
            className="min-w-[180px]"
            {...rename.menuContentProps}
          >
            {chat.archived || chat.owner ? null : (
              <DropdownMenuItem onSelect={() => void togglePin()}>
                {pinned ? (
                  <PinOff className="h-3.5 w-3.5 shrink-0" aria-hidden />
                ) : (
                  <Pin className="h-3.5 w-3.5 shrink-0" aria-hidden />
                )}
                {pinned ? t("recentChats.unpin") : t("recentChats.pin")}
              </DropdownMenuItem>
            )}
            {pinned ? (
              <>
                <DropdownMenuItem disabled={firstPin} onSelect={() => void move("up")}>
                  <ArrowUp className="h-3.5 w-3.5 shrink-0" aria-hidden />
                  {t("recentChats.moveUp")}
                </DropdownMenuItem>
                <DropdownMenuItem disabled={lastPin} onSelect={() => void move("down")}>
                  <ArrowDown className="h-3.5 w-3.5 shrink-0" aria-hidden />
                  {t("recentChats.moveDown")}
                </DropdownMenuItem>
              </>
            ) : null}
            {/* An app main chat keeps its app's name, a chat on a connection its
              platform's, and an archived one its own until it is unarchived. */}
            {chat.archived || chat.appMain || connection ? null : (
              <DropdownMenuItem onSelect={() => rename.start(chat.id, ownName)}>
                <Pencil className="h-3.5 w-3.5 shrink-0" aria-hidden />
                {t("recentChats.rename")}
              </DropdownMenuItem>
            )}
            {/* An app main chat stays, as the main chat does, and a chat on a
              connection stays while its platform has it. */}
            {chat.appMain || connection ? null : chat.archived ? (
              <DropdownMenuItem onSelect={() => void archiving.unarchive()}>
                <ArchiveRestore className="h-3.5 w-3.5 shrink-0" aria-hidden />
                {t("recentChats.unarchive")}
              </DropdownMenuItem>
            ) : (
              <DropdownMenuItem onSelect={() => void archiving.archive()}>
                <Archive className="h-3.5 w-3.5 shrink-0" aria-hidden />
                {t("recentChats.archive")}
              </DropdownMenuItem>
            )}
            {chat.appMain || connection ? null : (
              <DropdownMenuItem variant="destructive" onSelect={() => setConfirmDelete(true)}>
                <Trash2 className="h-3.5 w-3.5 shrink-0" aria-hidden />
                {t("recentChats.delete")}
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
      {rename.editingId === null ? null : (
        // Over the name, from where it starts to the row's end, the menu button included.
        <input
          {...rename.inputProps}
          type="text"
          aria-label={t("recentChats.renameLabel")}
          className="absolute right-1 left-[calc(var(--row-link-px)+1rem+var(--row-icon-gap)-0.25rem)] z-10 h-[var(--control-h-sm)] rounded-4 border border-foreground/20 bg-background px-1 text-ui text-foreground outline-none outline-1 outline-offset-0 outline-transparent focus-visible:outline-solid focus-visible:outline-ring/50"
        />
      )}
      <TopicChatDeleteDialog
        open={confirmDelete}
        chatId={chat.id}
        name={nameWithOwner}
        archived={chat.archived === true}
        onCancel={() => setConfirmDelete(false)}
        onConfirm={(stopWork) => {
          setConfirmDelete(false);
          void retire("delete", stopWork);
        }}
      />
      {archiving.dialog}
    </div>
  );
}

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { MessagesSquare, Pin, PinOff, Settings2 } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import type { ConciergeChatConnection } from "@rome/api-types/concierge";
import { ServiceMark } from "@/components/brand-icons/connector-icon";
import type { AgentIdentity } from "@/components/chat/chat-view";
import { ModelSelectorMenu } from "@/components/chat/composer/ModelSelectorMenu";
import { ReadOnlySessionChat, useLiveSessionTurn } from "@/components/chat/ReadOnlySessionChat";
import { SlotContent, SlotOutlet } from "@/components/slot";
import { useSignedInProviders } from "@/hooks/use-default-provider";
import {
  markConciergeChatReadInCache,
  useConciergeName,
  useRefreshTopicChats,
} from "@/hooks/use-concierge";
import {
  getSession,
  listSessionMessages,
  markSessionRead,
  pinSession,
  updateSessionModel,
} from "@/lib/chat-api";
import { DEFAULT_LARGE_MODEL_SELECTION } from "@/lib/chat-constants";
import type { ChatMessage } from "@/lib/chat-types";
import { connectionPlace, platformName } from "@/lib/connection-chat";
import { emitSessionsChanged } from "@/lib/session-events";
import { cn } from "@/lib/utils";
import { ChatHeaderActions, type HeaderMenu } from "./ChatHeaderActions";
import { ChatSettingsDialog } from "./ChatSettingsDialog";
import {
  CONCIERGE_LEADING_SLOT,
  CONCIERGE_TITLEBAR_SLOT,
  FLOATING_SURFACE,
} from "./ConciergeHeaderStatus";
import { useTaskList } from "./TaskListPane";

/**
 * How often an open chat on a connection reads itself again: its people
 * speak on their platform, which tells the dashboard nothing.
 */
const REREAD_MS = 15_000;

/** The chat's read, shared by its header and its messages. */
const connectionChatKey = (chatId: string) => ["connection-chat", chatId] as const;

/**
 * A chat on a connection the Concierge answers, as the dashboard shows it
 * (docs/domains/chats.md#chat-on-a-connection): its messages and its tasks,
 * read only, its settings, its model and its pin for the owner who keeps
 * them, and no composer, since its people speak on their platform. Nothing
 * here sends anything there.
 */
export function ConnectionChat({
  chatId,
  connection: listed,
  navbarSlot,
}: {
  chatId: string;
  /** Where it is, as the chat list read it, until the chat's own read arrives. */
  connection?: ConciergeChatConnection;
  /** The slot to draw the chat's bar into, as `Chat`'s. */
  navbarSlot?: string;
}) {
  const { t } = useTranslation("chat");
  const queryClient = useQueryClient();
  const refreshTopics = useRefreshTopicChats();
  const conciergeName = useConciergeName();
  const signedIn = useSignedInProviders();
  const session = useQuery({
    queryKey: connectionChatKey(chatId),
    queryFn: () => getSession(chatId),
    refetchInterval: REREAD_MS,
    refetchIntervalInBackground: false,
  });
  const chat = session.data ?? null;
  const connection = chat?.connection ?? listed;
  const owns = chat?.canChangeSettings === true;
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const taskList = useTaskList(chatId);

  const reloadMessages = useCallback(async () => {
    const read = await listSessionMessages(chatId);
    if (read) setMessages(read);
  }, [chatId]);

  // Read again whenever the chat moved: a message said on its platform, or a
  // turn of its Concierge. The owner's read marks it read.
  const activityAt = chat?.activityAt;
  useEffect(() => {
    if (activityAt === undefined) return;
    let cancelled = false;
    reloadMessages().catch((err: unknown) => {
      if (!cancelled) setError(err instanceof Error ? err.message : t("connectionChat.loadFailed"));
    });
    if (owns) {
      void markSessionRead(chatId)
        .then(() => markConciergeChatReadInCache(queryClient, chatId))
        .catch(() => {});
    }
    return () => {
      cancelled = true;
    };
  }, [activityAt, chatId, owns, queryClient, reloadMessages, t]);

  const liveTurn = useLiveSessionTurn(chatId, chat !== null, reloadMessages, setError);

  const identity = useMemo<AgentIdentity>(
    () => ({ name: conciergeName, iconUrl: null }),
    [conciergeName],
  );

  const pinned = Boolean(chat?.pinnedAt);
  const togglePin = async () => {
    try {
      await pinSession(chatId, !pinned);
    } catch {
      toast.error(t("recentChats.pinFailed", { ns: "common" }));
    }
    void session.refetch();
    refreshTopics();
    emitSessionsChanged();
  };
  const pickModel = (next: string) => {
    updateSessionModel(chatId, next).then(
      (saved) => queryClient.setQueryData(connectionChatKey(chatId), { ...chat, ...saved }),
      () => toast.error(t("modelSelector.saveFailed")),
    );
  };

  const menu: HeaderMenu = {
    sections: [
      [
        {
          key: "settings",
          icon: <Settings2 aria-hidden />,
          label: t("recentChats.topicSettings", { ns: "common" }),
          run: () => setSettingsOpen(true),
        },
        ...(owns
          ? [
              {
                key: "pin",
                icon: pinned ? <PinOff aria-hidden /> : <Pin aria-hidden />,
                label: pinned
                  ? t("recentChats.unpin", { ns: "common" })
                  : t("recentChats.pin", { ns: "common" }),
                run: () => void togglePin(),
              },
            ]
          : []),
      ],
    ],
  };

  const name = chat?.name ?? "";
  const platform = platformName(connection?.platform);
  const title = (
    <div className="flex min-w-0 items-center gap-2" data-connection-chat-title>
      <ServiceMark
        iconUrl={connection?.iconUrl}
        iconDarkUrl={connection?.iconDarkUrl}
        className="size-5 rounded-4"
        fallback={<MessagesSquare aria-hidden className="size-5 shrink-0 text-subtle-foreground" />}
      />
      <div className="flex min-w-0 flex-col">
        <span className="truncate text-ui font-medium text-foreground">{name}</span>
        {connection ? (
          <span className="truncate text-aux text-subtle-foreground">
            {connection.reachable
              ? connectionPlace(connection)
              : t("connectionChat.unreachable", {
                  platform: platform || t("connectionChat.platform"),
                })}
          </span>
        ) : null}
      </div>
    </div>
  );
  const actions: ReactNode = (
    <>
      {owns ? (
        <ModelSelectorMenu
          open={modelMenuOpen}
          onOpenChange={setModelMenuOpen}
          value={chat?.largeModelSelection ?? DEFAULT_LARGE_MODEL_SELECTION}
          onChange={pickModel}
          disabled={false}
          signedIn={signedIn}
        />
      ) : null}
      <ChatHeaderActions
        floating={!navbarSlot}
        tasks={{ needsYou: false, open: () => taskList.open() }}
        menu={menu}
      />
    </>
  );

  const header = navbarSlot ? (
    // In the Mac app's title bar the buttons go into the bar, and the badge
    // hangs from its middle, as every chat's does.
    <>
      <SlotContent name={navbarSlot}>
        <div className="min-w-0 flex-1" />
        {actions}
      </SlotContent>
      <SlotContent name={CONCIERGE_TITLEBAR_SLOT}>
        <div className={cn("flex min-w-0 items-center rounded-full px-3 py-1", FLOATING_SURFACE)}>
          {title}
        </div>
      </SlotContent>
    </>
  ) : (
    // As every chat's header: the chat's badge in the middle, the phone's
    // drawer button on the left and the chat's buttons on the right.
    <div
      data-connection-chat-header
      className="grid shrink-0 grid-cols-[1fr_minmax(0,max-content)_1fr] items-center gap-x-2 px-2 pt-2 max-md:pt-[calc(var(--rome-safe-area-top)+0.5rem)] md:px-3 md:pt-[var(--control-header-pt)]"
    >
      <SlotOutlet
        name={CONCIERGE_LEADING_SLOT}
        className="col-start-1 row-start-1 flex items-center gap-1 justify-self-start md:hidden"
      />
      <div
        className={cn(
          "col-start-2 row-start-1 flex min-w-0 items-center rounded-full px-3 py-1",
          FLOATING_SURFACE,
        )}
      >
        {title}
      </div>
      <div className="col-start-3 row-start-1 flex items-center gap-1 justify-self-end">
        {actions}
      </div>
    </div>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-connection-chat={chatId}>
      {header}
      {error ? (
        <div className="m-3 rounded-12 border border-destructive/30 bg-destructive/10 px-3 py-2 text-ui text-destructive">
          {error}
        </div>
      ) : null}
      <ReadOnlySessionChat
        sessionId={chatId}
        identity={identity}
        messages={messages}
        liveTurn={liveTurn}
      />
      {/* Its people speak on their platform: the dashboard has no composer. */}
      <p
        data-connection-chat-note
        className="shrink-0 border-t border-border px-4 py-3 pb-safe text-center text-aux text-subtle-foreground"
      >
        {connection?.reachable === false
          ? t("connectionChat.readOnlyUnreachable")
          : t("connectionChat.readOnly", { platform: platform || t("connectionChat.platform") })}
      </p>
      <ChatSettingsDialog
        open={settingsOpen}
        chatId={chatId}
        {...(connection?.platform ? { connectionPlatform: connection.platform } : {})}
        onClose={() => {
          setSettingsOpen(false);
          refreshTopics();
        }}
      />
      {taskList.sheet}
    </div>
  );
}

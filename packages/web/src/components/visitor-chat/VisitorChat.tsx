import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  AppWindow,
  ChevronLeft,
  ExternalLink,
  LogIn,
  PanelRightClose,
  PanelRightOpen,
} from "lucide-react";
import { toast } from "sonner";
import { buildChatView, buildRows, type AgentIdentity } from "@/components/chat/chat-view";
import { DraftGreeting } from "@/components/chat/ChatEmptyState";
import { ChatEdgeBlur } from "@/components/chat/ChatEdgeBlur";
import { MessageList, type BlockActions } from "@/components/chat/MessageList";
import { ConciergeComposer } from "@/components/chat/composer/ConciergeComposer";
import { PublicTaskChatContext } from "@/components/chat/entries/TaskChatCard";
import {
  type WidgetHost,
  WidgetHostContext,
} from "@/components/chat/entries/widget-ui/turn-fields";
import { MessageActionsProvider } from "@/components/chat/message-actions";
import {
  ConciergeHeaderStatus,
  FLOATING_SURFACE,
} from "@/components/concierge/ConciergeHeaderStatus";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { TooltipProvider } from "@/components/ui/tooltip";
import { EMPTY_LIVE_TEXT } from "@/hooks/live-text";
import type { ChatMessage } from "@/lib/chat-types";
import { randomUUID } from "@/lib/random-uuid";
import { cn } from "@/lib/utils";
import { beginVisitorLogin } from "@/lib/visitor-login";
import { visitorWidgetEventPath } from "@/lib/visitor-chat-api";
import { useVisitorChat } from "./use-visitor-chat";

const NO_OP = () => {};

const COMPOSER_BOX =
  "rounded-16 border border-border bg-surface/95 p-2 shadow-10 backdrop-blur-md supports-[backdrop-filter]:bg-surface/80";

function AppIcon({ iconUrl, className }: { iconUrl: string | null; className: string }) {
  return iconUrl ? (
    <img src={iconUrl} alt="" aria-hidden className={cn("object-cover", className)} />
  ) : (
    <AppWindow aria-hidden className="size-5 text-foreground/80" />
  );
}

/**
 * Where a visitor who is not signed in finds the composer: the way to sign
 * in, which comes back to this chat.
 */
function SignInInstead({ appId }: { appId: string }) {
  const { t } = useTranslation("apps");
  const [starting, setStarting] = useState(false);
  async function start() {
    setStarting(true);
    const result = await beginVisitorLogin(appId);
    if (!result.ok) {
      toast.error(
        result.reason === "network" ? t("accessGate.networkFailed") : t("accessGate.startFailed"),
      );
      setStarting(false);
    }
  }
  return (
    <Button
      type="button"
      size="lg"
      className="w-full rounded-16"
      disabled={starting}
      onClick={() => void start()}
    >
      <LogIn data-icon="inline-start" aria-hidden />
      {starting ? t("accessGate.signingIn") : t("accessGate.signIn")}
    </Button>
  );
}

/** The chat's column: its header, its messages or blank page, and the composer. */
function VisitorChatColumn({
  appId,
  appName,
  iconUrl,
  signedIn,
  paneOpen,
  onOpenPane,
  onClose,
}: {
  appId: string;
  appName: string;
  iconUrl: string | null;
  signedIn: boolean;
  paneOpen: boolean;
  onOpenPane: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation(["chat", "apps", "common"]);
  const chat = useVisitorChat(appId, signedIn);
  const identity = useMemo<AgentIdentity>(() => ({ name: appName, iconUrl }), [appName, iconUrl]);
  const mainSessionId = chat.chatId ?? "";
  const view = useMemo(() => {
    const bySession = new Map<string, ChatMessage[]>([[mainSessionId, chat.messages ?? []]]);
    return buildChatView(bySession, mainSessionId, identity);
  }, [chat.messages, mainSessionId, identity]);
  const rows = useMemo(
    () =>
      buildRows(view.displayMessages, view.identityBySession, identity, {
        runningTurnId: chat.runningTurnId,
        isStreaming: chat.runningTurnId !== null,
      }),
    [view, chat.runningTurnId, identity],
  );
  // The agent's question cards take the visitor's answer, as in a member's
  // chat. An app's own cards show as their text, so none asks for more.
  const { answer } = chat;
  const actions = useMemo<BlockActions>(
    () => ({
      onApprovalResolved: NO_OP,
      onSubmitAppComponent: (_sessionId, toolUseId, output) =>
        answer(toolUseId, output, window.location.pathname),
      onDismissAppComponent: (_sessionId, toolUseId) =>
        answer(toolUseId, { dismissed: true }, window.location.pathname),
      interactionResults: view.interactionResults,
    }),
    [answer, view.interactionResults],
  );
  // Nothing shows until the chat is read, so a chat with messages never
  // flashes its blank page first.
  const loading = signedIn && chat.messages === null && !chat.failed;
  const blank = !signedIn || (chat.messages ?? []).length === 0;

  // The newest message stays in sight.
  const scrollerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  }, [rows, chat.runningTurnId]);

  useEffect(() => {
    if (chat.failed) toast.error(t("apps:appChat.openFailed"));
  }, [chat.failed, t]);

  const composer = signedIn ? (
    <ConciergeComposer
      textOnly
      boxClassName={COMPOSER_BOX}
      // The draft's key, the same before and after the chat loads.
      chatId={`visitor-chat:${appId}`}
      chatName={appName}
      isStreaming={chat.runningTurnId !== null}
      onStop={chat.stop}
      onSend={async (snapshot) => {
        const text = snapshot.text.trim();
        if (!text) return;
        try {
          await chat.send(text, snapshot.inputId ?? randomUUID(), window.location.pathname);
        } catch (error) {
          toast.error(t("apps:visitorChat.sendFailed"));
          throw error;
        }
      }}
    />
  ) : (
    <SignInInstead appId={appId} />
  );

  return (
    <section className="relative flex min-w-0 flex-1 flex-col" aria-label={appName}>
      <div className="pointer-events-none absolute inset-x-0 top-0 z-20 grid grid-cols-[1fr_minmax(0,max-content)_1fr] items-center gap-x-2 px-2 pt-2 max-md:pt-[calc(var(--rome-safe-area-top)+0.5rem)] md:px-3 md:pt-[var(--control-header-pt)]">
        <ChatEdgeBlur edge="top" />
        <div className="pointer-events-auto col-start-1 row-start-1 justify-self-start md:hidden">
          <IconButton
            size="md"
            label={t("apps:visitorChat.back", { name: appName })}
            icon={<ChevronLeft />}
            onClick={onClose}
            className={cn("rounded-full", FLOATING_SURFACE)}
          />
        </div>
        <ConciergeHeaderStatus
          name={appName}
          showsActivity={false}
          avatar={<AppIcon iconUrl={iconUrl} className="size-8.5 rounded-full" />}
        />
        <div className="pointer-events-auto col-start-3 row-start-1 flex items-center gap-1 justify-self-end">
          {paneOpen ? null : (
            <IconButton
              size="md"
              label={t("common:chat.expandTools")}
              aria-expanded={false}
              icon={<PanelRightOpen />}
              onClick={onOpenPane}
              className={cn("rounded-full", FLOATING_SURFACE)}
            />
          )}
        </div>
      </div>
      {/* The blank page centres its greeting and the box together: the
          greeting ends the top half, the box starts the bottom half. The box
          stays where it is in the tree, so the first message keeps it
          mounted and focused. */}
      <div
        ref={scrollerRef}
        className={cn("min-h-0 flex-1 overflow-y-auto", blank && "flex flex-col justify-end")}
      >
        {loading ? null : blank ? (
          <div className="mx-auto w-full max-w-3xl px-6 pt-24 pb-8">
            <DraftGreeting
              name=""
              headline={t("chat:empty.appMainHeadline", { name: appName })}
              iconUrl={iconUrl}
            />
          </div>
        ) : (
          <div className="pt-24">
            <MessageList
              variant="concierge"
              rows={rows}
              live={{
                isStreaming: chat.runningTurnId !== null,
                runningTurnId: chat.runningTurnId,
                // The dots follow the server's `message_writing`, and show
                // while a turn runs until its first one arrives.
                writing:
                  chat.writing ??
                  (chat.runningTurnId
                    ? {
                        sessionId: mainSessionId,
                        turnId: chat.runningTurnId,
                        mode: "exact",
                        writing: true,
                      }
                    : null),
                snapshot: null,
                textStore: EMPTY_LIVE_TEXT,
                identity,
              }}
              contentRef={NO_OP}
              onOpenLiveTrace={NO_OP}
              onOpenStoredTrace={NO_OP}
              actions={actions}
            />
          </div>
        )}
      </div>
      <div
        className={cn(
          "px-3 pt-2 pb-[max(var(--rome-safe-area-bottom),0.75rem)] md:px-6",
          blank && "flex-1 px-6",
        )}
      >
        <div className={cn("mx-auto", blank ? "max-w-3xl" : "max-w-5xl")}>
          {loading ? null : composer}
        </div>
      </div>
    </section>
  );
}

/**
 * The page of a shared app for its visitor (docs/domains/chats.md#visitor-chat):
 * the app alone with its chat button, or the visitor's chat with the app in
 * the side pane, as a member's app main chat shows it, without the chat list.
 * The app stays mounted as the chat opens and closes. On a phone the pane
 * covers the chat while it is open.
 */
export function VisitorChatPage({
  appId,
  appName,
  iconUrl,
  signedIn,
  chatOpen,
  onCloseChat,
  app,
  chatButton,
}: {
  appId: string;
  appName: string;
  iconUrl: string | null;
  /** A visitor is signed in; else the composer's place offers the sign-in. */
  signedIn: boolean;
  chatOpen: boolean;
  onCloseChat: () => void;
  /** The app, which this page keeps mounted. */
  app: ReactNode;
  /** The button that opens the chat, shown over the app alone. */
  chatButton: ReactNode;
}) {
  const { t } = useTranslation(["apps", "common"]);
  // The agent's question cards answer through the visitor chat's own door,
  // with the page of the app the visitor has open, as a message they send does.
  const widgetHost = useMemo<WidgetHost>(
    () => ({
      turnFields: () => ({ workspace: { apps: [{ appId, url: window.location.pathname }] } }),
      eventPath: visitorWidgetEventPath(appId),
    }),
    [appId],
  );
  const [paneOpen, setPaneOpen] = useState(
    () => typeof window === "undefined" || window.matchMedia("(min-width: 768px)").matches,
  );
  return (
    <TooltipProvider delayDuration={150}>
      <PublicTaskChatContext.Provider value>
        <MessageActionsProvider value={false}>
          <WidgetHostContext.Provider value={widgetHost}>
            <main
              className={cn(
                "bg-app-canvas",
                chatOpen
                  ? "flex h-[var(--rome-viewport-height)] overflow-hidden"
                  : "min-h-dvh pb-safe pt-safe",
              )}
            >
              {chatOpen ? (
                <VisitorChatColumn
                  appId={appId}
                  appName={appName}
                  iconUrl={iconUrl}
                  signedIn={signedIn}
                  paneOpen={paneOpen}
                  onOpenPane={() => setPaneOpen(true)}
                  onClose={onCloseChat}
                />
              ) : null}
              <aside
                aria-label={chatOpen ? appName : undefined}
                className={cn(
                  chatOpen &&
                    "flex min-h-0 flex-col bg-surface max-md:fixed max-md:inset-0 max-md:z-30 max-md:pt-safe md:basis-[44%] md:border-l md:border-border",
                  chatOpen && !paneOpen && "hidden",
                )}
              >
                {chatOpen ? (
                  <div className="flex h-12 shrink-0 items-center gap-1 px-2">
                    <span className="flex h-9 min-w-0 items-center gap-1 rounded-12 bg-surface-muted px-2 text-ui text-foreground">
                      <span aria-hidden className="flex size-3.5 shrink-0 items-center">
                        <AppIcon iconUrl={iconUrl} className="size-3.5 rounded-4" />
                      </span>
                      <span className="truncate">{appName}</span>
                    </span>
                    <span className="flex-1" />
                    <IconButton
                      size="sm"
                      label={t("apps:visitorChat.appOnly", { name: appName })}
                      icon={<ExternalLink />}
                      onClick={onCloseChat}
                    />
                    <IconButton
                      size="sm"
                      label={t("common:chat.collapseTools")}
                      aria-expanded={true}
                      icon={<PanelRightClose />}
                      onClick={() => setPaneOpen(false)}
                    />
                  </div>
                ) : null}
                <div className={cn(chatOpen && "min-h-0 flex-1 overflow-y-auto")}>{app}</div>
              </aside>
              {chatOpen ? null : chatButton}
            </main>
          </WidgetHostContext.Provider>
        </MessageActionsProvider>
      </PublicTaskChatContext.Provider>
    </TooltipProvider>
  );
}

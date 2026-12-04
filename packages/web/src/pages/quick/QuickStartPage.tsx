import { isImeCompositionEvent, shouldSubmitOnEnter } from "@rome-os/ui/keyboard-submit";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowUp, ChevronDown, Hash } from "lucide-react";
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import { RomeLogo } from "@/components/logo";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { useChatSessions } from "@/hooks/use-chat-sessions";
import {
  ensureConciergeChat,
  refreshTopicChats,
  useConciergeChat,
  useConciergeChats,
  useConciergeName,
} from "@/hooks/use-concierge";
import { postSessionTurn } from "@/lib/chat-api";
import { chatKind, chatPath } from "@/lib/chat-session";
import { desktopQuickStart } from "@/lib/electron-shell";
import { cn } from "@/lib/utils";
import { topicChatRows } from "@/shell/ConciergeEntry";

/** Where the message goes: the main chat, or one topic chat. */
type Target = { main: true } | { main: false; id: string; name: string };

const MAIN: Target = { main: true };
/** How tall the message grows before it scrolls, in pixels. */
const TEXT_MAX_HEIGHT = 168;

/**
 * The Mac app's quick start box: one message to the Concierge, to the main
 * chat unless a topic chat is picked, then the app opens that chat. The box
 * is a floating panel the size of this page; each time it opens it starts
 * on the main chat again and keeps the text not yet sent. Outside the Mac
 * app the page works too, and opens the chat itself.
 */
export default function QuickStartPage() {
  const { t } = useTranslation(["common", "chat"]);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const box = desktopQuickStart();
  const conciergeName = useConciergeName();
  const { chatId: mainChatId, failed: mainChatFailed } = useConciergeChat();
  const conciergeChats = useConciergeChats();
  const { sessions } = useChatSessions("active", "mine");
  const topics = useMemo(
    () =>
      topicChatRows(
        "active",
        conciergeChats.filter((chat) => !chat.main),
        (sessions ?? []).filter((s) => chatKind(s, mainChatId) === "topic"),
      ),
    [conciergeChats, sessions, mainChatId],
  );

  const [text, setText] = useState("");
  const [target, setTarget] = useState<Target>(MAIN);
  const [picking, setPicking] = useState(false);
  const [filter, setFilter] = useState("");
  const [highlight, setHighlight] = useState(0);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const filterRef = useRef<HTMLInputElement>(null);

  const choices = useMemo<Target[]>(() => {
    const query = filter.trim().toLowerCase();
    const matching = topics
      .filter((topic) => !query || topic.name.toLowerCase().includes(query))
      .map((topic): Target => ({ main: false, id: topic.id, name: topic.name }));
    return query ? matching : [MAIN, ...matching];
  }, [topics, filter]);

  // The box takes this page's height, so the list grows it and closing the
  // list shrinks it back.
  useEffect(() => {
    const root = rootRef.current;
    if (!box || !root) return;
    const report = () => box.resize(Math.ceil(root.getBoundingClientRect().height));
    report();
    const observer = new ResizeObserver(report);
    observer.observe(root);
    return () => observer.disconnect();
  }, [box]);

  // Each opening starts on the main chat, with the lists read again.
  useEffect(() => {
    const opened = () => {
      setTarget(MAIN);
      setPicking(false);
      setError(null);
      void refreshTopicChats(queryClient);
      textRef.current?.focus();
    };
    window.addEventListener("focus", opened);
    textRef.current?.focus();
    return () => window.removeEventListener("focus", opened);
  }, [queryClient]);

  useEffect(() => {
    const field = textRef.current;
    if (!field) return;
    field.style.height = "auto";
    field.style.height = `${Math.min(field.scrollHeight, TEXT_MAX_HEIGHT)}px`;
  }, [text]);

  const closePicker = useCallback(() => {
    setPicking(false);
    setFilter("");
    textRef.current?.focus();
  }, []);

  const openPicker = () => {
    setFilter("");
    setHighlight(0);
    setPicking(true);
  };

  // The list takes the keyboard while it is open, for filtering and picking.
  useEffect(() => {
    if (picking) filterRef.current?.focus();
  }, [picking]);

  const pick = (choice: Target | undefined) => {
    if (choice) setTarget(choice);
    closePicker();
  };

  const send = async () => {
    const message = text.trim();
    if (!message || sending) return;
    setSending(true);
    setError(null);
    try {
      const chatId = target.main
        ? (mainChatId ?? (await ensureConciergeChat(queryClient)))
        : target.id;
      // The same fields the chat's own message box sends for text alone.
      const body = new FormData();
      body.set("text", message);
      body.set("priority", "now");
      const result = await postSessionTurn(chatId, body);
      if (!result.ok) {
        setError(result.message || t("quickStart.failed"));
        return;
      }
      setText("");
      if (box) box.sent(target.main ? undefined : chatId);
      else navigate(chatPath(chatId, target.main ? chatId : mainChatId));
    } catch {
      setError(t(target.main ? "quickStart.mainChatUnavailable" : "quickStart.failed"));
    } finally {
      setSending(false);
    }
  };

  const handleTextKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeCompositionEvent(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      box?.close();
      return;
    }
    if (event.key === "Tab" && !event.shiftKey) {
      event.preventDefault();
      openPicker();
      return;
    }
    if (shouldSubmitOnEnter(event, { enterSends: true })) {
      event.preventDefault();
      void send();
    }
  };

  const handleFilterKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeCompositionEvent(event)) return;
    if (event.key === "Escape" || event.key === "Tab") {
      event.preventDefault();
      closePicker();
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      setHighlight((index) => Math.min(index + 1, choices.length - 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setHighlight((index) => Math.max(index - 1, 0));
    } else if (event.key === "Enter") {
      event.preventDefault();
      pick(choices[highlight]);
    }
  };

  const mainChatName = t("recentChats.mainChat");
  const targetName = target.main ? mainChatName : target.name;
  const placeholder = target.main
    ? t("quickStart.placeholder", { name: conciergeName })
    : t("chat:concierge.placeholderIn", { name: target.name });

  return (
    // The box is the page: fixed, so it never scrolls while the box catches up
    // with its height, and with no scrollbar track kept beside it.
    <div
      ref={rootRef}
      data-fills-viewport
      className="fixed inset-x-0 top-0 flex flex-col bg-background text-foreground"
    >
      <div className="flex flex-col gap-2 p-3">
        <textarea
          ref={textRef}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={handleTextKeyDown}
          placeholder={placeholder}
          aria-label={placeholder}
          rows={1}
          className="block w-full resize-none border-0 bg-transparent px-1 text-composer text-foreground placeholder:text-subtle-foreground focus:outline-none focus:ring-0"
          style={{ maxHeight: TEXT_MAX_HEIGHT }}
        />
        <div className="flex items-center justify-between gap-2">
          <Button
            size="sm"
            variant="ghost"
            className="min-w-0 text-muted-foreground"
            aria-expanded={picking}
            aria-label={`${t("quickStart.chooseChat")} ${targetName}`}
            onClick={() => (picking ? closePicker() : openPicker())}
          >
            {target.main ? (
              <RomeLogo className="size-3.5 shrink-0" aria-hidden />
            ) : (
              <Hash aria-hidden className="shrink-0" />
            )}
            <span className="truncate">{targetName}</span>
            <ChevronDown aria-hidden className="shrink-0" />
          </Button>
          <IconButton
            size="sm"
            label={t("quickStart.send")}
            icon={<ArrowUp />}
            className="bg-primary text-primary-foreground hover:bg-primary/80 disabled:opacity-40"
            disabled={!text.trim() || sending}
            onClick={() => void send()}
          />
        </div>
        {error ? <p className="px-1 text-aux text-destructive">{error}</p> : null}
      </div>
      {picking ? (
        <div className="flex flex-col gap-1 border-t border-border p-2">
          <input
            ref={filterRef}
            value={filter}
            onChange={(event) => {
              setFilter(event.target.value);
              setHighlight(0);
            }}
            onKeyDown={handleFilterKeyDown}
            placeholder={t("quickStart.findTopic")}
            aria-label={t("quickStart.findTopic")}
            aria-controls="quick-start-chats"
            className="w-full bg-transparent px-2 py-1 text-ui text-foreground placeholder:text-subtle-foreground focus:outline-none"
          />
          <div id="quick-start-chats" role="listbox" className="max-h-72 overflow-y-auto">
            {choices.length === 0 ? (
              <p className="px-2 py-1 text-ui text-muted-foreground">{t("quickStart.noTopic")}</p>
            ) : (
              choices.map((choice, index) => {
                const id = choice.main ? "main" : choice.id;
                const selected = choice.main ? target.main : !target.main && target.id === id;
                return (
                  <button
                    key={id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    onMouseEnter={() => setHighlight(index)}
                    onClick={() => pick(choice)}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-8 px-2 py-1 text-left text-ui text-foreground",
                      index === highlight && "bg-surface-hover",
                    )}
                  >
                    {choice.main ? (
                      <RomeLogo className="size-4 shrink-0 text-subtle-foreground" aria-hidden />
                    ) : (
                      <Hash aria-hidden className="size-4 shrink-0 text-subtle-foreground" />
                    )}
                    <span className="truncate">{choice.main ? mainChatName : choice.name}</span>
                  </button>
                );
              })
            )}
          </div>
        </div>
      ) : null}
      {mainChatFailed && target.main ? (
        <p className="px-4 pb-3 text-aux text-destructive">{t("quickStart.mainChatUnavailable")}</p>
      ) : null}
    </div>
  );
}

import { ArrowUp, Check, ChevronDown, Minimize2, MessageCircle, Plus } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useLocation, useNavigate } from "react-router-dom";
import { isImeCompositionEvent, shouldSubmitOnEnter } from "@rome-os/ui/keyboard-submit";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { IconButton } from "@/components/ui/icon-button";
import { useCoarsePointer } from "@/hooks/use-coarse-pointer";
import { useConciergeChats, useConciergeName } from "@/hooks/use-concierge";
import { appChatsOf, appChatTarget } from "@/lib/app-chat";
import { readStored, writeStored } from "@/lib/stored-preference";
import { cn } from "@/lib/utils";

const MINIMIZED_KEY = (appId: string) => `rome-app-chat-dock-minimized:${appId}`;

/** The relative time a chat's row in the picker shows. */
function useActivityLabel(): (iso: string | undefined) => string {
  const { i18n } = useTranslation();
  return (iso) => {
    if (!iso) return "";
    const at = new Date(iso);
    if (Number.isNaN(at.getTime())) return "";
    const sameDay = at.toDateString() === new Date().toDateString();
    return new Intl.DateTimeFormat(
      i18n.language,
      sameDay ? { hour: "numeric", minute: "2-digit" } : { month: "short", day: "numeric" },
    ).format(at);
  };
}

/**
 * The message box over an app's own page (`/apps/:appId`): what is typed goes
 * to the app's app chat (docs/domains/chats.md#app-chat), the latest one
 * unless another or a new one is picked, and the chat opens with the app
 * beside it. It folds into a ball beside the app actions button, and each app
 * keeps whether it is folded.
 */
export function AppChatDock({ appId }: { appId: string }) {
  const { t } = useTranslation("apps");
  const navigate = useNavigate();
  const location = useLocation();
  const coarsePointer = useCoarsePointer();
  const conciergeName = useConciergeName();
  const chats = appChatsOf(useConciergeChats(), appId);
  const activityLabel = useActivityLabel();
  const [minimized, setMinimized] = useState(() => readStored(MINIMIZED_KEY(appId)) === "true");
  // The picked chat: null is a new one; undefined follows the latest.
  const [picked, setPicked] = useState<string | null | undefined>(undefined);
  const [text, setText] = useState("");
  const target =
    picked === undefined
      ? (chats[0]?.id ?? null)
      : picked && chats.some((chat) => chat.id === picked)
        ? picked
        : null;
  const targetName =
    target === null
      ? t("appChat.newChat")
      : chats.find((chat) => chat.id === target)?.name || t("appChat.untitled");

  const minimize = (next: boolean) => {
    setMinimized(next);
    writeStored(MINIMIZED_KEY(appId), next ? "true" : null);
  };
  const send = () => {
    const message = text.trim();
    if (!message) return;
    // The page it was typed on goes with it, as its chat opens the app there.
    const where = appChatTarget(appId, target, message, location.pathname + location.search);
    navigate(where.to, { state: where.state });
  };

  if (minimized) {
    // Left of the app actions button, at its height.
    return (
      <button
        type="button"
        aria-label={t("appChat.expand", { name: conciergeName })}
        title={t("appChat.expand", { name: conciergeName })}
        data-app-chat-ball
        onClick={() => minimize(false)}
        className={cn(
          "fixed bottom-[max(var(--rome-safe-area-bottom),1rem)] right-[4.25rem] z-40 flex h-10 w-10 items-center justify-center rounded-full bg-surface text-foreground shadow-4 ring-1 ring-border",
          "pointer-coarse:right-[4.75rem] pointer-coarse:h-12 pointer-coarse:w-12",
        )}
      >
        <MessageCircle aria-hidden className="size-5" />
      </button>
    );
  }

  return (
    // Sticky at the bottom of the page's column, so it floats over the app
    // while it scrolls and leaves the app's last content clear at the end.
    // The right inset keeps it off the app actions button.
    <div
      data-app-chat-dock
      className="pointer-events-none sticky bottom-0 z-30 mt-auto flex justify-center pb-[max(var(--rome-safe-area-bottom),1rem)] pl-4 pr-16 pt-2 sm:pl-16"
    >
      <div className="pointer-events-auto relative w-full max-w-3xl rounded-16 border border-border bg-surface/95 p-2 shadow-10 backdrop-blur-md supports-[backdrop-filter]:bg-surface/80">
        <IconButton
          size="sm"
          label={t("appChat.minimize")}
          icon={<Minimize2 aria-hidden />}
          className="absolute right-2 top-2 text-muted-foreground hover:text-foreground"
          onClick={() => minimize(true)}
        />
        <textarea
          value={text}
          rows={1}
          aria-label={t("appChat.placeholder", { name: conciergeName })}
          placeholder={t("appChat.placeholder", { name: conciergeName })}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (isImeCompositionEvent(event)) return;
            if (shouldSubmitOnEnter(event, { enterSends: !coarsePointer })) {
              event.preventDefault();
              send();
            }
          }}
          className="block max-h-40 min-h-10 w-full resize-none bg-transparent py-2 pl-2 pr-10 text-ui text-foreground outline-none placeholder:text-subtle-foreground field-sizing-content"
        />
        <div className="flex items-center gap-1">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-app-chat-target
                aria-label={t("appChat.chooseChat", { name: targetName })}
                className="min-w-0 max-w-80 gap-1 text-ui text-muted-foreground"
              >
                {target === null ? <Plus aria-hidden /> : <MessageCircle aria-hidden />}
                <span className="truncate">{targetName}</span>
                <ChevronDown aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent side="top" align="start" className="w-72">
              <DropdownMenuItem onSelect={() => setPicked(null)}>
                <Plus aria-hidden />
                <span className="flex-1">{t("appChat.newChat")}</span>
                {target === null ? <Check aria-hidden className="text-primary" /> : null}
              </DropdownMenuItem>
              {chats.length > 0 ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuLabel className="text-aux text-muted-foreground">
                    {t("appChat.chats")}
                  </DropdownMenuLabel>
                  {chats.map((chat) => (
                    <DropdownMenuItem key={chat.id} onSelect={() => setPicked(chat.id)}>
                      <span className="min-w-0 flex-1 truncate">
                        {chat.name || t("appChat.untitled")}
                      </span>
                      <span className="text-aux text-subtle-foreground">
                        {activityLabel(chat.activityAt)}
                      </span>
                      {target === chat.id ? <Check aria-hidden className="text-primary" /> : null}
                    </DropdownMenuItem>
                  ))}
                </>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
          <span className="flex-1" />
          <Button
            type="button"
            size="icon-sm"
            aria-label={t("appChat.send")}
            disabled={!text.trim()}
            onClick={send}
          >
            <ArrowUp aria-hidden />
          </Button>
        </div>
      </div>
    </div>
  );
}

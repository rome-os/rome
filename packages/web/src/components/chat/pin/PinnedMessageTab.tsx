import { ChevronRight, ChevronUp, CornerUpLeft, Pin, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import ChatMarkdown from "@/components/chat/ChatMarkdown";
import { quoteLine } from "@/components/chat/reply/reply-source";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { cn } from "@/lib/utils";
import type { PinnedMessages } from "./pinned-messages";

const SURFACE =
  "rounded-16 border border-border bg-surface/95 shadow-10 backdrop-blur-md supports-[backdrop-filter]:bg-surface/80";

/**
 * The tab above a chat's message box that holds its pinned messages, next to
 * where the person types and clear of the messages. Closed, it is a small pill
 * with one pin's first line; with several pins, it says which one, and Next
 * goes round them. Pressing the line opens the whole message right above the
 * box, so the steps stay in view while the chat stays where it is; from there
 * Go to message scrolls the chat to it. × unpins the one shown. It renders
 * nothing without pins.
 */
export function PinnedMessageTab({
  pinned,
  onJump,
}: {
  pinned: PinnedMessages;
  /** Scrolls the chat to the message, loading older pages when needed. */
  onJump: (messageId: string) => void | Promise<unknown>;
}) {
  const { t } = useTranslation("chat");
  const panelId = useId();
  const { pins } = pinned;
  const [index, setIndex] = useState(() => Math.max(pins.length - 1, 0));
  const [expanded, setExpanded] = useState(false);

  // A new pin shows at once, also when it pushes out the oldest at the limit;
  // an unpin keeps the place, or the last one.
  const newest = pins.at(-1)?.pinnedAt ?? "";
  const newestRef = useRef(newest);
  useEffect(() => {
    const before = newestRef.current;
    newestRef.current = newest;
    if (newest > before) setIndex(pins.length - 1);
    else setIndex((current) => Math.min(current, Math.max(pins.length - 1, 0)));
    if (pins.length === 0) setExpanded(false);
  }, [newest, pins.length]);

  useEffect(() => {
    if (!expanded) return;
    const onKey = (event: KeyboardEvent) => {
      // Escape that already closed something else, or ended an IME
      // composition, leaves the pin open.
      if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing) {
        setExpanded(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [expanded]);

  const pin = pins[index];
  if (!pin) return null;
  const several = pins.length > 1;

  return (
    <section
      aria-label={t("pin.label")}
      data-chat-pinned-tab
      className={cn(
        "overflow-hidden",
        SURFACE,
        // Open, it is read: the bubbles behind must not tint the text.
        expanded
          ? "w-full bg-surface supports-[backdrop-filter]:bg-surface"
          : "w-fit max-w-full rounded-full md:max-w-md",
      )}
    >
      <div className={cn("flex items-center gap-0.5 pr-1", expanded ? "h-11" : "h-9")}>
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={panelId}
          onClick={() => setExpanded((current) => !current)}
          className="flex h-full min-w-0 flex-1 items-center gap-2 pl-3 pr-1 text-left text-ui outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        >
          <Pin aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          {several ? (
            <span className="shrink-0 text-aux text-muted-foreground tabular-nums">
              {t("pin.position", { index: index + 1, count: pins.length })}
            </span>
          ) : null}
          <span className="min-w-0 flex-1 truncate text-foreground">{quoteLine(pin.text)}</span>
          <ChevronUp
            aria-hidden
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
              expanded && "rotate-180",
            )}
          />
        </button>
        {several ? (
          <IconButton
            size="xs"
            label={t("pin.next")}
            icon={<ChevronRight />}
            onClick={() => setIndex((current) => (current + 1) % pins.length)}
            className="text-muted-foreground hover:text-foreground"
          />
        ) : null}
        <IconButton
          size="xs"
          label={t("pin.remove")}
          icon={<X />}
          onClick={() => pinned.unpin(pin)}
          className="text-muted-foreground hover:text-foreground"
        />
      </div>
      {expanded ? (
        <div id={panelId} className="border-t border-border">
          <div className="max-h-[40dvh] overflow-y-auto overscroll-contain px-4 py-3">
            <ChatMarkdown className="min-w-0 text-foreground" compact={false}>
              {pin.text}
            </ChatMarkdown>
          </div>
          <div className="flex items-center justify-end gap-2 border-t border-border p-2">
            <Button type="button" variant="ghost" size="sm" onClick={() => setExpanded(false)}>
              {t("pin.collapse")}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                setExpanded(false);
                void onJump(pin.messageId);
              }}
            >
              <CornerUpLeft data-icon="inline-start" />
              {t("pin.jump")}
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}

import { MessageCirclePlus } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { shouldSubmitOnEnter } from "@rome-os/ui/keyboard-submit";
import { CHAT_POPOVER_FIT } from "@/components/chat/chat-overlay";
import { Button } from "@/components/ui/button";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { Textarea } from "@/components/ui/textarea";
import { useCoarsePointer } from "@/hooks/use-coarse-pointer";
import { cn } from "@/lib/utils";
import { CommentQuotes } from "./CommentQuotes";
import type { DraftQuote, PictureQuoteSource } from "./reply-draft";

/** How long a selection made with the keyboard rests before Ask Rome offers itself. */
const SETTLE_MS = 250;

/** What a resting selection quotes, and the range Ask Rome shows above. */
export interface AskRomePick {
  quotes: DraftQuote[];
  /** The selection, which Ask Rome shows above, unless `rect` places it. */
  range?: Range;
  /**
   * Where the selection is on the page, for one the window's own ranges cannot
   * place, such as in an editor or a frame.
   */
  rect?: () => DOMRect;
  /** The picture picked, in place of a selection: Ask Rome sits on its corner. */
  picture?: PictureQuoteSource;
}

/**
 * What tells Ask Rome a selection changed besides the page's own events, such
 * as an editor's or a frame's: it calls `down` and `up` as a pointer is
 * pressed and let go there, and `change` as the selection changes. Answers
 * what stops it.
 */
export type AskRomeEvents = (events: {
  down: () => void;
  up: () => void;
  change: () => void;
}) => () => void;

/** Ask Rome's state for one surface, as {@link useAskRome} answers it. */
export interface AskRome<P extends AskRomePick = AskRomePick> {
  picked: P | null;
  writing: boolean;
  setWriting: (writing: boolean) => void;
  note: string;
  setNote: (note: string) => void;
  close: () => void;
  anchor: { current: { getBoundingClientRect: () => DOMRect; contextElement?: Element } };
}

/**
 * Ask Rome on a selection (docs/domains/chats.md#comment): reads it once it
 * rests, as `read` answers it. While the pointer is down it is still being
 * made, and a note being written keeps the quotes it was opened with. A null
 * `read` offers nothing. `context` is the element the selection lies in, and
 * `events` what else says the selection changed.
 */
export function useAskRome<P extends AskRomePick = AskRomePick>(
  read: (() => P | null) | null,
  context: Element | null,
  events?: AskRomeEvents,
): AskRome<P> {
  const [picked, setPicked] = useState<P | null>(null);
  const [writing, setWriting] = useState(false);
  const [note, setNote] = useState("");
  const anchor = useRef<AskRome["anchor"]["current"]>({
    getBoundingClientRect: () => new DOMRect(),
  });
  const writingRef = useRef(writing);
  writingRef.current = writing;
  const readRef = useRef(read);
  readRef.current = read;
  const enabled = read !== null;

  const close = useCallback(() => {
    setPicked(null);
    setWriting(false);
    setNote("");
  }, []);

  useEffect(() => {
    if (!enabled) return;
    let pointerDown = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onRead = () => {
      if (writingRef.current) return;
      const next = readRef.current?.() ?? null;
      if (next) {
        const range = next.range;
        anchor.current = {
          getBoundingClientRect:
            next.rect ?? (() => range?.getBoundingClientRect() ?? new DOMRect()),
          ...(context ? { contextElement: context } : {}),
        };
      }
      setPicked(next);
    };
    const later = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(onRead, ms);
    };
    const onDown = () => {
      pointerDown = true;
    };
    const onUp = () => {
      pointerDown = false;
      later(0);
    };
    const onChange = () => {
      if (!pointerDown) later(SETTLE_MS);
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("pointerup", onUp, true);
    // A long press that starts a touch selection ends without a pointerup.
    document.addEventListener("pointercancel", onUp, true);
    document.addEventListener("selectionchange", onChange);
    const stop = events?.({ down: onDown, up: onUp, change: onChange });
    return () => {
      stop?.();
      clearTimeout(timer);
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("pointerup", onUp, true);
      document.removeEventListener("pointercancel", onUp, true);
      document.removeEventListener("selectionchange", onChange);
    };
  }, [enabled, context, events]);

  return { picked, writing, setWriting, note, setNote, close, anchor };
}

/**
 * The Ask Rome button above a resting selection, and the card it opens with
 * the quotes and a note field. Add, or Enter, hands the note to `onAdd`.
 * `refusal` says why the comment cannot be added, in place of Add. An `onAdd`
 * that answers a promise keeps the card, with Add off, until it settles, and
 * keeps it with the note when it answers false.
 */
export function AskRomePopover<P extends AskRomePick>({
  ask,
  refusal,
  onAdd,
}: {
  ask: AskRome<P>;
  refusal?: string | null;
  onAdd: (picked: P, note: string) => void | Promise<boolean>;
}) {
  const { t } = useTranslation("chat");
  const coarsePointer = useCoarsePointer();
  const [adding, setAdding] = useState(false);
  const { picked, writing, setWriting, note, setNote, close, anchor } = ask;
  if (!picked) return null;
  const added = () => {
    window.getSelection()?.removeAllRanges();
    close();
  };
  const add = () => {
    if (refusal || adding) return;
    const done = onAdd(picked, note.trim());
    if (!done) return added();
    setAdding(true);
    void done
      .catch(() => false)
      .then((ok) => {
        setAdding(false);
        if (ok) added();
      });
  };

  return (
    <Popover
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <PopoverAnchor virtualRef={anchor} />
      <PopoverContent
        side={coarsePointer || picked.picture ? "bottom" : "top"}
        hideWhenDetached
        align={picked.picture ? "end" : "center"}
        sideOffset={picked.picture ? 0 : undefined}
        collisionPadding={CHAT_POPOVER_FIT.collisionPadding}
        // The button takes no focus, so the selection stays as it is.
        onOpenAutoFocus={(event) => event.preventDefault()}
        // A press elsewhere starts a new selection, read when it rests.
        onInteractOutside={(event) => {
          if (!writing) event.preventDefault();
        }}
        data-ask-rome={picked.picture ? "picture" : "selection"}
        className={cn(writing ? "w-80 gap-2" : "w-auto p-1", writing && CHAT_POPOVER_FIT.className)}
      >
        {writing ? (
          <form
            className="flex flex-col gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              add();
            }}
          >
            <CommentQuotes quotes={picked.quotes} picture={picked.picture} lines={2} />
            <Textarea
              value={note}
              onChange={(event) => setNote(event.target.value)}
              onKeyDown={(event) => {
                if (shouldSubmitOnEnter(event, { enterSends: !coarsePointer })) {
                  event.preventDefault();
                  add();
                }
              }}
              rows={2}
              placeholder={t("comment.placeholder")}
              aria-label={t("comment.note")}
              className="min-h-12 text-aux md:text-aux"
              autoFocus
            />
            <div className="flex items-center justify-end gap-2">
              {refusal ? (
                <span aria-live="polite" className="min-w-0 flex-1 text-aux text-muted-foreground">
                  {refusal}
                </span>
              ) : null}
              <Button type="submit" size="sm" disabled={!!refusal || adding}>
                {t("comment.add")}
              </Button>
            </div>
          </form>
        ) : (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            // Pressing it must not collapse the selection it quotes.
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => setWriting(true)}
          >
            <MessageCirclePlus aria-hidden />
            {t("comment.askRome")}
          </Button>
        )}
      </PopoverContent>
    </Popover>
  );
}

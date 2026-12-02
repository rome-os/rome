import { MessageCirclePlus } from "lucide-react";
import { MAX_COMMENT_QUOTES, MAX_COMMENTS } from "@rome/api-types/chat";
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
import { useReplyDraft, type DraftQuote } from "./reply-draft";
import { selectionQuotes } from "./quote-scope";

/** How long a selection made with the keyboard rests before Ask Rome offers itself. */
const SETTLE_MS = 250;

type Picked = { quotes: DraftQuote[]; range: Range };

/**
 * Ask Rome on text selected in the chat (docs/domains/chats.md#comment). Once
 * a selection rests on messages of the chat, an Ask Rome button shows above
 * it. Pressing it opens a card with the quotes and a note field, and Add puts
 * the comment into the composer, where it waits for the next send. `root` is
 * the transcript the selection must lie in.
 */
export function AskRomeSelection({ root }: { root: HTMLElement | null }) {
  const { t } = useTranslation("chat");
  const draft = useReplyDraft();
  const coarsePointer = useCoarsePointer();
  const [picked, setPicked] = useState<Picked | null>(null);
  const [writing, setWriting] = useState(false);
  const [note, setNote] = useState("");
  const anchor = useRef<{ getBoundingClientRect: () => DOMRect; contextElement?: Element }>({
    getBoundingClientRect: () => new DOMRect(),
  });
  const sessionId = draft?.sessionId ?? null;
  const writingRef = useRef(writing);
  writingRef.current = writing;

  const close = useCallback(() => {
    setPicked(null);
    setWriting(false);
    setNote("");
  }, []);

  // Reads the selection once it rests: while the pointer is down it is still
  // being made, and a note being written keeps the quotes it was opened with.
  useEffect(() => {
    if (!root || !draft?.addComment) return;
    let pointerDown = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = () => {
      if (writingRef.current) return;
      const next = selectionQuotes(root, sessionId);
      if (next) {
        const range = next.range;
        anchor.current = {
          getBoundingClientRect: () => range.getBoundingClientRect(),
          contextElement: root,
        };
      }
      setPicked(next);
    };
    const later = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(read, ms);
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
    return () => {
      clearTimeout(timer);
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("pointerup", onUp, true);
      document.removeEventListener("pointercancel", onUp, true);
      document.removeEventListener("selectionchange", onChange);
    };
  }, [root, sessionId, draft?.addComment]);

  // Another chat takes its own selections.
  useEffect(() => close(), [sessionId, close]);

  if (!draft?.addComment || !picked) return null;
  // Core takes at most so many of each, so a comment past them is not added.
  const refusal =
    picked.quotes.length > MAX_COMMENT_QUOTES
      ? t("comment.tooManyQuotes", { max: MAX_COMMENT_QUOTES })
      : (draft.comments?.length ?? 0) >= MAX_COMMENTS
        ? t("comment.tooManyComments", { max: MAX_COMMENTS })
        : null;
  const add = () => {
    if (refusal) return;
    draft.addComment?.({ quotes: picked.quotes, note: note.trim() });
    window.getSelection()?.removeAllRanges();
    close();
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
        side={coarsePointer ? "bottom" : "top"}
        hideWhenDetached
        align="center"
        collisionPadding={CHAT_POPOVER_FIT.collisionPadding}
        // The button takes no focus, so the selection stays as it is.
        onOpenAutoFocus={(event) => event.preventDefault()}
        // A press elsewhere in the chat starts a new selection, read when it rests.
        onInteractOutside={(event) => {
          if (!writing) event.preventDefault();
        }}
        data-ask-rome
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
            <CommentQuotes quotes={picked.quotes} lines={2} />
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
              <Button type="submit" size="sm" disabled={!!refusal}>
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

import type { KeyboardEvent, RefObject } from "react";
import { ArrowRight } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { useCoarsePointer } from "@/hooks/use-coarse-pointer";
import { fillEmptyField, replaceAsTyped } from "./composer-field";

/** The field's placeholder while a suggestion is drawn over it: read aloud, not seen. */
export const SUGGESTED_PLACEHOLDER = "placeholder:truncate placeholder:text-transparent";

/**
 * What to write next (docs/domains/chats.md#prompt-suggestion), shown while
 * `idle`: the composer holds nothing and nothing has hold of it. Tab and the
 * right arrow put it in the field. A touch keyboard has neither, so a touch
 * screen adds a button (`PromptSuggestionButton`).
 */
export function usePromptSuggestion({
  textareaRef,
  suggestion,
  idle,
}: {
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  suggestion: string | null | undefined;
  idle: boolean;
}) {
  const text = idle ? suggestion || null : null;
  return {
    text,
    /** Puts it in the field. */
    fill: () => {
      const el = textareaRef.current;
      if (text && el && !el.value) fillEmptyField(el, text);
    },
    /** Returns true when it took the key, so the caller stops. */
    handleKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
      const el = textareaRef.current;
      if (!text || !el || el.value) return false;
      if (event.key !== "Tab" && event.key !== "ArrowRight") return false;
      if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return false;
      event.preventDefault();
      replaceAsTyped(el, 0, 0, text);
      return true;
    },
  };
}

/** Draws the suggestion on the empty field's one line, which its `relative` parent holds. */
export function PromptSuggestion({ text }: { text: string | null }) {
  const coarsePointer = useCoarsePointer();
  if (!text) return null;
  return (
    <div
      aria-hidden
      data-prompt-suggestion
      className="pointer-events-none absolute inset-x-0 top-0 flex h-[1lh] items-center gap-2 text-composer text-subtle-foreground"
    >
      <span className="min-w-0 truncate">{text}</span>
      {coarsePointer ? null : <Kbd>Tab</Kbd>}
    </div>
  );
}

/** On a touch screen, what puts the suggestion in the field. It never sends. */
export function PromptSuggestionButton({
  text,
  onFill,
}: {
  text: string | null;
  onFill: () => void;
}) {
  const { t } = useTranslation("chat");
  const coarsePointer = useCoarsePointer();
  if (!text || !coarsePointer) return null;
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      // Keeps an open keyboard open.
      onMouseDown={(event) => event.preventDefault()}
      onClick={onFill}
      title={t("composer.useSuggestion")}
      aria-label={t("composer.useSuggestion")}
      className="touch-target text-muted-foreground"
    >
      <ArrowRight aria-hidden />
    </Button>
  );
}

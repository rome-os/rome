import type { KeyboardEvent, RefObject } from "react";
import { Kbd } from "@/components/ui/kbd";
import { useCoarsePointer } from "@/hooks/use-coarse-pointer";
import { replaceAsTyped } from "./composer-field";

/** The field's placeholder while a suggestion is drawn over it: read aloud, not seen. */
export const SUGGESTED_PLACEHOLDER = "placeholder:truncate placeholder:text-transparent";

/**
 * What to write next (docs/domains/chats.md#prompt-suggestion), shown while
 * `idle`: the composer holds nothing and nothing has hold of it. Tab and the
 * right arrow put it in the field. A touch keyboard has neither, so a touch
 * screen shows none.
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
  const coarsePointer = useCoarsePointer();
  const text = idle && !coarsePointer ? suggestion || null : null;
  return {
    text,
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
  if (!text) return null;
  return (
    <div
      aria-hidden
      data-prompt-suggestion
      className="pointer-events-none absolute inset-x-0 top-0 flex h-[1lh] items-center gap-2 text-composer text-subtle-foreground"
    >
      <span className="min-w-0 truncate">{text}</span>
      <Kbd>Tab</Kbd>
    </div>
  );
}

import type { ClipboardEvent, KeyboardEvent } from "react";
import { isImeCompositionEvent, shouldSubmitOnEnter } from "@rome-os/ui/keyboard-submit";
import { extractFilesFromClipboard } from "@/lib/clipboard-files";
import type { ChatErrorNotice } from "@/lib/chat-types";
import { ErrorEventView } from "../entries/ErrorEventView";
import type { ReplyDraft } from "../reply/reply-draft";

/** The tallest the message field grows before it scrolls. */
export const TEXTAREA_MAX_HEIGHT = 240;

/** Fits the field to its text, up to `maxHeight`, past which it scrolls. */
export function clampTextareaHeight(el: HTMLTextAreaElement, maxHeight = TEXTAREA_MAX_HEIGHT) {
  el.style.height = "auto";
  el.style.height = Math.min(el.scrollHeight, maxHeight) + "px";
  el.style.overflowY = el.scrollHeight > maxHeight ? "auto" : "hidden";
}

/** Files pasted into the field join the attachments instead of pasting as text. */
export function pasteFiles(
  event: ClipboardEvent<HTMLTextAreaElement>,
  addFiles: (files: File[]) => void,
) {
  const files = extractFilesFromClipboard(event.clipboardData);
  if (files.length === 0) return;
  event.preventDefault();
  addFiles(files);
}

/**
 * The field's keys. An input method's keys stay its own. An open menu takes
 * its keys first. Escape drops the reply. Enter sends on a desktop, and while
 * listening it ends voice input and sends what it heard; on a touch screen
 * Enter is a newline, as soft keyboards have no Shift+Enter.
 */
export function handleFieldKeyDown(
  event: KeyboardEvent<HTMLTextAreaElement>,
  {
    menus,
    replyDraft,
    enterSends,
    voice,
    send,
  }: {
    menus: { handleKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean }[];
    replyDraft: ReplyDraft | null;
    enterSends: boolean;
    voice: { active: boolean; stopAndSend: () => void };
    send: () => void;
  },
) {
  if (isImeCompositionEvent(event)) return;
  if (menus.some((menu) => menu.handleKeyDown(event))) return;
  if (event.key === "Escape" && replyDraft?.target) {
    event.preventDefault();
    replyDraft.dropReply();
    return;
  }
  if (shouldSubmitOnEnter(event, { enterSends })) {
    event.preventDefault();
    if (voice.active) voice.stopAndSend();
    else send();
  }
}

/** Why the last turn failed, above the field. */
export function ComposerStreamError({
  error,
}: {
  error: string | ChatErrorNotice | null | undefined;
}) {
  if (!error) return null;
  return typeof error === "string" ? (
    <ErrorEventView presentation="status" className="mb-2" error={error} />
  ) : (
    <ErrorEventView
      presentation="status"
      className="mb-2"
      error={error.message}
      code={error.code}
      provider={error.provider}
      reason={error.reason}
    />
  );
}

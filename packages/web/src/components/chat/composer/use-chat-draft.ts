import { useCallback, useEffect, useRef, useState } from "react";
import {
  type ChatDraft,
  clearSentChatDraft,
  currentAuthEpoch,
  loadChatDraft,
  restoreUnsentChatDraft,
  saveChatDraft,
  type SentDraft,
} from "@/lib/chat-draft-storage";
import type { DictationStop } from "@/lib/voice-input/dictation";

/**
 * The message field's text and its voice input notice, kept as the draft
 * under `draftKey`: both start from the saved draft and every change is
 * saved. `saved` is the whole draft as the field mounted, for the composer's
 * other parts to start from, and `save` keeps a change to one of them.
 * Sending empties the field, which removes the text. Without a `draftKey`
 * the text starts from `initialText` and is kept nowhere. The draft is read
 * once, when the field mounts; a `draftKey` that arrives later, as when the
 * first send makes the chat, only says where to save.
 *
 * A send can end after the field is gone, as when the guardian opens another
 * chat during an upload. `sendEnded` settles the stored draft then: an
 * accepted send removes what went out, a failed one puts it back.
 */
export function useChatDraft(draftKey: string | null | undefined, initialText = "") {
  const [authEpoch] = useState(currentAuthEpoch);
  const [saved] = useState(() => (draftKey ? loadChatDraft(draftKey) : null));
  const [text, setText] = useState(saved ? saved.text : initialText);
  const [notice, setNotice] = useState<DictationStop | null>(saved?.stop ?? null);
  const latest = useRef({ draftKey, notice });
  latest.current = { draftKey, notice };
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (draftKey) saveChatDraft(draftKey, { text, stop: notice }, authEpoch);
  }, [draftKey, text, notice, authEpoch]);
  /**
   * Saves `text`, with `stop` or else the current notice, as the draft at
   * once, without changing the field's text: for words shown over the field
   * while voice input is on, and for a field that is going away. A new
   * `keep` comes with each new `draftKey`, so the caller can save again where
   * the draft now lives.
   */
  const keep = useCallback(
    (text: string, stop?: DictationStop) => {
      if (draftKey)
        saveChatDraft(draftKey, { text, stop: stop ?? latest.current.notice }, authEpoch);
    },
    [authEpoch, draftKey],
  );
  /** Saves the composer's other parts. A new `save` comes with each new `draftKey`. */
  const save = useCallback(
    (patch: Partial<ChatDraft>) => {
      if (draftKey) saveChatDraft(draftKey, patch, authEpoch);
    },
    [authEpoch, draftKey],
  );
  const sendEnded = useCallback(
    (sent: SentDraft, accepted: boolean) => {
      // The chat this field serves, even when a first send made it mid-upload.
      const sentFrom = latest.current.draftKey;
      if (!sentFrom) return;
      if (accepted) clearSentChatDraft(sentFrom, sent);
      // A field still open puts the rest back itself, unless it holds newer picks.
      else
        restoreUnsentChatDraft(sentFrom, mounted.current ? { text: sent.text } : sent, authEpoch);
    },
    [authEpoch],
  );
  return { text, setText, notice, setNotice, keep, save, saved, sendEnded };
}

/** Saves `value` as the draft's `field` whenever it changes, and where the draft moves. */
export function useSaveDraftField<Field extends keyof ChatDraft>(
  save: (patch: Partial<ChatDraft>) => void,
  field: Field,
  value: ChatDraft[Field],
) {
  useEffect(() => {
    save({ [field]: value } as Partial<ChatDraft>);
  }, [save, field, value]);
}

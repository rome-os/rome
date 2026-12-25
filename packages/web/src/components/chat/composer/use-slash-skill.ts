import { useCallback, useEffect, useRef } from "react";
import type { RefObject } from "react";
import { flushSync } from "react-dom";
import type { SkillSelection } from "./SkillCommandChip";
import { findSkillToken, useTokenPicker } from "./use-token-picker";

/** The `/` skill picker shared by chat composers. Accepting a skill makes it the draft's chip. */
export function useSlashSkill({
  inputText,
  setInputText,
  setDraftSkill,
  textareaRef,
  uploadInFlightRef,
  enabled = true,
}: {
  inputText: string;
  setInputText: (text: string) => void;
  setDraftSkill: (skill: SkillSelection | null) => void;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  uploadInFlightRef: RefObject<boolean>;
  enabled?: boolean;
}) {
  const picker = useTokenPicker({ findToken: findSkillToken, enabled, acceptOnTab: true });
  const { open, update, close } = picker;
  // True while the picker is open on a `/` that `start` put in the field.
  const startedRef = useRef(false);

  /**
   * Opens the picker from a button: puts the `/` before the text, so what is
   * typed next filters the skills and the text stays as the message. Not for
   * use while React renders or runs effects.
   */
  const start = useCallback(() => {
    const el = textareaRef.current;
    if (!el || uploadInFlightRef.current) return;
    const text = inputText === "/" ? inputText : `/${inputText}`;
    // The cursor can go after the `/` only once the field holds it.
    flushSync(() => setInputText(text));
    el.focus();
    el.setSelectionRange(1, 1);
    startedRef.current = true;
    update(text, 1);
  }, [inputText, setInputText, textareaRef, uploadInFlightRef, update]);

  // Closing the picker without a skill takes back the `/` it was opened with.
  useEffect(() => {
    if (open || !startedRef.current) return;
    startedRef.current = false;
    if (!inputText.startsWith("/")) return;
    const el = textareaRef.current;
    const cursor = el && document.activeElement === el ? el.selectionEnd : null;
    setInputText(inputText.slice(1));
    if (cursor === null) return;
    requestAnimationFrame(() =>
      textareaRef.current?.setSelectionRange(Math.max(cursor - 1, 0), Math.max(cursor - 1, 0)),
    );
  }, [open, inputText, setInputText, textareaRef]);

  const accept = useCallback(
    (skill: SkillSelection) => {
      if (uploadInFlightRef.current) return;
      startedRef.current = false;
      const cursor = textareaRef.current?.selectionEnd ?? inputText.length;
      setInputText(inputText.slice(cursor).replace(/^\s+/, ""));
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(0, 0);
      });
      setDraftSkill({
        name: skill.name,
        localName: skill.localName,
        description: skill.description,
        iconUrl: skill.iconUrl,
      });
      close();
    },
    [inputText, setInputText, setDraftSkill, textareaRef, uploadInFlightRef, close],
  );

  return { ...picker, accept, start };
}

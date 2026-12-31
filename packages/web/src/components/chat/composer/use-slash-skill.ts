import { useCallback, useEffect, useRef } from "react";
import type { RefObject } from "react";
import { replaceAsTyped } from "./composer-field";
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
  // The `/` that `openList` typed, and the field as it was before.
  const typedRef = useRef<{ slash: string; before: string; cursor: number } | null>(null);

  /**
   * Opens the list as typing `/` at the start of the field does, with the
   * cursor after it. The text already there stays, and is what the picked skill
   * gets. Call it from a tap, or a phone shows no keyboard.
   */
  const openList = () => {
    const el = textareaRef.current;
    if (!el || el.readOnly || uploadInFlightRef.current) return;
    const before = el.value;
    const cursor = el.selectionEnd;
    if (findSkillToken(before, before.length)) {
      el.focus();
      el.setSelectionRange(before.length, before.length);
    } else {
      // The space keeps the text out of what the list searches for.
      const slash = before ? "/ " : "/";
      replaceAsTyped(el, 0, 0, slash);
      el.setSelectionRange(1, 1);
      typedRef.current = { slash, before, cursor };
    }
    update(el.value, el.selectionEnd);
  };

  // A list closed with nothing typed or picked takes its `/` back.
  useEffect(() => {
    const typed = typedRef.current;
    if (open || !typed) return;
    typedRef.current = null;
    if (inputText !== typed.slash + typed.before) return;
    const at = textareaRef.current?.selectionEnd ?? 0;
    setInputText(typed.before);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el || document.activeElement !== el) return;
      const cursor = at > typed.slash.length ? at - typed.slash.length : typed.cursor;
      el.setSelectionRange(cursor, cursor);
    });
  }, [open]);

  const accept = useCallback(
    (skill: SkillSelection) => {
      if (uploadInFlightRef.current) return;
      typedRef.current = null;
      const cursor = textareaRef.current?.selectionEnd ?? inputText.length;
      // Not an em space: a device in the field starts with one (`DeviceBlocks`).
      setInputText(inputText.slice(cursor).replace(/^[^\S\u2003]+/, ""));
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

  return { ...picker, accept, openList };
}

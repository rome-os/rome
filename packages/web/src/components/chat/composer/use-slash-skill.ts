import { useCallback } from "react";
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
  const { close } = picker;

  /**
   * Types a `/` at the start of the field, or goes to a command already there,
   * and the picker opens as for any typed `/`. Call it from a tap, or a phone
   * shows no keyboard.
   */
  const typeSlash = () => {
    const el = textareaRef.current;
    if (!el) return;
    const wordEnd = el.value.search(/\s|$/);
    if (findSkillToken(el.value, wordEnd)) {
      el.focus();
      el.setSelectionRange(wordEnd, wordEnd);
    } else {
      // The space keeps the draft's first word out of the command, which a pick replaces.
      replaceAsTyped(el, 0, 0, el.value ? "/ " : "/");
      el.setSelectionRange(1, 1);
    }
    // Moving the cursor from code does not scroll a long draft to it.
    el.scrollTop = 0;
    // React learns of a moved cursor from the keys that moved it, and a tap has
    // none. Untold, it would report the move at the next key, and an Escape
    // that closes the picker would open it again.
    document.dispatchEvent(new Event("selectionchange"));
  };

  const accept = useCallback(
    (skill: SkillSelection) => {
      if (uploadInFlightRef.current) return;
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

  return { ...picker, accept, typeSlash };
}

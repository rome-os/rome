import { useCallback, useRef } from "react";

/**
 * What Send's place, at the end of the message field's row, can hold, and
 * voice input beside it, which moves into that place while it holds nothing.
 */
export type SlotControl = "send" | "stop" | "voice" | "end" | "listen";

/** How soon after a tap on Send's place a tap on what replaced it is dropped. */
const SLOT_DOUBLE_TAP_MS = 600;

/**
 * Runs taps on Send's place. Send shows only with a draft, so a tap there can
 * change what the place holds: the second tap of a double tap would land on
 * the next control, and stop the turn a send started, start listening, or end
 * the conversation a tap began. A tap on a different control this soon after
 * the last one is that second tap, and is dropped.
 */
export function useSlotTap() {
  const last = useRef<{ control: SlotControl; at: number } | null>(null);
  return useCallback((control: SlotControl, act: () => void) => {
    const now = Date.now();
    const previous = last.current;
    if (previous && previous.control !== control && now - previous.at < SLOT_DOUBLE_TAP_MS) return;
    last.current = { control, at: now };
    act();
  }, []);
}

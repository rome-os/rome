import { useCallback, useEffect, useRef, useState } from "react";
import { useVoiceConversationInfo } from "@/hooks/use-voice-conversation-info";
import { shellAllowsMicrophone } from "@/lib/electron-shell";
import {
  attachCallField,
  dismissCallStopped,
  holdsCall,
  startCall,
  useVoiceCall,
  useVoiceCallSelect,
} from "@/lib/voice-conversation/call";
import type { ConversationStopReason } from "@/lib/voice-conversation/conversation";

/**
 * Whether a chat may offer to start a voice conversation: this person is on
 * the voice input list, the page can use a microphone, and none runs yet, in
 * any chat. Rome checks the chat again when it starts.
 */
export function useVoiceConversationOffered(): boolean {
  const info = useVoiceConversationInfo();
  const running = useVoiceCallSelect((call) => call.active);
  return Boolean(info.data?.available) && shellAllowsMicrophone() && !running;
}

/**
 * The page's voice conversation (`lib/voice-conversation/call.ts`) as the
 * message field of `chatId` sees it. The conversation belongs to the page:
 * leaving this chat or unmounting this field does not end it. While it talks
 * in this chat, its controls are in the chat's header and this field gets its
 * words; while it talks in another, `running` holds and this field stays a
 * plain one.
 * The chat's header offers the conversation (`useVoiceConversationOffered`),
 * and starts it here, in the field it belongs to. A draft with `startChat`
 * can start one too: starting creates the chat.
 * `onTurn` hears of each turn Rome sends to the chat, and the message it is.
 * `onUnsent` gets the guardian's words a conversation ended before sending.
 * `onStopped` hears why a conversation ended on its own.
 */
export function useVoiceConversation({
  chatId,
  startChat,
  onTurn,
  onUnsent,
  onStopped,
  hidden = false,
}: {
  chatId: string | null | undefined;
  /** The field is on the page but out of sight: the shell's line shows the conversation instead. */
  hidden?: boolean;
  startChat?: () => Promise<string>;
  onTurn?: (text: string, inputId: string) => void;
  onUnsent?: (text: string) => void;
  onStopped?: (reason: ConversationStopReason) => void;
}) {
  const handlers = useRef({ onTurn, onUnsent, onStopped });
  handlers.current = { onTurn, onUnsent, onStopped };
  // This field, which owns a conversation it starts in a draft.
  const [token] = useState(() => ({}));
  const call = useVoiceCall();
  const field = { token, chatId: chatId ?? null };
  const here = holdsCall(call, field);

  // On the page, this field shows a conversation in its chat; the shell's line shows it otherwise.
  useEffect(
    () =>
      attachCallField({
        token,
        chatId: chatId ?? null,
        hidden,
        onTurn: (text, inputId) => handlers.current.onTurn?.(text, inputId),
        onUnsent: (text) => handlers.current.onUnsent?.(text),
        onStopped: (reason) => handlers.current.onStopped?.(reason),
      }),
    [token, chatId, hidden],
  );

  const start = useCallback(() => startCall(token, chatId, startChat), [token, chatId, startChat]);

  const active = call.active && here;
  const stoppedHere =
    !call.active && (call.stoppedIn === token || (Boolean(chatId) && call.stoppedIn === chatId));
  // Only the field that says why clears it: a send in another chat leaves it.
  const dismissStopped = useCallback(() => {
    if (stoppedHere) dismissCallStopped();
  }, [stoppedHere]);
  return {
    /** A conversation talks in this chat. */
    active,
    /** A conversation talks somewhere on the page, here or in another chat. */
    running: call.active,
    /**
     * What Rome has heard of the guardian's turn, not sent yet. Empty while
     * Rome's reply plays: what is heard then may be its own voice.
     */
    heard: active && !(call.replying && call.said.length > 0) ? call.heard : "",
    /** Why the last conversation in this chat ended on its own, or null. */
    stopped: stoppedHere ? call.stopped : null,
    dismissStopped,
    start,
  };
}

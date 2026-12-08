import { useCallback, useEffect, useRef, useState } from "react";
import { useVoiceConversationInfo } from "@/hooks/use-voice-conversation-info";
import { shellAllowsMicrophone } from "@/lib/electron-shell";
import {
  attachCallField,
  callLevel,
  dismissCallStopped,
  endCall,
  holdsCall,
  setCallMuted,
  startCall,
  useVoiceCall,
} from "@/lib/voice-conversation/call";
import type { ConversationStopReason } from "@/lib/voice-conversation/conversation";

/**
 * The page's voice conversation (`lib/voice-conversation/call.ts`) as the
 * message field of `chatId` sees it. The conversation belongs to the page:
 * leaving this chat or unmounting this field does not end it. While it talks
 * in this chat, this field shows its controls and gets its words; while it
 * talks in another, `running` holds and this field stays a plain one.
 * The field offers a conversation only where `available` holds; Rome checks
 * the chat again when it starts. A draft with `startChat` offers it too:
 * starting creates the chat.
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
  const info = useVoiceConversationInfo();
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
  const toggleMute = useCallback(() => setCallMuted(!call.muted), [call.muted]);
  const level = useCallback(() => callLevel(), []);

  const active = call.active && here;
  const stoppedHere =
    !call.active && (call.stoppedIn === token || (Boolean(chatId) && call.stoppedIn === chatId));
  // Only the field that says why clears it: a send in another chat leaves it.
  const dismissStopped = useCallback(() => {
    if (stoppedHere) dismissCallStopped();
  }, [stoppedHere]);
  return {
    /**
     * False hides the voice conversation button: the account is off the voice
     * input list, this is no chat yet and cannot start one, or a conversation
     * already runs, here or in another chat.
     */
    available:
      Boolean(info.data?.available) &&
      Boolean(chatId || startChat) &&
      shellAllowsMicrophone() &&
      !call.active,
    /** A conversation talks in this chat. */
    active,
    /** A conversation talks somewhere on the page, here or in another chat. */
    running: call.active,
    state: call.state,
    muted: call.muted,
    /** True while the browser asks the guardian for the microphone. */
    asking: active && call.asking,
    /** What Rome has heard of the guardian's turn, not sent yet. */
    heard: active ? call.heard : "",
    /** The reply's sentence playing now. */
    caption: active ? call.caption : "",
    /** Why the last conversation in this chat ended on its own, or null. */
    stopped: stoppedHere ? call.stopped : null,
    dismissStopped,
    start,
    end: endCall,
    toggleMute,
    level,
  };
}

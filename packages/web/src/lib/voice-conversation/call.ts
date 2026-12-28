// The page's one voice conversation. It belongs to the page, not to a message
// field: leaving its chat, opening another one, an app or Settings keeps it
// going, as a call does. It ends only by its End, an error, or the page
// closing. The field of the chat it talks in attaches while it is mounted, to
// show the conversation's controls and its words; with none in sight, as on
// another page or while share mode hides the field, the shell shows a line to
// go back to it or end it.

import { useSyncExternalStore } from "react";
import type { VoiceConversationState } from "@rome/api-types/voice-conversation";
import { spokenInsertion } from "@/components/chat/composer/use-voice-input";
import { currentAuthEpoch, loadChatDraft, saveChatDraft } from "@/lib/chat-draft-storage";
import {
  type ConversationStopReason,
  startVoiceConversation,
  type VoiceConversation,
} from "./conversation";

/** What a message field shows of the conversation. */
export interface VoiceCallState {
  active: boolean;
  /** The chat it talks in. Null while a new topic chat's conversation is still making its chat. */
  chatId: string | null;
  /** The field that started it, which stands for its chat until the chat is made. */
  owner: object | null;
  state: VoiceConversationState;
  muted: boolean;
  /** When Rome picked up, or null while the call is still being made. */
  startedAt: number | null;
  /** True while the browser asks the guardian for the microphone. */
  asking: boolean;
  /** What Rome has heard of the guardian's turn, not sent yet. */
  heard: string;
  /** The sentences of the reply heard so far, without Rome's own lines, which the chat never has. */
  said: string[];
  /** Rome answers the guardian's turn, or its answer still plays. */
  replying: boolean;
  /** Counts the times what Rome said so far had played, so the chat can show what it was. */
  round: number;
  /** The connection is lost, and the page calls again. */
  reconnecting: boolean;
  /** The guardian folded the call into the header's badge. */
  folded: boolean;
  /** Why the last conversation ended on its own, or null. */
  stopped: ConversationStopReason | null;
  /** The chat it ended in, or its field while it had no chat yet: only that field says why. */
  stoppedIn: string | object | null;
  /** Whether a field of the chat it talks in is on the page and in sight, showing its controls. */
  attached: boolean;
  /** Whether a field of the chat it talks in is on the page, in sight or not. */
  mounted: boolean;
}

/** A mounted field of a chat that can hold the conversation. */
export interface VoiceCallField {
  /** The field itself, which owns a conversation it started in a draft. */
  token: object;
  /** Its chat; null for a draft. */
  chatId: string | null;
  /** True while the field is on the page but out of sight, as in share mode or under a pane. */
  hidden?: boolean;
  /** Rome sent the guardian's turn to the chat as the message `inputId`. */
  onTurn?(text: string, inputId: string): void;
  /** Words the conversation ended before sending, for the field. */
  onUnsent?(text: string): void;
  /** The conversation ended on its own, for `reason`. */
  onStopped?(reason: ConversationStopReason): void;
}

const IDLE: VoiceCallState = {
  active: false,
  chatId: null,
  owner: null,
  state: "listening",
  muted: false,
  startedAt: null,
  asking: false,
  heard: "",
  said: [],
  replying: false,
  round: 0,
  reconnecting: false,
  folded: false,
  stopped: null,
  stoppedIn: null,
  attached: false,
  mounted: false,
};

let snapshot: VoiceCallState = IDLE;
let conversation: VoiceConversation | null = null;
const fields = new Set<VoiceCallField>();
const listeners = new Set<() => void>();

function set(patch: Partial<VoiceCallState>) {
  const next = { ...snapshot, ...patch };
  const field = attachedField(next);
  next.mounted = next.active && field !== null;
  next.attached = next.mounted && [...fields].some((f) => !f.hidden && holdsCall(next, f));
  snapshot = next;
  for (const listener of listeners) listener();
}

/**
 * Whether `field` shows the conversation: a field of the chat it talks in, or
 * the draft that started it, until the draft becomes that chat.
 */
export function holdsCall(
  call: Pick<VoiceCallState, "chatId" | "owner">,
  field: Pick<VoiceCallField, "token" | "chatId">,
): boolean {
  if (field.chatId === null) return call.owner === field.token;
  return call.chatId === field.chatId;
}

// The newest field of the conversation's chat, should two show it.
function attachedField(call: VoiceCallState = snapshot): VoiceCallField | null {
  let found: VoiceCallField | null = null;
  for (const field of fields) if (holdsCall(call, field)) found = field;
  return found;
}

/**
 * Starts a conversation in `chat`, or, for a draft, in the chat `makeChat`
 * creates, unless one runs. `owner` is the field that starts it. Call it from
 * the guardian's click: the browser asks for the microphone then.
 */
export function startCall(
  owner: object,
  chat: string | null | undefined,
  makeChat?: () => Promise<string>,
) {
  if (conversation || !(chat || makeChat)) return;
  set({
    ...IDLE,
    active: true,
    chatId: chat || null,
    owner,
  });
  const target =
    chat ||
    (async () => {
      const made = await (makeChat as () => Promise<string>)();
      if (snapshot.owner === owner && snapshot.active) set({ chatId: made });
      return made;
    });
  conversation = startVoiceConversation(target, {
    onState: (state) =>
      set({
        state,
        startedAt: snapshot.startedAt ?? Date.now(),
        // Its audio may still play here once Rome listens (`onPlayed`).
        replying: snapshot.replying || state !== "listening",
      }),
    onAsking: (asking) => set({ asking }),
    onHeard: (heard) => set({ heard }),
    onCaption: (text, own) => {
      if (!own) set({ said: [...snapshot.said, text] });
    },
    onPlayed: (ended) => {
      const round = snapshot.round + 1;
      if (ended) set({ round, said: [], replying: snapshot.state !== "listening" });
      // Before it says anything there is nothing to show.
      else if (snapshot.said.length > 0) set({ round });
    },
    onReconnecting: (reconnecting) =>
      set(reconnecting ? { reconnecting, state: "listening", replying: false } : { reconnecting }),
    onTurn: (text, inputId) => attachedField()?.onTurn?.(text, inputId),
    onEnded: (reason, unsent) => {
      conversation = null;
      const field = attachedField();
      const chatId = snapshot.chatId;
      set({
        ...IDLE,
        chatId,
        owner: snapshot.owner,
        stopped: reason,
        stoppedIn: reason ? (chatId ?? snapshot.owner) : null,
      });
      if (unsent) {
        if (field?.onUnsent) field.onUnsent(unsent);
        // Its chat is not on the page: the words wait in that chat's draft.
        else if (chatId) keepInDraft(chatId, unsent);
      }
      if (reason) field?.onStopped?.(reason);
    },
  });
}

function keepInDraft(chatId: string, words: string) {
  const before = loadChatDraft(chatId)?.text ?? "";
  saveChatDraft(chatId, { text: before + spokenInsertion(before, words) }, currentAuthEpoch());
}

/** Ends the conversation. */
export function endCall() {
  conversation?.end();
}

/** Ends the conversation if it talks in `chatId`, as that chat is archived or deleted. */
export function endCallIn(chatId: string) {
  if (snapshot.active && snapshot.chatId === chatId) endCall();
}

export function setCallMuted(muted: boolean) {
  if (!conversation) return;
  conversation.setMuted(muted);
  set({ muted });
}

/** Folds the call into the header's badge, or opens its card again. */
export function setCallFolded(folded: boolean) {
  if (snapshot.active && snapshot.folded !== folded) set({ folded });
}

/** The guardian has read why the last conversation ended. */
export function dismissCallStopped() {
  if (snapshot.stopped) set({ stopped: null, stoppedIn: null });
}

/** Puts `field` on the page; the returned function takes it off. */
export function attachCallField(field: VoiceCallField): () => void {
  fields.add(field);
  set({});
  return () => {
    fields.delete(field);
    set({});
  };
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The conversation's state, read in render. */
export function useVoiceCall(): VoiceCallState {
  return useSyncExternalStore(subscribe, () => snapshot);
}

/**
 * One value picked from the conversation's state, read in render. The caller
 * renders again only when that value changes, not on each word Rome hears.
 * `pick` returns a plain value, such as a boolean or a string.
 */
export function useVoiceCallSelect<T>(pick: (call: VoiceCallState) => T): T {
  return useSyncExternalStore(subscribe, () => pick(snapshot));
}

/** Tests only: ends any conversation and forgets every field. */
export function resetVoiceCallForTests() {
  conversation?.end();
  conversation = null;
  fields.clear();
  snapshot = IDLE;
  for (const listener of listeners) listener();
}

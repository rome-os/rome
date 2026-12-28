// One voice conversation: microphone audio goes to Rome's
// `/ws/voice-conversation` socket, and Rome sends back its state and the
// reply's audio. Rome does the listening, the turns and the speaking; the
// page only records and plays. Messages are in
// `@rome/api-types/voice-conversation`.

import {
  VOICE_CONVERSATION_ALIVE_INTERVAL_MS,
  VOICE_CONVERSATION_SOCKET_PATH,
  type VoiceConversationClientMessage,
  type VoiceConversationState,
  voiceConversationEndReasonSchema,
  voiceConversationServerMessageSchema,
  voiceConversationStopReasonSchema,
} from "@rome/api-types/voice-conversation";
import { z } from "zod";
import { type Microphone, openMicrophone } from "@/lib/voice-input/microphone";
import { createPcmPlayer, type PcmPlayer } from "./player";

/** Why a conversation ended without the guardian's end. */
export const conversationStopReasonSchema = z.enum([
  ...voiceConversationStopReasonSchema.options,
  // Rome hung up a call no one spoke on: nothing went wrong.
  ...voiceConversationEndReasonSchema.options,
  "microphone-blocked",
  "microphone-missing",
  "microphone-failed",
  "connection-lost",
]);
export type ConversationStopReason = z.infer<typeof conversationStopReasonSchema>;

export interface ConversationHandlers {
  /** Rome's state changed: listening, thinking or speaking. */
  onState(state: VoiceConversationState): void;
  /**
   * Called once, last. `reason` is null when the guardian ended it, by End or
   * by saying goodbye. `unsent`
   * is what Rome heard of the guardian's turn and never sent, as the turn had
   * not ended. It is empty when the turn began while Rome spoke or just after,
   * when it may be Rome's own voice, unless Rome stopped speaking for it.
   */
  onEnded(reason: ConversationStopReason | null, unsent: string): void;
  /** True while the browser asks the guardian for the microphone, false once answered. */
  onAsking?(asking: boolean): void;
  /** What Rome has heard of the guardian's turn, not sent yet. Empty once the turn is sent. */
  onHeard?(text: string): void;
  /** Rome sent the guardian's turn to the chat as the message `inputId`. */
  onTurn?(text: string, inputId: string): void;
  /**
   * A sentence of the reply, as its audio starts here. `own` is a line of
   * Rome's own, which is in no message of the chat.
   */
  onCaption?(text: string, own: boolean): void;
  /**
   * The audio so far has played here. `ended`: Rome has nothing more to say to
   * this turn, or was stopped; otherwise it may go on after some work.
   */
  onPlayed?(ended: boolean): void;
  /** True once the connection is lost and the page calls again, false once Rome has answered. */
  onReconnecting?(reconnecting: boolean): void;
}

export interface VoiceConversation {
  /** Ends the conversation. `onEnded` follows with null. */
  end(): void;
  /** While muted, no microphone audio leaves the page. */
  setMuted(muted: boolean): void;
}

/** The parts of a browser `WebSocket` a conversation uses, so tests can stand one in. */
export type ConversationSocket = Pick<
  WebSocket,
  "send" | "close" | "readyState" | "onopen" | "onmessage" | "onclose" | "onerror"
>;

export interface ConversationDeps {
  openMicrophone(onAudio: (chunk: ArrayBuffer) => void, onAsk?: () => void): Promise<Microphone>;
  openSocket(): ConversationSocket;
  createPlayer(): PcmPlayer;
}

// Silence from Rome this long means the connection is gone: Rome says it is
// there every second while the socket is open.
const QUIET_LIMIT_MS = VOICE_CONVERSATION_ALIVE_INTERVAL_MS * 3;
// Opening the socket may take longer on a slow mobile network, so it gets
// this long before the quiet limit applies.
const OPEN_LIMIT_MS = 10_000;
// A call Rome has answered calls again this long after its connection is lost,
// this often, as the iOS app does. The server keeps the meeting a little longer.
const RECONNECT_WITHIN_MS = 30_000;
const RECONNECT_EVERY_MS = 1_000;

// Rome's own voice can still be heard this long after its audio, as Rome allows on its side.
const ECHO_TAIL_MS = 2_000;

// The socket states `WebSocket.CONNECTING` and `WebSocket.OPEN`, without needing the global.
const CONNECTING = 0;
const OPEN = 1;

const STOP: VoiceConversationClientMessage = { type: "stop" };

function socketUrl(): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}${VOICE_CONVERSATION_SOCKET_PATH}`;
}

const browserDeps: ConversationDeps = {
  openMicrophone,
  openSocket: () => {
    const socket = new WebSocket(socketUrl());
    socket.binaryType = "arraybuffer";
    return socket;
  },
  createPlayer: createPcmPlayer,
};

/**
 * Starts a voice conversation in `chat`: a chat's id, or, for a draft, what
 * creates the chat and answers its id. Call it from the guardian's click, so
 * the reply may play.
 */
export function startVoiceConversation(
  chat: string | (() => Promise<string>),
  handlers: ConversationHandlers,
  deps: ConversationDeps = browserDeps,
): VoiceConversation {
  let done = false;
  let muted = false;
  let microphone: Microphone | null = null;
  let socket: ConversationSocket | null = null;
  // Opened now, from the guardian's click, so the browser lets it play.
  const player = deps.createPlayer();
  // The reply's sample rate, once Rome names it.
  let sampleRate = 0;
  // When Rome first answered, and, while the page calls again, what gives up.
  let answeredAt: number | null = null;
  let giveUp: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let quietTimer: ReturnType<typeof setTimeout> | null = null;
  // What Rome heard of the guardian's turn so far, and whether it may be Rome's own voice.
  let unsent = "";
  let mayBeEcho = false;
  // What it had heard as the connection was lost, until a later turn goes.
  let heardBefore = "";
  const keepHeard = () => {
    if (!mayBeEcho) heardBefore = `${heardBefore} ${unsent}`.trim();
    unsent = "";
  };
  let speaking = false;
  // Until when what is heard may be Rome's own voice, once it stops speaking.
  let echoUntil = 0;
  const heardSoFar = (text: string) => {
    if (!unsent.trim()) mayBeEcho = speaking || Date.now() < echoUntil;
    unsent = text;
    handlers.onHeard?.(text);
  };
  // Each caption waits for its sentence's first audio, then for the audio
  // queued before it. The reply has played once the audio queued here has:
  // Rome's state follows the audio it sent, which can be well ahead after a
  // network stall.
  let waitingCaption: { text: string; own: boolean } | null = null;
  const captionTimers = new Set<ReturnType<typeof setTimeout>>();
  let played: ReturnType<typeof setTimeout> | null = null;
  const stopPlayed = () => {
    if (played) clearTimeout(played);
    played = null;
  };
  const clearCaptions = () => {
    waitingCaption = null;
    for (const timer of captionTimers) clearTimeout(timer);
    captionTimers.clear();
    stopPlayed();
  };
  // A caption comes before its sentence's audio, which may still be in the making.
  const captionNext = (text: string, own: boolean) => {
    stopPlayed();
    waitingCaption = { text, own };
  };
  // Audio after a caption is its sentence's, and plays after the audio queued so far.
  const playReply = (chunk: ArrayBuffer) => {
    const caption = waitingCaption;
    if (caption) {
      waitingCaption = null;
      const timer = setTimeout(() => {
        captionTimers.delete(timer);
        handlers.onCaption?.(caption.text, caption.own);
      }, player.ahead() * 1000);
      captionTimers.add(timer);
    }
    player.play(chunk, sampleRate);
  };
  const stateChanged = (state: VoiceConversationState) => {
    if (speaking && state !== "speaking") echoUntil = Date.now() + ECHO_TAIL_MS;
    speaking = state === "speaking";
    handlers.onState(state);
    stopPlayed();
    // Rome thinks between sentences too; only once it listens has the reply ended.
    const ended = state === "listening";
    if (ended) waitingCaption = null;
    // A sentence announced and not heard yet is still to come.
    if (state === "speaking" || waitingCaption) return;
    played = setTimeout(() => {
      played = null;
      handlers.onPlayed?.(ended);
    }, player.ahead() * 1000);
  };
  // The guardian's turn went to the chat: its words leave the page, and the last reply's too.
  const turnSent = (text: string, inputId: string) => {
    unsent = "";
    heardBefore = "";
    clearCaptions();
    handlers.onHeard?.("");
    handlers.onPlayed?.(true);
    handlers.onTurn?.(text, inputId);
  };
  // The guardian spoke over the reply: what has not played goes, and its words
  // with it. What Rome hears now is the guardian's.
  const dropUnplayed = () => {
    player.clear();
    mayBeEcho = false;
    clearCaptions();
    handlers.onPlayed?.(true);
  };

  // Lets go of the socket: nothing it still does reaches the conversation.
  const dropSocket = () => {
    if (quietTimer) clearTimeout(quietTimer);
    if (!socket) return;
    socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
    if (socket.readyState === CONNECTING || socket.readyState === OPEN) socket.close();
    socket = null;
  };

  const teardown = () => {
    done = true;
    microphone?.close();
    player.close();
    clearCaptions();
    if (retryTimer) clearTimeout(retryTimer);
    if (giveUp) clearTimeout(giveUp);
    window.removeEventListener("offline", lost);
    dropSocket();
  };
  const finish = (reason: ConversationStopReason | null) => {
    if (done) return;
    teardown();
    keepHeard();
    handlers.onEnded(reason, heardBefore);
  };
  // The connection is gone. A call Rome never answered ends; one it did goes
  // on: the page calls again, and what Rome was saying is left to the chat.
  function lost() {
    if (done) return;
    if (answeredAt === null) return finish("connection-lost");
    dropSocket();
    const first = giveUp === null;
    if (first) {
      // Whatever a new connection says, short of Rome answering on it.
      giveUp = setTimeout(() => finish("connection-lost"), RECONNECT_WITHIN_MS);
      player.clear();
      clearCaptions();
      speaking = false;
      keepHeard();
      handlers.onHeard?.("");
      handlers.onPlayed?.(true);
      handlers.onReconnecting?.(true);
    }
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = setTimeout(() => connect(), first ? 0 : RECONNECT_EVERY_MS);
  }
  const heardFromRome = (limit = QUIET_LIMIT_MS) => {
    if (quietTimer) clearTimeout(quietTimer);
    quietTimer = setTimeout(lost, limit);
  };
  window.addEventListener("offline", lost);
  const send = (message: VoiceConversationClientMessage) => socket?.send(JSON.stringify(message));
  // Opens the socket, once the microphone and the chat are known.
  let connect = () => {};
  // Tells Rome the call is over on a connection made for that, as none is open.
  // Should it not open either, Rome ends the call by itself a little later.
  let hangUpLate = () => {};

  let asking = false;
  void deps
    .openMicrophone(
      (chunk) => {
        if (done || muted) return;
        // While the page calls again, the audio is dropped, not held, until Rome is ready.
        if (socket?.readyState === OPEN && giveUp === null) socket.send(chunk);
      },
      () => {
        if (done) return;
        asking = true;
        handlers.onAsking?.(true);
      },
    )
    .then(async (opened) => {
      if (asking) handlers.onAsking?.(false);
      if (done) {
        opened.close();
        return;
      }
      microphone = opened;
      // A draft's chat is created once the microphone is on, so a refused microphone leaves no empty chat.
      let chatId: string;
      try {
        chatId = typeof chat === "string" ? chat : await chat();
      } catch {
        finish("chat-refused");
        return;
      }
      if (done) return;
      const onMessage = (event: MessageEvent) => {
        heardFromRome();
        if (typeof event.data !== "string") {
          if (event.data instanceof ArrayBuffer && sampleRate) playReply(event.data);
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(event.data);
        } catch {
          return;
        }
        const message = voiceConversationServerMessageSchema.safeParse(parsed);
        if (!message.success) return;
        const data = message.data;
        if (data.type === "ready") {
          sampleRate = data.sampleRate;
          answeredAt ??= Date.now();
          if (giveUp) {
            clearTimeout(giveUp);
            giveUp = null;
            handlers.onReconnecting?.(false);
          }
        } else if (data.type === "state") stateChanged(data.state);
        else if (data.type === "heard") heardSoFar(`${data.settled}${data.pending}`);
        else if (data.type === "turn") turnSent(data.text, data.inputId);
        else if (data.type === "caption") captionNext(data.text, data.own ?? false);
        else if (data.type === "clear") dropUnplayed();
        else if (data.type === "ended") finish(data.reason ?? null);
        else if (data.type === "error") {
          // While the page calls again, Rome itself may still be without a network.
          const speechFailed =
            data.reason === "listening-failed" || data.reason === "speaking-failed";
          if (giveUp && speechFailed) lost();
          else finish(data.reason);
        }
      };
      const opener = (): VoiceConversationClientMessage => ({
        type: "start",
        chatId,
        sampleRate: opened.sampleRate,
        // The same call goes on.
        ...(answeredAt === null ? {} : { elapsedMs: Date.now() - answeredAt }),
      });
      hangUpLate = () => {
        const last = deps.openSocket();
        last.onopen = () => {
          for (const message of [opener(), STOP]) last.send(JSON.stringify(message));
        };
      };
      connect = () => {
        const opening = deps.openSocket();
        socket = opening;
        heardFromRome(OPEN_LIMIT_MS);
        opening.onopen = () => {
          heardFromRome();
          send(opener());
        };
        opening.onmessage = onMessage;
        opening.onclose = opening.onerror = lost;
      };
      connect();
    })
    .catch((error: unknown) => {
      if (asking) handlers.onAsking?.(false);
      const name = error instanceof DOMException ? error.name : "";
      finish(
        name === "NotAllowedError" || name === "SecurityError"
          ? "microphone-blocked"
          : name === "NotFoundError" || name === "OverconstrainedError"
            ? "microphone-missing"
            : "microphone-failed",
      );
    });

  return {
    end() {
      if (done) return;
      if (socket?.readyState === OPEN) send(STOP);
      else if (answeredAt !== null) hangUpLate();
      finish(null);
    },
    setMuted(next) {
      muted = next;
    },
  };
}

// The voice conversation socket. The client streams microphone audio up and
// plays what comes down. Rome listens on a transcription stream with endpoint
// detection, and `conversation.ts` sends each turn to the chat and speaks the
// reply. Messages are in `@rome/api-types/voice-conversation`. A person
// connects only while Rome Cloud lets the guardian's account use voice input.
// Rome keeps no audio: frames go straight to the provider.

import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { type RawData, WebSocket, WebSocketServer } from "ws";
import {
  VOICE_CONVERSATION_ALIVE_INTERVAL_MS,
  VOICE_CONVERSATION_SOCKET_PATH,
  type VoiceConversationServerMessage,
  type VoiceConversationStopReason,
  voiceConversationClientMessageSchema,
} from "@rome/api-types/voice-conversation";
import { LIVE_EVENTS_CLIENT_HEADER, PHONE_CLIENT } from "@rome/api-types/live-events";
import {
  runWithSessionActor,
  type SessionActor,
  sessionOwnerKey,
} from "../access/session-actor.js";
import type { DashboardAllowList } from "../access/team.js";
import { gateUpgrade } from "../access/ws-guardian-gate.js";
import type { DrizzleDb } from "../db/index.js";
import { rejectUpgrade } from "../lib/ws-upgrade.js";
import { createLogger } from "../logger.js";
import type { TranscriptionUsageSink } from "../usage/recorder.js";
import type { TranscriptionStream } from "../voice-input/transcriber.js";
import type { ListeningSource, VoiceInputSource } from "../voice-input/voice-input-source.js";
import { readVoiceTerms } from "../voice-input/voice-terms.js";
import type { SpeakerSource } from "../voice-output/speaker-source.js";
import type { SpeakingChanges } from "../voice-output/speaking-settings.js";
import { liveCall } from "./live/call.js";
import type { LiveSource } from "./live/source.js";
import { createConversation, type ReplyTurn } from "./conversation.js";
import type { AddedMessage } from "./delivered-reply.js";
import { TIME_LEFT_WARNING_MS } from "./idle.js";
import type { Meeting, MeetingLine } from "./meeting.js";
import type { OverSpeechJudge } from "./over-speech.js";

const log = createLogger("voice-conversation");

// A 16 kHz mono frame of a few hundred milliseconds is about 10 KB.
const MAX_FRAME_BYTES = 256 * 1024;
// Bounds what one forgotten conversation costs. Rome Cloud's listening session lasts no longer.
const MAX_CONVERSATION_MS = 30 * 60 * 1000;
// A microphone delivers audio no faster than real time. The slack covers
// frames that arrive in a burst after a network stall.
const AUDIO_SLACK_MS = 5_000;

export interface VoiceConversationDeps {
  live?: {
    source: LiveSource;
    ownerOfChat(chatId: string): Promise<string | null>;
    resume?: (chatId: string, actor: SessionActor) => boolean | undefined;
    handoff(chatId: string, prompt: string, actor: SessionActor): Promise<boolean>;
    store(
      chatId: string,
      role: "user" | "assistant",
      id: string,
      text: string,
      actor: SessionActor,
    ): Promise<void>;
  };
  /** Where listening sessions come from: the same Rome Cloud sessions dictation uses. */
  listening: Pick<VoiceInputSource, "open">;
  speaker: SpeakerSource;
  /** The voice and speed picked in Settings, read as each conversation starts. */
  speaking?: () => Promise<{ voice?: string; speed?: number } | undefined>;
  /** A voice or speed picked while a conversation runs, which it speaks in from its next sentence. */
  speakingChanges?: Pick<SpeakingChanges, "subscribe">;
  /** Whether `chatId` can take spoken turns from the ambient session actor, asked before any session opens. */
  canTalkIn(chatId: string): Promise<boolean>;
  /** Sends the speaker's turn into `chatId` as the message `inputId`, and resolves with the turn that answers it. `signal` aborts once the conversation stops waiting. `opening` opens the turn's prompt, for that turn only. */
  send(
    chatId: string,
    text: string,
    inputId: string,
    signal: AbortSignal,
    opening?: string,
  ): Promise<ReplyTurn>;
  /** Begins the meeting a call in `chatId` is, as it starts, or goes on with it. */
  meet?: (chatId: string, actor: SessionActor | undefined, line: MeetingLine) => Meeting;
  /** Ends the meeting they are in in `chatId`, if any, as they hang up before `meet`. */
  hangUp?: (chatId: string, actor: SessionActor | undefined) => void;
  /** Calls `listener` with each message an agent's turn adds to any chat, and returns the unsubscribe. */
  watch?: (listener: (message: AddedMessage) => void) => () => void;
  usage?: TranscriptionUsageSink | null;
  /**
   * Opens a judge for one conversation, of what words said while Rome answers
   * mean. Without one, a few words stop the reply.
   */
  judges?: () => OverSpeechJudge;
  voiceTerms?: () => Promise<string[]>;
  maxConversationMs?: number;
  /**
   * Counts the person as following `chatId`, as their phone showing it does:
   * the Concierge does not push what it says there. Held only while the reply
   * to a spoken turn is read, since they hear that, and released after:
   * what else the chat gets pushes as usual. Returns the release. `owner` is
   * their chat owner key. Only a phone's conversation follows, as only a
   * phone's live-events socket watches.
   */
  follow?: (owner: string, chatId: string) => () => void;
}

/**
 * Serves `/ws/voice-conversation` to the team while Rome Cloud lets the
 * guardian's account use voice input, the list the microphone follows.
 * Otherwise the path answers 404, as no client offers the conversation. Rome
 * Cloud is asked only once the caller is proven to be on the team.
 */
export function attachVoiceConversationServer(
  httpServer: Server,
  db: DrizzleDb,
  deps: VoiceConversationDeps & {
    listening: Pick<VoiceInputSource, "open" | "info" | "available">;
    dashboardAccess: DashboardAllowList;
  },
): { close(): void } {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });

  httpServer.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
    if (url.pathname !== VOICE_CONVERSATION_SOCKET_PATH) return;
    socket.on("error", () => socket.destroy());
    // Not signed in to Rome Cloud: no voice at all, known without asking it.
    if (!deps.listening.available()) {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }
    void gateUpgrade(req, socket, db, deps.dashboardAccess)
      .then(async (actor) => {
        if (!actor || socket.destroyed) return;
        // Only now, for a proven team member, ask Rome Cloud's list.
        const { available } = await deps.listening.info();
        if (socket.destroyed) return;
        if (!available) return rejectUpgrade(socket, 404, "Not Found");
        // The phone app marks its sockets as it marks its live-events socket.
        const { follow, ...rest } = deps;
        const phone = req.headers[LIVE_EVENTS_CLIENT_HEADER] === PHONE_CLIENT;
        const served = { ...rest, ...(phone && follow ? { follow } : {}) };
        wss.handleUpgrade(req, socket, head, (ws) => serve(ws, served, actor));
      })
      .catch((err) => {
        log.error("voice conversation upgrade failed", {
          error: err instanceof Error ? err.message : String(err),
        });
        rejectUpgrade(socket, 500, "Internal Server Error");
      });
  });

  return {
    close() {
      for (const client of wss.clients) client.terminate();
      wss.close();
    },
  };
}

/** Runs one conversation over `ws`, for `actor`. Exported for tests. */
export function serve(ws: WebSocket, deps: VoiceConversationDeps, actor?: SessionActor): void {
  let closed = false;
  let starting = false;
  let live: ReturnType<typeof liveCall> | null = null;
  let stream: TranscriptionStream | null = null;
  let listening: { source: ListeningSource; sampleRate: number; startedAt: number } | null = null;
  // Audio that came while listening opened, in order.
  const early: Uint8Array[] = [];
  let pace: { since: number; sampleRate: number } | null = null;
  let bytes = 0;
  let alive: ReturnType<typeof setInterval> | null = null;
  let limit: ReturnType<typeof setTimeout> | null = null;
  let warning: ReturnType<typeof setTimeout> | null = null;
  // Each spoken turn's hold on the chat, until its reply is read.
  const following = new Set<() => void>();
  let chatId: string | null = null;
  // Where the speech heard so far ends, in the stream's audio.
  let spokeUntilMs = 0;
  // Opened once the conversation starts, for a chat that takes spoken turns.
  let judge: OverSpeechJudge | null = null;
  // How it speaks: as picked when it starts, then as picked while it runs.
  let speaking: { voice?: string; speed?: number } = {};
  const unfollowSpeaking =
    deps.speakingChanges?.subscribe((picked) => {
      speaking = picked;
    }) ?? (() => {});
  let stopWatching: (() => void) | null = null;
  // The meeting this call is, from the moment it is ready.
  let meeting: Meeting | null = null;

  const reply = (message: VoiceConversationServerMessage) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  };

  // Holds `chatId` as followed for the person, once, until the release.
  const follow = (to: string): (() => void) => {
    const owner = sessionOwnerKey(actor);
    if (!owner || !deps.follow) return () => {};
    const stop = deps.follow(owner, to);
    let held = true;
    const release = () => {
      if (!held) return;
      held = false;
      following.delete(release);
      stop();
    };
    following.add(release);
    return release;
  };

  const conversation = createConversation({
    send: (text, inputId, signal) => {
      const to = chatId;
      if (!to) return Promise.reject(new Error("no chat"));
      // They hear this turn's reply: the Concierge does not also push it.
      const release = follow(to);
      signal.addEventListener("abort", release, { once: true });
      const opening = meeting?.opening();
      const sent = actor
        ? runWithSessionActor(actor, () => deps.send(to, text, inputId, signal, opening))
        : deps.send(to, text, inputId, signal, opening);
      return sent.then(
        (turn) => heardThrough(turn, release),
        (err: unknown) => {
          release();
          throw err;
        },
      );
    },
    message: (message) => {
      if (!closed) reply(message);
    },
    audio: (pcm) => {
      if (!closed && ws.readyState === WebSocket.OPEN) ws.send(pcm, { binary: true });
    },
    fail: (reason) => close({ type: "error", reason }),
    // The guardian said goodbye, or no one spoke: the client shows no fault.
    end: (reason) => close(reason ? { type: "ended", reason } : { type: "ended" }),
    ...(deps.judges
      ? {
          judge: (heard: string, saying: readonly string[], finished: boolean) =>
            judge
              ? judge.judge(heard, saying, finished)
              : Promise.reject(new Error("No judge yet")),
        }
      : {}),
  });

  // Every listening session is a Rome Cloud session, so each one reports.
  const reportUsage = (status: string) => {
    if (!listening || !deps.usage) return;
    const { transcriber, romeCloudSessionId } = listening.source;
    deps.usage.recordTranscription({
      sessionId: romeCloudSessionId,
      provider: transcriber.providerId,
      model: transcriber.model,
      // PCM s16le mono: two bytes a sample. Only what reached the provider.
      seconds: Math.round(((stream?.sentBytes ?? 0) / 2 / listening.sampleRate) * 10) / 10,
      status,
      durationMs: Date.now() - listening.startedAt,
    });
  };

  const settle = (outcome: string) => {
    // Hung up, a goodbye, no one speaking and the time limit end the meeting.
    // A lost connection keeps it open a moment, and a failure does not.
    meeting?.leave(
      outcome === "ended" || outcome === "time-limit"
        ? "ended"
        : outcome === "client-closed"
          ? "lost"
          : "failed",
    );
    unfollowSpeaking();
    for (const release of [...following]) release();
    stopWatching?.();
    stopWatching = null;
    if (alive) clearInterval(alive);
    if (limit) clearTimeout(limit);
    if (warning) clearTimeout(warning);
    live?.close();
    conversation.close();
    judge?.close();
    stream?.abort();
    log.info("voice conversation ended", { outcome, bytes });
    reportUsage(outcome);
  };

  function close(
    last: VoiceConversationServerMessage,
    outcome: string = last.type === "error" ? last.reason : last.type,
  ) {
    if (closed) return;
    closed = true;
    reply(last);
    ws.close(1000);
    settle(outcome);
  }
  const fail = (reason: VoiceConversationStopReason) => close({ type: "error", reason });

  // Counts one frame, or ends the conversation when the client sends audio
  // faster than a microphone records it.
  const accept = (chunk: Uint8Array): boolean => {
    if (!pace) return false;
    const allowed = (pace.sampleRate * 2 * (Date.now() - pace.since + AUDIO_SLACK_MS)) / 1000;
    if (bytes + chunk.byteLength > allowed) {
      fail("bad-request");
      return false;
    }
    bytes += chunk.byteLength;
    return true;
  };

  async function begin(sampleRate: number, elapsedMs?: number) {
    starting = true;
    // A chat that cannot take spoken turns is refused before any paid session opens.
    const to = chatId;
    if (!to) return fail("chat-refused");
    const canTalk = actor
      ? await runWithSessionActor(actor, () => deps.canTalkIn(to))
      : await deps.canTalkIn(to);
    if (!canTalk) return fail("chat-refused");
    if (closed) return;
    const waiting: AddedMessage[] = [];
    const owner = sessionOwnerKey(actor);
    // A backend retry with no linked prompt acts for the chat owner. Classic
    // links the caller's input to its turn even in someone else's chat.
    let openingLive = Boolean(
      owner && deps.live && sampleRate === 16000 && owner === (await deps.live.ownerOfChat(to)),
    );
    if (closed) return;
    stopWatching =
      deps.watch?.((message) => {
        if (message.sessionId !== to) return;
        if (openingLive) waiting.push(message);
        else if (live) live.arrived(message);
        else conversation.arrived(message);
      }) ?? null;
    const pilot = deps.live;
    if (openingLive && pilot && actor && owner) {
      // An explicit resume with no meeting record stays on Classic.
      const resume = pilot.resume?.(to, actor) ?? (elapsedMs === undefined ? undefined : false);
      const socket = await (resume === undefined
        ? pilot.source.open(owner)
        : pilot.source.open(owner, resume)
      ).catch(() => null);
      openingLive = false;
      if (closed) {
        socket?.close();
        return;
      }
      if (socket && socket.readyState === WebSocket.OPEN) {
        follow(to);
        live = liveCall(socket, {
          reply,
          audio: (data) => {
            if (!closed && ws.readyState === WebSocket.OPEN) ws.send(data, { binary: true });
          },
          end: (reason) => close(reason ? { type: "ended", reason } : { type: "ended" }),
          fail: () => fail("listening-failed"),
          store: (role, id, text) => pilot.store(to, role, id, text, actor),
          handoff: (prompt) => pilot.handoff(to, prompt, actor),
        });
        starting = false;
        ready(to, 24000, elapsedMs);
        for (const chunk of early.splice(0)) live.audio(chunk);
        for (const message of waiting.splice(0)) live.arrived(message);
        return;
      }
      for (const message of waiting.splice(0)) conversation.arrived(message);
    }
    speaking = (await (deps.speaking ?? (async () => undefined))()) ?? {};
    const spoken = await deps.speaker.open(conversation.speakerListener, {
      voice: () => speaking.voice,
      speed: () => speaking.speed,
    });
    if (closed) {
      if (spoken.ok) spoken.session.close();
      return;
    }
    if (!spoken.ok) {
      log.warn("voice conversation cannot speak", { reason: spoken.reason });
      return fail(spoken.reason === "not-configured" ? "unavailable" : "speaking-failed");
    }
    conversation.attach(spoken.session);
    judge = deps.judges?.() ?? null;
    const [opened, terms] = await Promise.all([
      deps.listening.open(),
      Promise.resolve()
        .then(() => (deps.voiceTerms ?? readVoiceTerms)())
        .catch(() => [] as string[]),
    ]);
    starting = false;
    if (closed) return;
    if (!opened.ok) {
      log.warn("voice conversation cannot listen", { reason: opened.reason });
      return fail("listening-failed");
    }
    listening = { source: opened.source, sampleRate, startedAt: Date.now() };
    stream = opened.source.transcriber.open(
      { sampleRate, mode: "conversation", ...(terms.length ? { terms } : {}) },
      {
        onText: (settled, pending, untilMs) => {
          if (untilMs !== undefined) spokeUntilMs = Math.max(spokeUntilMs, untilMs);
          conversation.heard(settled, pending);
        },
        onEndpoint: () => {
          // PCM s16le mono: two bytes a sample.
          const listenedMs = ((stream?.sentBytes ?? 0) / 2 / sampleRate) * 1000;
          log.info("voice turn ended", {
            pauseMs: Math.max(0, Math.round(listenedMs - spokeUntilMs)),
          });
          conversation.endpoint();
        },
        onEnd: () => close({ type: "ended" }),
        onFailure: (failure, detail) => {
          log.warn("voice conversation provider failed", { failure, detail });
          fail(failure === "expired" ? "time-limit" : "listening-failed");
        },
      },
    );
    for (const chunk of early.splice(0)) stream.sendAudio(chunk);
    log.info("voice conversation started", {
      sessionId: opened.source.romeCloudSessionId,
      sampleRate,
      termCount: terms.length,
    });
    ready(to, spoken.session.format.sampleRate, elapsedMs);
  }

  function ready(to: string, rate: number, elapsedMs?: number) {
    meeting =
      deps.meet?.(to, actor, {
        ...(live ? { liveContext: live.context } : {}),
        ...(elapsedMs === undefined ? {} : { elapsedMs }),
        // The person called again, as after a drop this side has not noticed.
        replaced: () => close({ type: "ended" }, "replaced"),
      }) ?? null;
    // The limit is the call's, not this connection's.
    const longest = deps.maxConversationMs ?? MAX_CONVERSATION_MS;
    const left = (meeting?.startedAt ?? Date.now()) + longest - Date.now();
    limit = setTimeout(() => fail("time-limit"), left);
    // Rome says a minute before the limit that the call is nearly over.
    if (left > TIME_LEFT_WARNING_MS) {
      warning = setTimeout(
        () => (live ? live.warn() : conversation.timeNearlyUp()),
        left - TIME_LEFT_WARNING_MS,
      );
    }
    reply({ type: "ready", sampleRate: rate });
    if (!live) conversation.ready();
    reply({ type: "state", state: "listening" });
  }

  ws.on("message", (data: RawData, isBinary) => {
    if (closed) return;
    if (isBinary) {
      if (!starting && !stream && !live) return fail("bad-request");
      const chunk = toBytes(data);
      if (!accept(chunk)) return;
      if (live) return live.audio(chunk);
      conversation.listened();
      if (stream) stream.sendAudio(chunk);
      else early.push(chunk);
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(data.toString());
    } catch {
      return fail("bad-request");
    }
    const message = voiceConversationClientMessageSchema.safeParse(parsed);
    if (!message.success) return fail("bad-request");
    if (message.data.type === "stop") {
      if (!meeting && chatId) deps.hangUp?.(chatId, actor);
      return close({ type: "ended" });
    }
    if (starting || stream || live) return fail("bad-request");
    chatId = message.data.chatId;
    pace = { since: Date.now(), sampleRate: message.data.sampleRate };
    alive = setInterval(() => reply({ type: "alive" }), VOICE_CONVERSATION_ALIVE_INTERVAL_MS);
    void begin(message.data.sampleRate, message.data.elapsedMs).catch((err: unknown) => {
      log.error("voice conversation could not start", {
        error: err instanceof Error ? err.message : String(err),
      });
      fail("listening-failed");
    });
  });

  ws.on("close", () => {
    if (closed) return;
    closed = true;
    settle("client-closed");
  });
  ws.on("error", () => ws.terminate());
}

function toBytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return data;
}

/** `turn`, releasing `release` once its reply has been read to the end or left. */
function heardThrough(turn: ReplyTurn, release: () => void): ReplyTurn {
  return {
    ...turn,
    events: () => releasing(turn.events(), release),
  };
}

async function* releasing<T>(events: AsyncIterable<T>, release: () => void): AsyncGenerator<T> {
  try {
    yield* events;
  } finally {
    release();
  }
}

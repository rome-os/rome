import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { WebSocket, WebSocketServer } from "ws";
import type { VoiceConversationServerMessage } from "@rome/api-types/voice-conversation";
import { currentSessionActor, type SessionActor } from "../access/session-actor.js";
import type { DrizzleDb } from "../db/index.js";
import type { Transcriber, TranscriptionListener } from "../voice-input/transcriber.js";
import type { SpeakerListener } from "../voice-output/speaker.js";
import type { SpeakerSource, SpeakingChoice } from "../voice-output/speaker-source.js";
import { createSpeakingChanges } from "../voice-output/speaking-settings.js";
import { FAREWELL_LIMIT_MS, type ReplyTurn } from "./conversation.js";
import { IDLE_FAREWELL, MUTED_HANG_UP_MS, TIME_LEFT, TIME_LEFT_WARNING_MS } from "./idle.js";
import type { AddedMessage } from "./delivered-reply.js";
import {
  beginMeeting,
  resumeLive,
  endMeeting,
  MEETING_END_PROMPT,
  MEETING_START_PROMPT,
  type MeetingLine,
  type RunningMeetings,
} from "./meeting.js";
import {
  attachVoiceConversationServer,
  serve,
  type VoiceConversationDeps,
} from "./conversation-server.js";

// Who the upgrade proves the caller to be. Null refuses it as unauthenticated.
const gate = rs.hoisted(() => ({
  caller: null as
    | null
    | { kind: "guardian" }
    | { kind: "visitor"; accountId: string; email: string },
}));
rs.mock("../access/ws-guardian-gate.js", () => ({
  gateUpgrade: async (_req: unknown, socket: import("node:stream").Duplex) => {
    if (gate.caller) return gate.caller;
    socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    return null;
  },
}));

const logged = rs.hoisted(() => [] as { message: string; fields: unknown }[]);
rs.mock("../logger.js", () => ({
  createLogger: () => {
    const write = (message: string, fields?: unknown) => {
      logged.push({ message, fields });
    };
    return { debug: write, info: write, warn: write, error: write };
  },
}));

const servers: Array<{ close(): void }> = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

async function until(check: () => boolean, what = "condition"): Promise<void> {
  for (let i = 0; i < 300 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
  if (!check()) throw new Error(`timed out waiting for ${what}`);
}

/** A transcriber the test speaks through. */
function standInTranscriber() {
  const audio: number[][] = [];
  const opened: object[] = [];
  let listener: TranscriptionListener | null = null;
  let aborted = false;
  const transcriber: Transcriber = {
    place: { provider: "Soniox", host: "stt.example" },
    model: "stt-rt-v6",
    providerId: "soniox",
    open(options, l) {
      opened.push(options);
      listener = l;
      return {
        sendAudio: (chunk) => audio.push([...chunk]),
        finish: () => {},
        abort: () => {
          aborted = true;
        },
        get sentBytes() {
          return audio.flat().length;
        },
      };
    },
  };
  return {
    transcriber,
    audio,
    opened,
    aborted: () => aborted,
    listener: () => {
      if (!listener) throw new Error("not listening");
      return listener;
    },
  };
}

/** A speaker that speaks each sentence as 100 ms of silence at once. */
function standInSpeaker(outcome: "ok" | "not-configured" = "ok") {
  const said: string[] = [];
  const choices: (SpeakingChoice | undefined)[] = [];
  let closed = false;
  const source: SpeakerSource = {
    async open(listener: SpeakerListener, choice) {
      choices.push(choice);
      if (outcome === "not-configured") return { ok: false, reason: "not-configured" };
      return {
        ok: true,
        provider: "soniox",
        session: {
          format: { encoding: "pcm_s16le", sampleRate: 24_000 },
          say(id, text) {
            said.push(text);
            setTimeout(() => {
              listener.onAudio({ sentenceId: id, streamId: "s", pcm: new Uint8Array(4800) });
              listener.onSentenceEnd(id);
            }, 0);
          },
          stop: () => [],
          close: () => {
            closed = true;
          },
        },
      };
    },
  };
  // What each session would speak in now, as its provider asks before a sentence.
  const speaksIn = () =>
    choices.map((choice) => ({
      voice: typeof choice?.voice === "function" ? choice.voice() : choice?.voice,
      speed: typeof choice?.speed === "function" ? choice.speed() : choice?.speed,
    }));
  return { source, said, choices, speaksIn, closed: () => closed };
}

const replyOf = (text: string): ReplyTurn => ({
  events: () => ({
    async *[Symbol.asyncIterator]() {
      yield { type: "text_delta" as const, content: text };
    },
  }),
});

async function connect(deps: VoiceConversationDeps, actor?: SessionActor) {
  const http: Server = createServer();
  const wss = new WebSocketServer({ server: http });
  wss.on("connection", (ws) => serve(ws, deps, actor));
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  servers.push({
    close: () => {
      for (const client of wss.clients) client.terminate();
      wss.close();
      http.close();
    },
  });
  const client = new WebSocket(`ws://127.0.0.1:${(http.address() as AddressInfo).port}`);
  const messages: VoiceConversationServerMessage[] = [];
  const audio: number[] = [];
  const closed = new Promise<void>((resolve) => client.on("close", () => resolve()));
  client.on("message", (data, isBinary) => {
    if (isBinary) {
      audio.push((data as Buffer).byteLength);
      return;
    }
    const message = JSON.parse(data.toString()) as VoiceConversationServerMessage;
    if (message.type !== "alive") messages.push(message);
  });
  await new Promise<void>((resolve) => client.on("open", () => resolve()));
  return { client, messages, audio, closed };
}

describe("voice conversation socket", () => {
  it("listens for turns, sends each to the chat and streams the spoken reply down", async () => {
    const ear = standInTranscriber();
    const mouth = standInSpeaker();
    const sent: { chatId: string; text: string; actor?: SessionActor }[] = [];
    const inputIds: string[] = [];
    const guardian: SessionActor = { kind: "guardian", userId: "seat", via: "cookie" };
    const usage: { status: string; seconds: number }[] = [];
    const speakingChanges = createSpeakingChanges();
    const { client, messages, audio, closed } = await connect(
      {
        listening: {
          open: async () => ({
            ok: true,
            source: { transcriber: ear.transcriber, romeCloudSessionId: "session-1" },
          }),
        },
        speaker: mouth.source,
        speaking: async () => ({ voice: "Reid", speed: 1.2 }),
        speakingChanges,
        canTalkIn: async () => true,
        send: async (chatId, text, inputId) => {
          inputIds.push(inputId);
          sent.push({ chatId, text, actor: await currentSessionActor() });
          return replyOf("好的，已经合并了。");
        },
        usage: { recordTranscription: (event) => usage.push(event) },
        voiceTerms: async () => ["Rome"],
      },
      guardian,
    );

    client.send(JSON.stringify({ type: "start", chatId: "chat-1", sampleRate: 16_000 }));
    client.send(Buffer.from([1, 2, 3, 4]));
    await until(() => messages.some((m) => m.type === "ready"), "ready");
    expect(messages.slice(0, 2)).toEqual([
      { type: "ready", sampleRate: 24_000 },
      { type: "state", state: "listening" },
    ]);
    expect(ear.opened).toEqual([{ sampleRate: 16_000, mode: "conversation", terms: ["Rome"] }]);
    await until(() => ear.audio.length === 1, "audio relayed");

    ear.listener().onText("合并了吗？", "");
    ear.listener().onEndpoint?.();
    await until(() => audio.length === 1, "reply audio");
    // The turn is the guardian's, as a typed one is.
    expect(sent).toEqual([{ chatId: "chat-1", text: "合并了吗？", actor: guardian }]);
    expect(mouth.said).toEqual(["好的，已经合并了。"]);
    // It speaks in the voice and at the speed picked in Settings.
    expect(mouth.speaksIn()).toEqual([{ voice: "Reid", speed: 1.2 }]);
    // A voice or speed picked during the call, such as by voice, applies from the next sentence.
    speakingChanges.publish({ voice: "Grace", speed: 0.9 });
    expect(mouth.speaksIn()).toEqual([{ voice: "Grace", speed: 0.9 }]);
    expect(audio).toEqual([4800]);
    // The turn names the message it was sent as.
    expect(messages).toContainEqual({ type: "turn", text: "合并了吗？", inputId: inputIds[0] });
    expect(messages).toContainEqual({ type: "caption", text: "好的，已经合并了。" });

    client.send(JSON.stringify({ type: "stop" }));
    await closed;
    expect(messages.at(-1)).toEqual({ type: "ended" });
    expect(ear.aborted()).toBe(true);
    expect(mouth.closed()).toBe(true);
    // An ended call stops following the picks.
    speakingChanges.publish({ voice: "Adrian", speed: 1.3 });
    expect(mouth.speaksIn()).toEqual([{ voice: "Grace", speed: 0.9 }]);
    expect(usage).toEqual([
      expect.objectContaining({ sessionId: "session-1", status: "ended", seconds: 0 }),
    ]);
  });

  it("logs how long each turn's last pause was and when the reply began, and no words", async () => {
    logged.length = 0;
    const ear = standInTranscriber();
    const { client, messages, audio } = await connect({
      listening: {
        open: async () => ({
          ok: true,
          source: { transcriber: ear.transcriber, romeCloudSessionId: "session-1" },
        }),
      },
      speaker: standInSpeaker().source,
      canTalkIn: async () => true,
      send: async () => replyOf("已经合并了。"),
      voiceTerms: async () => [],
    });
    client.send(JSON.stringify({ type: "start", chatId: "chat-1", sampleRate: 16_000 }));
    await until(() => messages.some((m) => m.type === "ready"), "ready");
    // Two seconds of audio, with speech until 1.2 s.
    client.send(Buffer.alloc(64_000));
    await until(() => ear.audio.length === 1, "audio relayed");
    ear.listener().onText("合并了吗？", "", 1200);
    ear.listener().onEndpoint?.();
    await until(() => audio.length === 1, "reply audio");

    expect(logged).toContainEqual({ message: "voice turn ended", fields: { pauseMs: 800 } });
    expect(logged).toContainEqual({
      message: "voice reply started",
      fields: { ms: expect.any(Number), heldMs: 0 },
    });
    expect(JSON.stringify(logged)).not.toContain("合并");
  });

  it("says a farewell and ends as the guardian's own end once they say goodbye", async () => {
    const ear = standInTranscriber();
    const mouth = standInSpeaker();
    const sent: string[] = [];
    const { client, messages, audio, closed } = await connect({
      listening: {
        open: async () => ({
          ok: true,
          source: { transcriber: ear.transcriber, romeCloudSessionId: "session-1" },
        }),
      },
      speaker: mouth.source,
      canTalkIn: async () => true,
      send: async (_chatId, text) => {
        sent.push(text);
        return replyOf("好的。");
      },
      voiceTerms: async () => [],
    });

    client.send(JSON.stringify({ type: "start", chatId: "chat-1", sampleRate: 16_000 }));
    await until(() => messages.some((m) => m.type === "ready"), "ready");
    ear.listener().onText("好的，拜拜。", "");
    ear.listener().onEndpoint?.();
    await closed;
    expect(sent).toEqual([]);
    expect(mouth.said).toEqual(["好，再见。"]);
    expect(audio).toEqual([4800]);
    expect(messages.at(-1)).toEqual({ type: "ended" });
    expect(mouth.closed()).toBe(true);
  });

  it("says a minute before the time limit that the call is nearly over", async () => {
    const ear = standInTranscriber();
    const mouth = standInSpeaker();
    const { client, messages, closed } = await connect({
      listening: {
        open: async () => ({
          ok: true,
          source: { transcriber: ear.transcriber, romeCloudSessionId: "session-1" },
        }),
      },
      speaker: mouth.source,
      canTalkIn: async () => true,
      send: async () => replyOf("好的。"),
      voiceTerms: async () => [],
      maxConversationMs: TIME_LEFT_WARNING_MS + 100,
    });

    client.send(JSON.stringify({ type: "start", chatId: "chat-1", sampleRate: 16_000 }));
    await until(() => mouth.said.length === 1, "time left said");
    expect(mouth.said).toEqual([TIME_LEFT.en]);
    // The caption reaches the client over the socket after the line is said.
    await until(() => messages.some((m) => m.type === "caption"), "caption");
    expect(messages).toContainEqual({ type: "caption", text: TIME_LEFT.en, own: true });
    client.send(JSON.stringify({ type: "stop" }));
    await closed;
  });

  it("hangs up a call no one speaks on, telling the client why", async () => {
    // The conversation's clock and timers are fake from its start; the socket's I/O is real.
    rs.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    // Lets the socket's I/O run, then moves the fake clock on.
    const pass = async (ms: number) => {
      for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
      await rs.advanceTimersByTimeAsync(ms);
    };
    try {
      const ear = standInTranscriber();
      const mouth = standInSpeaker();
      const { client, messages, closed } = await connect({
        listening: {
          open: async () => ({
            ok: true,
            source: { transcriber: ear.transcriber, romeCloudSessionId: "session-1" },
          }),
        },
        speaker: mouth.source,
        canTalkIn: async () => true,
        send: async () => replyOf("好的。"),
        voiceTerms: async () => [],
      });

      client.send(JSON.stringify({ type: "start", chatId: "chat-1", sampleRate: 16_000 }));
      for (let i = 0; i < 100 && !messages.some((m) => m.type === "ready"); i++) await pass(10);
      expect(messages.some((m) => m.type === "ready")).toBe(true);
      // Muted: no audio comes, so Rome does not ask, and hangs up after 10 minutes.
      await pass(MUTED_HANG_UP_MS);
      expect(mouth.said).toEqual([IDLE_FAREWELL.en]);
      await pass(FAREWELL_LIMIT_MS);
      for (let i = 0; i < 20; i++) await pass(0);
      await closed;
      expect(messages.at(-1)).toEqual({ type: "ended", reason: "idle" });
      expect(mouth.closed()).toBe(true);
    } finally {
      rs.useRealTimers();
    }
  });

  it("ends at once, listening to nothing, when speaking is not set up", async () => {
    let listened = 0;
    const { client, messages, closed } = await connect({
      listening: {
        open: async () => {
          listened++;
          return { ok: false, reason: "service-unavailable" };
        },
      },
      speaker: standInSpeaker("not-configured").source,
      canTalkIn: async () => true,
      send: async () => replyOf(""),
    });
    client.send(JSON.stringify({ type: "start", chatId: "chat-1", sampleRate: 16_000 }));
    await closed;
    expect(messages).toEqual([{ type: "error", reason: "unavailable" }]);
    expect(listened).toBe(0);
  });

  it("opens a judge of words said over the reply once the conversation starts, and closes it at the end", async () => {
    const ear = standInTranscriber();
    let opened = 0;
    let closedJudges = 0;
    const { client, messages, closed } = await connect({
      listening: {
        open: async () => ({
          ok: true,
          source: { transcriber: ear.transcriber, romeCloudSessionId: "session-1" },
        }),
      },
      speaker: standInSpeaker().source,
      canTalkIn: async () => true,
      send: async () => replyOf("好的。"),
      judges: () => {
        opened++;
        return {
          judge: async () => "backchannel",
          close: () => {
            closedJudges++;
          },
        };
      },
    });
    client.send(JSON.stringify({ type: "start", chatId: "chat-1", sampleRate: 16_000 }));
    await until(() => messages.some((m) => m.type === "ready"), "ready");
    expect(opened).toBe(1);
    expect(closedJudges).toBe(0);
    client.send(JSON.stringify({ type: "stop" }));
    await closed;
    expect(closedJudges).toBe(1);
  });

  it("refuses a chat that cannot take spoken turns before opening any session", async () => {
    let listened = 0;
    let spoke = 0;
    const checked: string[] = [];
    const { client, messages, closed } = await connect({
      listening: {
        open: async () => {
          listened++;
          return { ok: false, reason: "service-unavailable" };
        },
      },
      speaker: {
        open: async () => {
          spoke++;
          return { ok: false, reason: "not-configured" };
        },
      },
      canTalkIn: async (chatId) => {
        checked.push(chatId);
        return false;
      },
      send: async () => replyOf(""),
    });
    client.send(JSON.stringify({ type: "start", chatId: "concierge", sampleRate: 16_000 }));
    await closed;
    expect(messages).toEqual([{ type: "error", reason: "chat-refused" }]);
    expect(checked).toEqual(["concierge"]);
    expect([listened, spoke]).toEqual([0, 0]);
  });

  it("ends when Rome cannot listen, and lets go of the speaker", async () => {
    const mouth = standInSpeaker();
    const { client, messages, closed } = await connect({
      listening: { open: async () => ({ ok: false, reason: "service-refused" }) },
      speaker: mouth.source,
      canTalkIn: async () => true,
      send: async () => replyOf(""),
    });
    client.send(JSON.stringify({ type: "start", chatId: "chat-1", sampleRate: 16_000 }));
    await closed;
    expect(messages).toEqual([{ type: "error", reason: "listening-failed" }]);
    expect(mouth.closed()).toBe(true);
  });

  it("holds the chat as followed only while the reply to a spoken turn is read, so that reply does not also push", async () => {
    const ear = standInTranscriber();
    const following: string[] = [];
    let released = 0;
    let finishReply = () => {};
    const replyDone = new Promise<void>((resolve) => {
      finishReply = resolve;
    });
    const guardian: SessionActor = { kind: "guardian", userId: "seat", via: "cookie" };
    const { client, messages, closed } = await connect(
      {
        listening: {
          open: async () => ({
            ok: true,
            source: { transcriber: ear.transcriber, romeCloudSessionId: "session-1" },
          }),
        },
        speaker: standInSpeaker().source,
        canTalkIn: async () => true,
        // A reply that runs until the test lets it end.
        send: async () => ({
          events: () => ({
            async *[Symbol.asyncIterator]() {
              yield { type: "text_delta" as const, content: "好的。" };
              await replyDone;
            },
          }),
        }),
        follow: (owner, chatId) => {
          following.push(`${owner} ${chatId}`);
          return () => {
            released++;
          };
        },
      },
      guardian,
    );
    client.send(JSON.stringify({ type: "start", chatId: "chat-1", sampleRate: 16_000 }));
    await until(() => messages.some((m) => m.type === "ready"), "ready");
    // No turn yet: what the chat gets pushes as usual.
    expect(following).toEqual([]);

    ear.listener().onText("合并了吗？", "");
    ear.listener().onEndpoint?.();
    await until(() => following.length === 1, "followed");
    expect(following).toEqual(["guardian chat-1"]);
    expect(released).toBe(0);
    finishReply();
    // The reply was read: later messages, such as a task's result, push again.
    await until(() => released === 1, "released");

    client.send(JSON.stringify({ type: "stop" }));
    await closed;
    expect(released).toBe(1);
  });

  it("lets go of a turn's hold when the conversation ends mid-reply", async () => {
    const ear = standInTranscriber();
    let followed = 0;
    let released = 0;
    const { client, messages, closed } = await connect(
      {
        listening: {
          open: async () => ({
            ok: true,
            source: { transcriber: ear.transcriber, romeCloudSessionId: "session-1" },
          }),
        },
        speaker: standInSpeaker().source,
        canTalkIn: async () => true,
        // A reply that never ends.
        send: async () => ({
          events: () => ({
            async *[Symbol.asyncIterator]() {
              await new Promise(() => {});
            },
          }),
        }),
        follow: () => {
          followed++;
          return () => {
            released++;
          };
        },
      },
      { kind: "guardian", userId: "seat", via: "cookie" },
    );
    client.send(JSON.stringify({ type: "start", chatId: "chat-1", sampleRate: 16_000 }));
    await until(() => messages.some((m) => m.type === "ready"), "ready");
    ear.listener().onText("在吗", "");
    ear.listener().onEndpoint?.();
    await until(() => followed === 1, "followed");
    client.send(JSON.stringify({ type: "stop" }));
    await closed;
    await until(() => released === 1, "released");
    expect(released).toBe(1);
  });

  it("reads its own chat's other messages aloud from start until it ends", async () => {
    const ear = standInTranscriber();
    const mouth = standInSpeaker();
    const watching: { listener: ((message: AddedMessage) => void) | null } = { listener: null };
    let unwatched = 0;
    const { client, messages, closed } = await connect({
      listening: {
        open: async () => ({
          ok: true,
          source: { transcriber: ear.transcriber, romeCloudSessionId: "session-1" },
        }),
      },
      speaker: mouth.source,
      canTalkIn: async () => true,
      send: async () => replyOf(""),
      watch: (l) => {
        watching.listener = l;
        return () => {
          unwatched++;
        };
      },
    });
    expect(watching.listener).toBeNull();
    client.send(JSON.stringify({ type: "start", chatId: "chat-1", sampleRate: 16_000 }));
    await until(() => messages.some((m) => m.type === "ready"), "ready");
    const added = (sessionId: string, text: string) => ({
      sessionId,
      turnId: "typed-1",
      role: "assistant",
      content: JSON.stringify([{ type: "text", content: text }]),
    });
    watching.listener?.(added("other-chat", "Elsewhere."));
    watching.listener?.(added("chat-1", "Done."));
    await until(() => mouth.said.length > 0, "read");
    expect(mouth.said).toEqual(["Done."]);

    client.send(JSON.stringify({ type: "stop" }));
    await closed;
    expect(unwatched).toBe(1);
  });

  // A call to `chat-1` whose meeting the test watches.
  async function met(started: { elapsedMs?: number } = {}) {
    const lines: MeetingLine[] = [];
    const ear = standInTranscriber();
    const events: string[] = [];
    let opening: string | undefined = "meeting began";
    const openings: (string | undefined)[] = [];
    const call = await connect(
      {
        listening: {
          open: async () => ({
            ok: true,
            source: { transcriber: ear.transcriber, romeCloudSessionId: "session-1" },
          }),
        },
        speaker: standInSpeaker().source,
        canTalkIn: async () => true,
        send: async (_chatId, _text, _inputId, _signal, said) => {
          openings.push(said);
          return replyOf("");
        },
        meet: (chatId, actor, line) => {
          events.push(`${actor?.kind} in ${chatId}`);
          lines.push(line);
          return {
            startedAt: Date.now(),
            opening: () => {
              const said = opening;
              opening = undefined;
              return said;
            },
            leave: (how) => events.push(how),
          };
        },
      },
      { kind: "guardian", userId: "seat", via: "cookie" },
    );
    call.client.send(
      JSON.stringify({ type: "start", chatId: "chat-1", sampleRate: 16_000, ...started }),
    );
    await until(() => call.messages.some((m) => m.type === "ready"), "ready");
    return { ...call, ear, events, openings, lines };
  }

  it("holds a meeting in its chat, whose opening goes with the first turn only", async () => {
    const { client, closed, ear, events, openings } = await met();
    expect(events).toEqual(["guardian in chat-1"]);
    for (const words of ["明天几点开会", "那后天呢"]) {
      const before = openings.length;
      ear.listener().onText(words, "");
      ear.listener().onEndpoint?.();
      await until(() => openings.length > before, "sent");
    }
    expect(openings).toEqual(["meeting began", undefined]);
    client.send(JSON.stringify({ type: "stop" }));
    await closed;
    expect(events.at(-1)).toBe("ended");
  });

  it("does not take a lost connection for the meeting's end", async () => {
    const { client, events } = await met();
    client.terminate();
    await until(() => events.length > 1, "left");
    expect(events.slice(1)).toEqual(["lost"]);
  });

  it("goes on with the meeting of a call that lost its connection, and closes the one it replaces", async () => {
    const { closed, events, lines, messages } = await met({ elapsedMs: 65_000 });
    expect(lines[0]?.elapsedMs).toBe(65_000);
    lines[0]?.replaced?.();
    await closed;
    expect(messages.at(-1)).toEqual({ type: "ended" });
    // Its meeting goes on elsewhere, so this side has none to end.
    expect(events.at(-1)).toBe("failed");
  });

  /** Calls into one meeting of the real kind, and what became of it. */
  function meetings(more: Partial<VoiceConversationDeps> = {}) {
    const running: RunningMeetings = new Map();
    const told: string[] = [];
    const kept: number[] = [];
    const mouth = standInSpeaker();
    const deps: VoiceConversationDeps = {
      listening: {
        open: async () => ({
          ok: true,
          source: {
            transcriber: standInTranscriber().transcriber,
            romeCloudSessionId: "session-1",
          },
        }),
      },
      speaker: mouth.source,
      canTalkIn: async () => true,
      send: async () => replyOf(""),
      meet: (chatId, actor, line) =>
        beginMeeting(
          {
            running,
            runTurn: async (_chatId, prompt, options) => {
              options.onStart?.();
              told.push(prompt);
              return true;
            },
            keep: async (_chatId, ms) => kept.push(ms),
          },
          chatId,
          actor,
          line,
        ),
      hangUp: (chatId, actor) => endMeeting(running, chatId, actor),
      ...more,
    };
    const start = async (message: object = {}, on = deps) => {
      const call = await connect(on);
      call.client.send(
        JSON.stringify({ type: "start", chatId: "chat-1", sampleRate: 16_000, ...message }),
      );
      return call;
    };
    const ready = async (message?: object) => {
      const call = await start(message);
      await until(() => call.messages.some((m) => m.type === "ready"), "ready");
      return call;
    };
    return { deps, running, told, kept, mouth, start, ready };
  }

  it("is one meeting across a lost connection: told once, ended once, kept once", async () => {
    const m = meetings();
    const first = await m.ready();
    first.client.terminate();
    await first.closed;

    const second = await m.ready({ elapsedMs: 65_000 });
    second.client.send(JSON.stringify({ type: "stop" }));
    await second.closed;
    expect(m.running.size).toBe(0);
    expect(m.told).toEqual([MEETING_START_PROMPT, MEETING_END_PROMPT]);
    expect(m.kept).toHaveLength(1);
  });

  it("ends the meeting of someone who hangs up before the new connection is ready", async () => {
    const m = meetings();
    const first = await m.ready();
    first.client.terminate();
    await first.closed;

    const second = await m.start(
      { elapsedMs: 5_000 },
      { ...m.deps, canTalkIn: () => new Promise(() => {}) },
    );
    second.client.send(JSON.stringify({ type: "stop" }));
    await second.closed;
    expect(m.running.size).toBe(0);
    expect(m.told).toEqual([MEETING_START_PROMPT, MEETING_END_PROMPT]);
    expect(m.kept).toHaveLength(1);
  });

  it("counts the time limit and its warning from the call's start, not the connection's", async () => {
    const longest = TIME_LEFT_WARNING_MS + 600_000;
    const m = meetings({ maxConversationMs: longest });
    // Goes on after a restart, 50 ms before the warning.
    await m.ready({ elapsedMs: 600_000 - 50 });
    await until(() => m.mouth.said.includes(TIME_LEFT.en), "time left said");
    // A client that calls again without saying how long it has been gets no more time.
    const again = await m.ready();
    const over = meetings({ maxConversationMs: longest });
    const late = await over.start({ elapsedMs: longest });
    await late.closed;
    expect(late.messages.at(-1)).toEqual({ type: "error", reason: "time-limit" });
    expect(m.mouth.said.filter((text) => text === TIME_LEFT.en)).toHaveLength(1);
    again.client.terminate();
  });

  it("refuses audio before start", async () => {
    const first = await connect({
      listening: { open: async () => ({ ok: false, reason: "service-refused" }) },
      speaker: standInSpeaker().source,
      canTalkIn: async () => true,
      send: async () => replyOf(""),
    });
    first.client.send(Buffer.from([1, 2]));
    await first.closed;
    expect(first.messages).toEqual([{ type: "error", reason: "bad-request" }]);
  });

  describe("who may open it", () => {
    afterEach(() => {
      gate.caller = null;
    });

    // The status the upgrade answers, and how often Rome Cloud's list was asked.
    const upgrade = async (signedIn: boolean, onList: boolean) => {
      let asked = 0;
      const http: Server = createServer();
      const voice = attachVoiceConversationServer(http, {} as DrizzleDb, {
        listening: {
          available: () => signedIn,
          info: async () => {
            asked++;
            return { available: onList, place: null };
          },
          open: async () => ({ ok: false, reason: "service-refused" }),
        },
        speaker: standInSpeaker().source,
        canTalkIn: async () => true,
        send: async () => replyOf(""),
        dashboardAccess: { isCloudEmailAllowed: () => true },
      });
      await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
      servers.push({ close: () => (voice.close(), http.close()) });
      const client = new WebSocket(
        `ws://127.0.0.1:${(http.address() as AddressInfo).port}/ws/voice-conversation`,
      );
      const status = await new Promise<number>((resolve) => {
        client.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
        client.on("open", () => resolve(101));
        client.on("error", () => resolve(0));
      });
      return { status, asked };
    };

    it("is not there without a Rome Cloud sign-in, asking it nothing", async () => {
      gate.caller = { kind: "guardian" };
      expect(await upgrade(false, true)).toEqual({ status: 404, asked: 0 });
    });

    it("never asks Rome Cloud for a caller off the team", async () => {
      expect(await upgrade(true, true)).toEqual({ status: 401, asked: 0 });
    });

    it("lets a dashboard admin in on the guardian's voice input list", async () => {
      gate.caller = { kind: "visitor", accountId: "ada", email: "ada@example.com" };
      expect(await upgrade(true, true)).toEqual({ status: 101, asked: 1 });
    });

    it("follows the chat only for the phone app's conversation", async () => {
      gate.caller = { kind: "visitor", accountId: "ada", email: "ada@example.com" };
      const followedBy = async (headers: Record<string, string>) => {
        const following: string[] = [];
        const ear = standInTranscriber();
        let sent = 0;
        const http: Server = createServer();
        const voice = attachVoiceConversationServer(http, {} as DrizzleDb, {
          listening: {
            available: () => true,
            info: async () => ({ available: true, place: null }),
            open: async () => ({
              ok: true,
              source: { transcriber: ear.transcriber, romeCloudSessionId: "session-1" },
            }),
          },
          speaker: standInSpeaker().source,
          canTalkIn: async () => true,
          send: async () => {
            sent++;
            return replyOf("");
          },
          dashboardAccess: { isCloudEmailAllowed: () => true },
          follow: (owner, chatId) => {
            following.push(`${owner} ${chatId}`);
            return () => {};
          },
        });
        await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
        servers.push({ close: () => (voice.close(), http.close()) });
        const client = new WebSocket(
          `ws://127.0.0.1:${(http.address() as AddressInfo).port}/ws/voice-conversation`,
          { headers },
        );
        const messages: VoiceConversationServerMessage[] = [];
        client.on("message", (data, isBinary) => {
          if (!isBinary) messages.push(JSON.parse(data.toString()));
        });
        await new Promise<void>((resolve) => client.on("open", () => resolve()));
        client.send(JSON.stringify({ type: "start", chatId: "chat-1", sampleRate: 16_000 }));
        await until(() => messages.some((m) => m.type === "ready"), "ready");
        ear.listener().onText("在吗", "");
        ear.listener().onEndpoint?.();
        await until(() => sent === 1, "sent");
        client.close();
        return following;
      };
      expect(await followedBy({ "x-rome-client": "phone" })).toEqual(["visitor:ada chat-1"]);
      // A dashboard's conversation holds back no push, as its watch does not.
      expect(await followedBy({})).toEqual([]);
    });

    it("is not there for the guardian of an account off the voice input list", async () => {
      gate.caller = { kind: "guardian" };
      expect(await upgrade(true, false)).toEqual({ status: 404, asked: 1 });
    });
  });
});

describe("personal live calls", () => {
  const actor: SessionActor = { kind: "guardian", via: "cookie", userId: "seat" };
  function setup(open: () => Promise<WebSocket | null>) {
    const ear = standInTranscriber();
    const mouth = standInSpeaker();
    const notes: string[] = [];
    const prompts: string[] = [];
    const subscribers = new Set<(message: AddedMessage) => void>();
    let finish!: () => void;
    const job = new Promise<boolean>((resolve) => {
      finish = () => resolve(true);
    });
    const deps: VoiceConversationDeps = {
      canTalkIn: async () => true,
      speaker: mouth.source,
      listening: {
        open: async () => ({
          ok: true,
          source: { transcriber: ear.transcriber, romeCloudSessionId: "fallback" },
        }),
      },
      voiceTerms: async () => [],
      send: async () => {
        throw new Error("old send should not run");
      },
      watch(fn) {
        subscribers.add(fn);
        return () => subscribers.delete(fn);
      },
      live: {
        source: { open },
        ownerOfChat: async () => "guardian",
        store: async (_chat, role, _id, text) => {
          notes.push(role + ":" + text);
        },
        handoff: async (_chat, prompt) => {
          prompts.push(prompt);
          return job;
        },
      },
    };
    const deliver = (id: string, sessionId = "chat-1") => {
      for (const listener of subscribers)
        listener({
          id,
          sessionId,
          turnId: "turn",
          role: "assistant",
          content: JSON.stringify([{ type: "text", content: id }]),
        });
    };
    return { deps, mouth, ear, notes, prompts, finish, deliver, subscribers };
  }
  const start = JSON.stringify({ type: "start", chatId: "chat-1", sampleRate: 16000 });
  it("keeps Classic on a native reconnect and reads the preference on the next call", async () => {
    const open = rs.fn(async () => null);
    const { deps } = setup(open);
    const running: RunningMeetings = new Map();
    deps.live!.resume = (id, who) => resumeLive(running, id, who);
    deps.meet = (id, who, line) =>
      beginMeeting({ running, runTurn: async () => true }, id, who, line);
    for (const drop of [true, false, false]) {
      const c = await connect(deps, actor);
      c.client.send(start);
      await until(() => c.messages.some((m) => m.type === "ready"));
      if (drop) c.client.terminate();
      else c.client.send(JSON.stringify({ type: "stop" }));
      await c.closed;
    }
    expect(open.mock.calls).toEqual([["guardian"], ["guardian", false], ["guardian"]]);
  });
  it("checks the caller’s own preference and falls back for either role on failure", async () => {
    const open = rs.fn(async () => {
      throw new Error("unavailable");
    });
    const member = { kind: "visitor" as const, accountId: "member", email: "member@example.org" };
    for (const [caller, owner] of [
      [member, "guardian"],
      [member, "visitor:member"],
      [actor, "guardian"],
    ] as const) {
      const { deps, ear } = setup(open);
      deps.live!.ownerOfChat = async () => owner;
      const { client, messages, closed } = await connect(deps, caller);
      client.send(start);
      await until(() => messages.some((m) => m.type === "ready"));
      expect(ear.opened.length).toBe(1);
      client.close();
      await closed;
    }
    expect(open.mock.calls).toEqual([["visitor:member"], ["guardian"]]);
  });
  it("streams only live audio, keeps work running, retries interrupted results in order and ignores duplicates", async () => {
    const remote = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    servers.push({
      close: () => {
        for (const peer of remote.clients) peer.terminate();
        remote.close();
      },
    });
    await new Promise<void>((r) => remote.once("listening", r));
    const socket = new WebSocket("ws://127.0.0.1:" + (remote.address() as AddressInfo).port);
    await new Promise<void>((r) => socket.once("open", r));
    const peer = [...remote.clients][0]!;
    const incoming: Array<{ type: string; content: string; done?: boolean }> = [];
    const frames: number[] = [];
    peer.on("message", (d, binary) => {
      if (binary) frames.push((d as Buffer).length);
      else incoming.push(JSON.parse(d.toString()));
    });
    const emit = (type: string, fields: object = {}) =>
      peer.send(JSON.stringify({ type, ...fields }));
    const events = () => incoming.filter((m) => m.type === "event");
    let selected = true;
    const open = rs.fn(async () => (selected ? socket : null));
    const h = setup(open);
    const { messages, client, audio, closed } = await connect(h.deps, actor);
    client.send(start);
    client.send(Buffer.alloc(96000));
    await until(() => frames.length === 2 && messages.some((m) => m.type === "ready"));
    expect(frames).toEqual([65536, 30464]);
    expect(h.ear.opened).toHaveLength(0);
    expect(h.mouth.choices).toHaveLength(0);
    emit("user_input", { text: "查日程" });
    for (let i = 0; i < 2; i++)
      emit("tool_call", {
        name: "ask_concierge",
        call_id: "ask",
        arguments: '{"request":"invented action"}',
      });
    await until(() => incoming.some((m) => m.type === "tool_result"));
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]).toContain("查日程");
    expect(h.prompts[0]).not.toContain("invented action");
    expect(h.prompts[0]).toContain("NOT approval");
    function speak(index: number, text: string, size: number) {
      const key = { output_index: index };
      emit("agent_output_start", key);
      emit("agent_output_text", { ...key, text });
      emit("agent_output_text_end", key);
      emit("agent_output_audio", { ...key, audio: Buffer.alloc(size).toString("base64") });
      emit("agent_output_end", key);
    }
    speak(0, "checking", 48000);
    await until(() => audio.length === 1);
    selected = false; // The current call keeps its line.
    emit("agent_output_cancel", { output_index: 0 });
    emit("agent_output_heard", { output_index: 0, text: "check" });
    emit("user_input", { text: "Thanks" });
    await until(() => messages.some((m) => m.type === "clear"));
    speak(9, "ok", 480);
    await until(() => h.notes.includes("assistant:ok"));
    h.finish();
    h.deliver("other", "another-chat");
    h.deliver("first");
    h.deliver("first");
    h.deliver("second");
    h.deliver("third");
    await until(() => events().length === 1);
    expect(events()[0]?.content).toContain("first");
    emit("event_recorded", { source: "system", content: events().at(-1)?.content });
    speak(1, "first", 48000);
    speak(8, "discarded", 48000);
    await until(() => audio.length === 4);
    emit("agent_output_cancel", { output_index: 1 });
    emit("agent_output_heard", { output_index: 1, text: "" });
    await until(() => events().length === 2);
    expect(events()[1]?.content).toContain("Reminder for Concierge result #1");
    expect(incoming).toContainEqual({ type: "position", output_index: 8, done: true, played_s: 0 });
    emit("event_recorded", { source: "system", content: events().at(-1)?.content });
    speak(2, "first", 480);
    await until(() => events().length === 3);
    expect(events()[2]?.content).toContain("second");
    emit("event_recorded", { source: "system", content: events().at(-1)?.content });
    emit("user_hearing", { nonfinal: "Hi" });
    emit("user_input", { text: "Hi" });
    await new Promise((r) => setTimeout(r, 1100));
    expect(events()).toHaveLength(3);
    speak(3, "hello", 480);
    await until(() => events().length === 4);
    expect(events()[3]?.content).toContain("Reminder for Concierge result #2");
    emit("event_recorded", { source: "system", content: events().at(-1)?.content });
    await until(() => events().length === 5);
    expect(events()[4]?.content).toContain("third");
    speak(4, "second", 48000);
    await until(() => audio.length === 7);
    emit("agent_output_cancel", { output_index: 4 });
    emit("event_recorded", { source: "system", content: events().at(-1)?.content });
    await until(() => events().length === 6);
    expect(events()[5]?.content).toContain(
      "Reminder for Concierge result #3 and all earlier unfinished Concierge results",
    );
    speak(5, "second", 48000);
    await until(() => audio.length === 8);
    emit("agent_output_cancel", { output_index: 5 });
    await until(() => events().length === 7);
    expect(events()[6]?.content).toBe(events()[5]?.content);
    speak(6, "second", 480);
    await until(() => h.notes.includes("assistant:second"));
    expect(h.notes).toEqual([
      "user:查日程",
      "assistant:check",
      "user:Thanks",
      "assistant:ok",
      "assistant:first",
      "user:Hi",
      "assistant:hello",
      "assistant:second",
    ]);
    expect(events()).toHaveLength(7);
    expect(h.mouth.said).toEqual([]);
    socket.emit("error", new Error("transport"));
    await closed;
    expect(messages).toContainEqual({ type: "error", reason: "listening-failed" });
    expect(h.subscribers.size).toBe(0);
    // The same guardian calls again on the same instance after switching back.
    const next = await connect(h.deps, actor);
    next.client.send(start);
    next.client.send(Buffer.from([3, 4]));
    await until(() => next.messages.some((m) => m.type === "ready"));
    expect(open).toHaveBeenCalledTimes(2);
    expect(h.ear.opened).toHaveLength(1);
    expect(h.ear.audio).toEqual([[3, 4]]);
    expect(h.mouth.choices).toHaveLength(1);
    next.client.close();
    await next.closed;
  }, 20000);
});

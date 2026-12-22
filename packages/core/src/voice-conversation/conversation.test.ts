import { describe, expect, it } from "@rstest/core";
import type { VoiceConversationServerMessage } from "@rome/api-types/voice-conversation";
import type { StreamAgentEvent } from "@rome-os/app-runtime";
import { SpeakerError, type SpeakerSession } from "../voice-output/speaker.js";
import {
  createConversation,
  FAREWELL,
  FAREWELL_LIMIT_MS,
  FAREWELL_TAIL_MS,
  OFFER_AFTER_QUIET_MS,
  OVER_SPEECH_WAIT_MS,
  SPOKEN_TURN_NOTE,
  THINKING_TONE_AFTER_MS,
  THINKING_TONE_EVERY_MS,
  THINKING_TONE_ON_WORK_MS,
  type ReplyEvent,
  type ReplyTurn,
} from "./conversation.js";
import {
  ANSWER_WITHIN_MS,
  ASK_AFTER_MS,
  IDLE_FAREWELL,
  MUTED_AFTER_MS,
  MUTED_HANG_UP_MS,
  STALLED_AFTER_MS,
  STILL_THERE,
  TIME_LEFT,
} from "./idle.js";
import type { LateTask } from "./late-results.js";
import type { OverSpeech } from "./over-speech.js";
import { THINKING_TONE_MS } from "./thinking-tone.js";

const RATE = 24_000;
/** `ms` of audio at the speaker's rate. */
const audio = (ms: number) => new Uint8Array((RATE * 2 * ms) / 1000);

/** A turn whose events the test pushes. */
function scriptedTurn() {
  const events: ReplyEvent[] = [];
  let ended = false;
  let wake = () => {};
  const turn: ReplyTurn = {
    events: () => ({
      async *[Symbol.asyncIterator]() {
        let next = 0;
        while (true) {
          while (next < events.length) yield events[next++] as ReplyEvent;
          if (ended) return;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      },
    }),
  };
  return {
    turn,
    push(...more: ReplyEvent[]) {
      events.push(...more);
      wake();
    },
    end() {
      ended = true;
      wake();
    },
  };
}

/** A judge of words said over the reply, whose verdicts the test gives. */
function standInJudge() {
  const asked: { heard: string; saying: readonly string[]; finished: boolean }[] = [];
  const answers: { resolve: (is: OverSpeech) => void; reject: (err: Error) => void }[] = [];
  return {
    asked,
    judge: (heard: string, saying: readonly string[], finished: boolean) => {
      asked.push({ heard, saying, finished });
      return new Promise<OverSpeech>((resolve, reject) => answers.push({ resolve, reject }));
    },
    /** Gives the verdict on question `index`. */
    answer(index: number, is: OverSpeech) {
      answers[index]?.resolve(is);
    },
    fail(index: number) {
      answers[index]?.reject(new Error("model unavailable"));
    },
  };
}

/** Task `task-1`, 「夏威夷酒店」, started at message `start-1`. */
const oneTask = async (messageId: string) =>
  messageId === "start-1" ? [{ chatId: "task-1", name: "夏威夷酒店" }] : [];

function setup(
  options: {
    judge?: (heard: string, saying: readonly string[], finished: boolean) => Promise<OverSpeech>;
    tasksOf?: (messageId: string) => Promise<LateTask[]>;
    taskOf?: (taskChatId: string) => Promise<LateTask | null>;
    chatBusy?: () => boolean;
    notReady?: boolean;
  } = {},
) {
  let at = 0;
  const timers: { at: number; fn: () => void; live: boolean }[] = [];
  const clock = {
    now: () => at,
    schedule: (ms: number, fn: () => void) => {
      const timer = { at: at + ms, fn, live: true };
      timers.push(timer);
      return () => {
        timer.live = false;
      };
    },
    advance(ms: number) {
      const until = at + ms;
      for (;;) {
        const due = timers.filter((t) => t.live && t.at <= until).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        due.live = false;
        at = Math.max(at, due.at);
        due.fn();
      }
      at = until;
    },
  };
  const messages: VoiceConversationServerMessage[] = [];
  const played: number[] = [];
  const sent: string[] = [];
  const inputIds: string[] = [];
  const notes: (string | undefined)[] = [];
  const signals: AbortSignal[] = [];
  const turns: ReturnType<typeof scriptedTurn>[] = [];
  const said: { id: string; text: string }[] = [];
  let stops = 0;
  let ends = 0;
  const endReasons: (string | undefined)[] = [];
  let failed: string | null = null;
  const speaker: SpeakerSession = {
    format: { encoding: "pcm_s16le", sampleRate: RATE },
    say: (id, text) => said.push({ id, text }),
    stop: () => {
      stops++;
      return [];
    },
    close: () => {},
  };
  const conversation = createConversation({
    send: async (text, inputId, signal, note) => {
      sent.push(text);
      inputIds.push(inputId);
      notes.push(note);
      signals.push(signal);
      const turn = scriptedTurn();
      turns.push(turn);
      return { ...turn.turn, id: `spoken-${turns.length}` };
    },
    ...(options.tasksOf ? { tasksOf: options.tasksOf } : {}),
    ...(options.taskOf ? { taskOf: options.taskOf } : {}),
    ...(options.chatBusy ? { chatBusy: options.chatBusy } : {}),
    message: (m) => messages.push(m),
    audio: (pcm) => played.push(pcm.byteLength),
    fail: (reason) => {
      failed = reason;
    },
    end: (reason) => {
      ends++;
      endReasons.push(reason);
    },
    schedule: clock.schedule,
    now: clock.now,
    ...(options.judge ? { judge: options.judge } : {}),
  });
  conversation.attach(speaker);
  if (!options.notReady) conversation.ready();
  const states = () =>
    messages.filter((m) => m.type === "state").map((m) => (m as { state: string }).state);
  /** The provider speaks sentence `index` in full. */
  const speak = (index: number, ms = 1000) => {
    const sentence = said[index];
    if (!sentence) throw new Error(`no sentence ${index}`);
    conversation.speakerListener.onAudio({
      sentenceId: sentence.id,
      streamId: "s",
      pcm: audio(ms),
    });
    conversation.speakerListener.onSentenceEnd(sentence.id);
  };
  return {
    clock,
    conversation,
    messages,
    played,
    sent,
    inputIds,
    notes,
    signals,
    turns,
    said,
    states,
    speak,
    stops: () => stops,
    ends: () => ends,
    endReasons,
    failed: () => failed,
  };
}

// Lets the conversation read what the turn has.
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("voice conversation", () => {
  it("sends a finished turn, speaks the reply sentence by sentence, then listens", async () => {
    const t = setup();
    t.conversation.heard("帮我看一下", "PR");
    t.conversation.heard("PR 的状态。", "");
    t.conversation.endpoint();
    await settled();
    expect(t.sent).toEqual(["帮我看一下PR 的状态。"]);
    // The client learns which message the turn became, so it can show it until the chat has it.
    expect(t.messages.filter((m) => m.type === "turn")).toEqual([
      { type: "turn", text: "帮我看一下PR 的状态。", inputId: t.inputIds[0] },
    ]);
    expect(t.inputIds[0]).toEqual(expect.any(String));
    expect(t.states()).toEqual(["thinking"]);

    t.turns[0]?.push(
      { type: "turn_start", turnId: "t1", agent: "core:main" } as StreamAgentEvent,
      { type: "text_delta", content: "好的。已经", agent: "core:main" },
      { type: "text_delta", content: "合并了。", agent: "core:main" },
      { type: "text", content: "好的。已经合并了。", agent: "core:main" },
    );
    t.turns[0]?.end();
    await settled();
    expect(t.said.map((s) => s.text)).toEqual(["好的。", "已经合并了。"]);

    t.speak(0);
    t.speak(1, 500);
    expect(t.messages.filter((m) => m.type === "caption")).toEqual([
      { type: "caption", text: "好的。" },
      { type: "caption", text: "已经合并了。" },
    ]);
    expect(t.played).toEqual([audio(1000).byteLength, audio(500).byteLength]);
    expect(t.states()).toEqual(["thinking", "speaking"]);
    // Listening again once the audio sent has played.
    t.clock.advance(1500);
    expect(t.states()).toEqual(["thinking", "speaking", "listening"]);
  });

  it("plays sentences in order even when a later one's audio comes first", async () => {
    const t = setup();
    t.conversation.heard("说两句", "");
    t.conversation.endpoint();
    await settled();
    t.turns[0]?.push({ type: "text_delta", content: "第一句。第二句。" });
    await settled();
    const [first, second] = t.said;
    if (!first || !second) throw new Error("expected two sentences");
    t.conversation.speakerListener.onAudio({
      sentenceId: second.id,
      streamId: "b",
      pcm: audio(200),
    });
    expect(t.played).toEqual([]);
    t.conversation.speakerListener.onAudio({
      sentenceId: first.id,
      streamId: "a",
      pcm: audio(100),
    });
    t.conversation.speakerListener.onSentenceEnd(first.id);
    expect(t.played).toEqual([audio(100).byteLength, audio(200).byteLength]);
  });

  it("stops speaking at once when the guardian speaks over the reply", async () => {
    const t = setup();
    t.conversation.heard("讲个故事", "");
    t.conversation.endpoint();
    await settled();
    t.turns[0]?.push({ type: "text_delta", content: "从前有座山。山里有座庙。" });
    await settled();
    t.speak(0, 3000);
    expect(t.states().at(-1)).toBe("speaking");

    // Too few words, or Rome's own words coming back, are not speaking over it.
    t.conversation.heard("", "嗯");
    t.conversation.heard("", "从前有座山");
    expect(t.stops()).toBe(0);

    t.conversation.heard("", "停一下");
    expect(t.stops()).toBe(1);
    expect(t.messages.at(-2)).toEqual({ type: "clear" });
    expect(t.states().at(-1)).toBe("listening");
    // The rest of the reply is not spoken.
    t.turns[0]?.push({ type: "text_delta", content: "庙里有个老和尚。" });
    await settled();
    expect(t.said).toHaveLength(2);

    t.conversation.heard("停一下", "");
    t.conversation.endpoint();
    await settled();
    expect(t.sent).toEqual(["讲个故事", "停一下"]);
  });

  it("drops a turn that is only Rome's own words coming back", async () => {
    const t = setup();
    t.conversation.heard("你好", "");
    t.conversation.endpoint();
    await settled();
    t.turns[0]?.push({ type: "text_delta", content: "你好呀，有什么事？" });
    await settled();
    t.speak(0, 2000);
    t.conversation.heard("有什么事", "");
    t.conversation.endpoint();
    await settled();
    expect(t.sent).toEqual(["你好"]);
  });

  it("sends an answer begun after Rome stopped, even when it repeats Rome's words", async () => {
    const t = setup();
    t.conversation.heard("订机票", "");
    t.conversation.endpoint();
    await settled();
    t.turns[0]?.push({
      type: "text_delta",
      content: "明天早上的航班还是下午的航班？Or the staging server or production?",
    });
    t.turns[0]?.end();
    await settled();
    t.speak(0, 1000);
    t.speak(1, 1000);
    // Half a second after the audio ends: an answer, not an echo.
    t.clock.advance(2500);
    t.conversation.heard("下午的航班", "");
    t.conversation.endpoint();
    t.conversation.heard("the staging server", "");
    t.conversation.endpoint();
    await settled();
    expect(t.sent).toEqual(["订机票", "下午的航班", "the staging server"]);
  });

  it("forgets the words it never played once the guardian speaks over them", async () => {
    const t = setup();
    t.conversation.heard("推荐餐厅", "");
    t.conversation.endpoint();
    await settled();
    t.turns[0]?.push({
      type: "text_delta",
      content: "第一家是老王饭馆。第二家是江南小厨。第三家是海边餐厅。",
    });
    await settled();
    // Speech runs far ahead of playback.
    for (let i = 0; i < t.said.length; i++) t.speak(i, 10_000);
    t.conversation.heard("停一下", "");
    t.conversation.endpoint();
    await settled();
    expect(t.sent).toEqual(["推荐餐厅", "停一下"]);

    t.clock.advance(3000);
    t.turns[1]?.push({ type: "text_delta", content: "好的，我停下了。" });
    await settled();
    t.speak(3, 2000);
    // A name from the list Rome never played is the guardian's, not an echo.
    t.conversation.heard("", "海边餐厅");
    expect(t.messages.filter((m) => m.type === "clear")).toHaveLength(2);
  });

  it("sends a short answer right after Rome's question, even when Rome said those words", async () => {
    const t = setup();
    t.conversation.heard("水果", "");
    t.conversation.endpoint();
    await settled();
    t.turns[0]?.push({ type: "text_delta", content: "你要苹果还是香蕉？Or no fruit now?" });
    t.turns[0]?.end();
    await settled();
    t.speak(0, 1000);
    t.speak(1, 1000);
    t.clock.advance(2500);
    t.conversation.heard("香蕉", "");
    t.conversation.endpoint();
    t.conversation.heard("No", "");
    t.conversation.endpoint();
    await settled();
    expect(t.sent).toEqual(["水果", "香蕉", "No"]);
  });

  it("knows Rome's own words for as long as their audio may still be heard, however long the reply", async () => {
    const t = setup();
    t.conversation.heard("讲个长故事", "");
    t.conversation.endpoint();
    await settled();
    const first = "第一句话说的是很久很久以前的一座山。";
    const filler = "后面还有很多很多很多很多很多很多很多很多的话要说。";
    t.turns[0]?.push({ type: "text_delta", content: first + filler.repeat(40) });
    await settled();
    // Speech runs far ahead of playback: every sentence is generated at once.
    for (let i = 0; i < t.said.length; i++) t.speak(i, 3000);
    expect(t.said.map((s) => s.text).join("").length).toBeGreaterThan(600);
    // Rome's first sentence still plays, and comes back through the microphone.
    t.conversation.heard("", "很久很久以前的一座山");
    expect(t.messages.filter((m) => m.type === "clear")).toEqual([]);
  });

  it("drops a short first line's echo that is heard only after its audio played", async () => {
    const t = setup();
    t.conversation.heard("查一下天气", "");
    t.conversation.endpoint();
    await settled();
    t.turns[0]?.push({ type: "text_delta", content: "我查一下。\n" });
    await settled();
    expect(t.said.map((s) => s.text)).toEqual(["我查一下。"]);
    t.speak(0, 800);
    // Recognition runs behind: the echo's first words come 300 ms after the audio ends.
    t.clock.advance(800 + 300);
    t.conversation.heard("", "我查一下");
    t.conversation.heard("我查一下。", "");
    t.conversation.endpoint();
    await settled();
    expect(t.sent).toEqual(["查一下天气"]);
    expect(t.signals[0]?.aborted).toBe(false);

    // The reply starts playing while the next echo is still being heard.
    t.conversation.heard("", "我查一下");
    t.turns[0]?.push({ type: "text_delta", content: "今天晴。" });
    await settled();
    t.speak(1, 1000);
    t.conversation.heard("我查一下。今天晴", "");
    t.conversation.endpoint();
    await settled();
    expect(t.sent).toEqual(["查一下天气"]);
    expect(t.signals[0]?.aborted).toBe(false);

    // Once Rome's words can no longer come back, the guardian is heard again.
    t.clock.advance(5000);
    t.conversation.heard("我查一下明天", "");
    t.conversation.endpoint();
    await settled();
    expect(t.sent).toEqual(["查一下天气", "我查一下明天"]);
  });

  it("drops the echo of Rome's line when recognition adds a particle to it", async () => {
    const t = setup();
    t.conversation.heard("对话了吗", "");
    t.conversation.endpoint();
    await settled();
    t.turns[0]?.push({ type: "text_delta", content: "我查一下。\n" });
    await settled();
    t.speak(0, 800);
    t.clock.advance(300);
    t.conversation.heard("我查一下啊。", "");
    t.conversation.endpoint();
    await settled();
    expect(t.sent).toEqual(["对话了吗"]);
    expect(t.signals[0]?.aborted).toBe(false);
  });

  it("drops an English short first line heard late, but sends part of a sentence as an answer", async () => {
    const t = setup();
    t.conversation.heard("check the build", "");
    t.conversation.endpoint();
    await settled();
    t.turns[0]?.push({ type: "text_delta", content: "Let me check.\n" });
    await settled();
    t.speak(0, 700);
    t.clock.advance(700 + 300);
    t.conversation.heard("Let me check.", "");
    t.conversation.endpoint();
    t.conversation.heard("me check", "");
    t.conversation.endpoint();
    await settled();
    expect(t.sent).toEqual(["check the build", "me check"]);
  });

  it("drops a short first line's late echo while the next sentence waits for its audio", async () => {
    const t = setup();
    t.conversation.heard("查一下天气", "");
    t.conversation.endpoint();
    await settled();
    t.turns[0]?.push({ type: "text_delta", content: "我查一下。\n今天晴。" });
    await settled();
    expect(t.said.map((s) => s.text)).toEqual(["我查一下。", "今天晴。"]);
    // The reply's sentence is next to play, but none of its audio has come yet.
    t.speak(0, 800);
    t.clock.advance(800 + 300);
    t.conversation.heard("我查一下。", "");
    t.conversation.endpoint();
    await settled();
    expect(t.sent).toEqual(["查一下天气"]);
    expect(t.signals[0]?.aborted).toBe(false);
  });

  it("sends a sentence the guardian says that Rome queued but never played", async () => {
    const t = setup();
    t.conversation.heard("check the build", "");
    t.conversation.endpoint();
    await settled();
    t.turns[0]?.push({ type: "text_delta", content: "Let me check.\nCheck the logs.\n" });
    await settled();
    t.speak(0, 700);
    t.clock.advance(700 + 300);
    t.conversation.heard("Check the logs.", "");
    t.conversation.endpoint();
    await settled();
    expect(t.sent).toEqual(["check the build", "Check the logs."]);
  });

  it("keeps a late-begun pick as the guardian's when Rome plays again before the endpoint", async () => {
    const t = setup();
    t.conversation.heard("check the build", "");
    t.conversation.endpoint();
    await settled();
    t.turns[0]?.push({ type: "text_delta", content: "Let me check.\n" });
    await settled();
    t.speak(0, 700);
    t.clock.advance(700 + 300);
    t.conversation.heard("", "me check");
    t.turns[0]?.push({ type: "text_delta", content: "The build passed.\n" });
    await settled();
    t.speak(1, 1000);
    t.conversation.heard("me check", "");
    t.conversation.endpoint();
    await settled();
    expect(t.sent).toEqual(["check the build", "me check"]);
  });

  it("does not take a late echo as speaking over the next sentence, past the echo's own time", async () => {
    const t = setup();
    t.conversation.heard("查一下天气", "");
    t.conversation.endpoint();
    await settled();
    t.turns[0]?.push({ type: "text_delta", content: "我查一下。\n今天晴。" });
    await settled();
    t.speak(0, 800);
    // Recognition of the echo begins 1.9 s after its audio ends.
    t.clock.advance(800 + 1900);
    t.conversation.heard("", "我查");
    // The next sentence plays once the first line could no longer come back.
    t.clock.advance(200);
    t.speak(1, 1000);
    t.conversation.heard("我查一下。", "");
    t.conversation.endpoint();
    await settled();
    expect(t.sent).toEqual(["查一下天气"]);
    expect(t.signals[0]?.aborted).toBe(false);
  });

  it("forgets a stopped reply's words on time, even when the next reply starts at once", async () => {
    const t = setup();
    t.conversation.heard("deploy it", "");
    t.conversation.endpoint();
    await settled();
    t.turns[0]?.push({
      type: "text_delta",
      content: "Deploying to the production server now.\nThen I will check the logs.\n",
    });
    await settled();
    t.speak(0, 3000);
    t.speak(1, 3000);
    t.clock.advance(1000);
    t.conversation.heard("wait stop", "");
    t.conversation.endpoint();
    await settled();
    expect(t.sent).toEqual(["deploy it", "wait stop"]);

    // The next reply plays before the stopped one's words could have stopped coming back.
    t.clock.advance(500);
    t.turns[1]?.push({ type: "text_delta", content: "Okay, stopped.\n" });
    await settled();
    t.speak(2, 4000);
    t.clock.advance(3000);
    t.conversation.heard("the production server", "");
    t.conversation.endpoint();
    await settled();
    expect(t.sent).toEqual(["deploy it", "wait stop", "the production server"]);
  });

  it("keeps a stopped reply's words for a turn begun in their time, when the next sentence plays after it", async () => {
    const t = setup();
    t.conversation.heard("deploy it", "");
    t.conversation.endpoint();
    await settled();
    t.turns[0]?.push({ type: "text_delta", content: "Deploying to the production server now.\n" });
    await settled();
    t.speak(0, 3000);
    t.clock.advance(1000);
    t.conversation.heard("wait stop", "");
    t.conversation.endpoint();
    await settled();
    expect(t.sent).toEqual(["deploy it", "wait stop"]);

    // The next reply plays, and the stopped reply's echo begins within its time.
    t.clock.advance(500);
    t.turns[1]?.push({ type: "text_delta", content: "Okay, stopped.\nAnything else?\n" });
    await settled();
    t.speak(1, 1000);
    t.clock.advance(300);
    t.conversation.heard("", "the production");
    // The next sentence first plays after the stopped reply's words could come back.
    t.clock.advance(1300);
    t.speak(2, 1000);
    t.conversation.heard("the production server", "");
    t.conversation.endpoint();
    await settled();
    expect(t.sent).toEqual(["deploy it", "wait stop"]);
    expect(t.signals[1]?.aborted).toBe(false);
  });

  it("speaks the messages a private-text agent delivers, and points to the chat once for cards", async () => {
    const t = setup();
    t.conversation.heard("订机票", "");
    t.conversation.endpoint();
    await settled();
    t.turns[0]?.push(
      { type: "said", text: "好的，订好了。" },
      { type: "shown" },
      { type: "said", text: "**航班** 是下午三点" },
      { type: "shown" },
    );
    t.turns[0]?.end();
    await settled();
    expect(t.said.map((s) => s.text)).toEqual([
      "好的，订好了。",
      "详细内容在聊天里。",
      "航班 是下午三点",
    ]);
  });

  it("speaks a message's sentences as it is written, before the message ends", async () => {
    const t = setup();
    t.conversation.heard("明天有什么安排", "");
    t.conversation.endpoint();
    await settled();
    t.turns[0]?.push({ type: "writing", text: "明天上午十点开会。下午" });
    await settled();
    expect(t.said.map((s) => s.text)).toEqual(["明天上午十点开会。"]);
    t.turns[0]?.push({ type: "writing", text: "没事" }, { type: "said", text: "" });
    await settled();
    expect(t.said.map((s) => s.text)).toEqual(["明天上午十点开会。", "下午没事"]);
  });

  it("lets go of a turn it no longer waits for, when the guardian speaks again or hangs up", async () => {
    const t = setup();
    t.conversation.heard("第一句", "");
    t.conversation.endpoint();
    t.conversation.heard("第二句", "");
    t.conversation.endpoint();
    await settled();
    expect(t.signals.map((s) => s.aborted)).toEqual([true, false]);
    t.conversation.close();
    expect(t.signals.map((s) => s.aborted)).toEqual([true, true]);
  });

  it("says no words of its own while the agent works, and plays a soft tone in a long quiet", async () => {
    const t = setup();
    t.conversation.heard("查一下天气", "");
    t.conversation.endpoint();
    await settled();
    t.clock.advance(THINKING_TONE_AFTER_MS - 1);
    expect(t.played).toEqual([]);
    t.clock.advance(1);
    expect(t.played).toHaveLength(1);
    t.clock.advance(THINKING_TONE_EVERY_MS - 1);
    expect(t.played).toHaveLength(1);
    t.clock.advance(1);
    expect(t.played).toHaveLength(2);
    // The tone is not speech: nothing is said, and Rome stays thinking.
    expect(t.said).toEqual([]);
    expect(t.states()).toEqual(["thinking"]);

    t.turns[0]?.push({ type: "text_delta", content: "今天晴。" });
    t.turns[0]?.end();
    await settled();
    expect(t.said.map((s) => s.text)).toEqual(["今天晴。"]);
    t.speak(0, 1000);
    t.clock.advance(30_000);
    expect(t.played).toHaveLength(3);
  });

  it("plays the tone as soon as the agent starts work, such as reading its tasks, then every 8 s", async () => {
    const t = setup();
    t.conversation.heard("帮我查一下这个 PR", "");
    t.conversation.endpoint();
    await settled();
    t.clock.advance(1000);
    t.turns[0]?.push({ type: "tool_use", id: "c1", tool: "mcp__concierge__chat_list", input: {} });
    await settled();
    t.clock.advance(THINKING_TONE_ON_WORK_MS - 1);
    expect(t.played).toEqual([]);
    t.clock.advance(1);
    expect(t.played).toHaveLength(1);
    t.clock.advance(THINKING_TONE_EVERY_MS);
    expect(t.played).toHaveLength(2);
    expect(t.said).toEqual([]);
  });

  it("names slow work in one line as the agent starts writing the call, then plays the tone in the quiet", async () => {
    const t = setup();
    t.conversation.heard("帮我查一下这个 PR", "");
    t.conversation.endpoint();
    await settled();
    const delta = (id: string, tool: string, content: string) =>
      t.turns[0]?.push({ type: "tool_input_delta", toolUseId: id, tool, content });
    // Quick work gets no line.
    delta("c1", "mcp__concierge__chat_list", "{}");
    t.turns[0]?.push({ type: "tool_use", id: "c1", tool: "mcp__concierge__chat_list", input: {} });
    await settled();
    expect(t.said).toEqual([]);
    // A task's line comes with the first of its call, long before the call is whole.
    delta("c2", "mcp__concierge__chat_start", '{"brief": "查');
    await settled();
    expect(t.said.map((s) => s.text)).toEqual(["好，我交给人去办。"]);
    delta("c2", "mcp__concierge__chat_start", '一下"}');
    t.turns[0]?.push({ type: "tool_use", id: "c2", tool: "mcp__concierge__chat_start", input: {} });
    t.turns[0]?.push({ type: "tool_use", id: "c3", tool: "WebSearch", input: {} });
    await settled();
    // One line a reply.
    expect(t.said.map((s) => s.text)).toEqual(["好，我交给人去办。"]);
    t.speak(0, 1000);
    expect(t.states().at(-1)).toBe("speaking");
    // After the line, the tone waits a full quiet.
    t.clock.advance(1000 + THINKING_TONE_EVERY_MS - 1);
    expect(t.played).toHaveLength(1);
    t.clock.advance(1);
    expect(t.played).toHaveLength(2);
    t.turns[0]?.push({ type: "said", text: "好，我让人去查了。" });
    t.turns[0]?.end();
    await settled();
    expect(t.said.map((s) => s.text)).toEqual(["好，我交给人去办。", "好，我让人去查了。"]);
  });

  it("names an action call's work once its input names the action, in the reply's language", async () => {
    const t = setup();
    t.conversation.heard("what's on my calendar", "");
    t.conversation.endpoint();
    await settled();
    const delta = (content: string) =>
      t.turns[0]?.push({
        type: "tool_input_delta",
        toolUseId: "c1",
        tool: "mcp__rome__execute_action",
        content,
      });
    delta('{"action_');
    await settled();
    expect(t.said).toEqual([]);
    delta('name": "core:personal_data_query", "json_args": {}}');
    await settled();
    expect(t.said.map((s) => s.text)).toEqual(["Let me check your data."]);
  });

  it("says no line once the reply has begun, and takes a kind's lines in turn", async () => {
    const t = setup();
    t.conversation.heard("帮我查个东西", "");
    t.conversation.endpoint();
    await settled();
    t.turns[0]?.push({ type: "said", text: "好的。" });
    t.turns[0]?.push({ type: "tool_use", id: "c1", tool: "mcp__concierge__chat_start", input: {} });
    await settled();
    expect(t.said.map((s) => s.text)).toEqual(["好的。"]);

    t.conversation.heard("再查一个", "");
    t.conversation.endpoint();
    await settled();
    t.turns[1]?.push({ type: "tool_use", id: "c1", tool: "WebSearch", input: {} });
    t.turns[1]?.end();
    await settled();
    t.conversation.heard("还有一个", "");
    t.conversation.endpoint();
    await settled();
    t.turns[2]?.push({ type: "tool_use", id: "c1", tool: "WebSearch", input: {} });
    await settled();
    expect(t.said.map((s) => s.text)).toEqual(["好的。", "我上网查一下。", "我搜一下。"]);
  });

  it("plays no sooner tone for a call that is no work, such as a reaction", async () => {
    const t = setup();
    t.conversation.heard("谢谢", "");
    t.conversation.endpoint();
    await settled();
    t.turns[0]?.push({ type: "tool_use", id: "c1", tool: "mcp__concierge__react", input: {} });
    await settled();
    t.clock.advance(THINKING_TONE_AFTER_MS - 1);
    expect(t.played).toEqual([]);
  });

  it("plays no tone once something is said, though the turn goes on working", async () => {
    const t = setup();
    t.conversation.heard("明天有什么安排", "");
    t.conversation.endpoint();
    await settled();
    t.turns[0]?.push({ type: "said", text: "明天上午十点开会。" });
    await settled();
    t.speak(0, 1000);
    t.turns[0]?.push({ type: "tool_use", id: "c1", tool: "mcp__memory__write", input: {} });
    await settled();
    t.clock.advance(30_000);
    // Only the answer's audio: no tone after it.
    expect(t.played).toHaveLength(1);
  });

  it("drops a tone still playing when the guardian speaks again", async () => {
    const t = setup();
    t.conversation.heard("查一下天气", "");
    t.conversation.endpoint();
    await settled();
    t.clock.advance(THINKING_TONE_AFTER_MS);
    t.conversation.heard("算了", "");
    t.conversation.endpoint();
    await settled();
    expect(t.messages.filter((m) => m.type === "clear")).toHaveLength(1);
    expect(t.sent).toEqual(["查一下天气", "算了"]);
  });

  it("says what came before a tool call before the call, and nothing more while the tool runs", async () => {
    const t = setup();
    t.conversation.heard("check the build", "");
    t.conversation.endpoint();
    await settled();
    t.turns[0]?.push(
      { type: "text_delta", content: "Checking it now" },
      { type: "tool_use", id: "c1", tool: "Bash", input: {} },
    );
    await settled();
    expect(t.said.map((s) => s.text)).toEqual(["Checking it now"]);
    t.speak(0, 500);
    t.clock.advance(5000);
    expect(t.said.map((s) => s.text)).toEqual(["Checking it now"]);
  });

  it("says something went wrong when the turn fails before saying anything", async () => {
    const t = setup();
    t.conversation.heard("你好", "");
    t.conversation.endpoint();
    await settled();
    t.turns[0]?.push({ type: "error", error: "model unavailable" });
    t.turns[0]?.end();
    await settled();
    expect(t.said.map((s) => s.text)).toEqual(["出了点问题，详细内容在聊天里。"]);
  });

  it("ends the conversation when speaking stops or the chat refuses the turn", async () => {
    const t = setup();
    t.conversation.speakerListener.onClosed(new SpeakerError("unauthorized", "refused"));
    expect(t.failed()).toBe("speaking-failed");

    const refused = createConversation({
      send: async () => {
        throw new Error("Session not found");
      },
      message: () => {},
      audio: () => {},
      fail: (reason) => reasons.push(reason),
      end: () => {},
    });
    const reasons: string[] = [];
    refused.heard("你好", "");
    refused.endpoint();
    await settled();
    expect(reasons).toEqual(["chat-refused"]);
  });
});

describe("saying goodbye", () => {
  // Rome answers the turn `text` with `reply`, and starts to play it.
  async function answered(t: ReturnType<typeof setup>, text: string, reply: string) {
    t.conversation.heard(text, "");
    t.conversation.endpoint();
    await settled();
    t.turns
      .at(-1)
      ?.push({ type: "turn_start", turnId: "t1", agent: "core:main" } as StreamAgentEvent, {
        type: "text",
        content: reply,
        agent: "core:main",
      });
    t.turns.at(-1)?.end();
    await settled();
    t.speak(t.said.length - 1, 2000);
  }

  it("sends nothing, says a farewell, and ends once it has played", () => {
    const t = setup();
    t.conversation.heard("好的，", "拜拜");
    t.conversation.endpoint();
    expect(t.sent).toEqual([]);
    expect(t.messages.filter((m) => m.type === "turn")).toEqual([]);
    // The words heard are cleared, so the client keeps nothing to send.
    expect(t.messages.filter((m) => m.type === "heard").at(-1)).toEqual({
      type: "heard",
      settled: "",
      pending: "",
    });
    expect(t.said.map((s) => s.text)).toEqual([FAREWELL.zh]);

    t.speak(0, 800);
    t.clock.advance(800 + FAREWELL_TAIL_MS - 1);
    expect(t.ends()).toBe(0);
    t.clock.advance(1);
    expect(t.ends()).toBe(1);
    t.clock.advance(FAREWELL_LIMIT_MS);
    expect(t.ends()).toBe(1);
    expect(t.failed()).toBeNull();
  });

  it("says it in the language the guardian spoke", () => {
    const t = setup();
    t.conversation.heard("OK, bye!", "");
    t.conversation.endpoint();
    expect(t.said.map((s) => s.text)).toEqual([FAREWELL.en]);
  });

  it("stops the reply playing, and takes nothing said after it", async () => {
    const t = setup();
    await answered(t, "明天几点开会？", "明天上午十点，在三楼会议室。");
    const stops = t.stops();
    t.conversation.heard("拜拜", "");
    t.conversation.endpoint();
    expect(t.stops()).toBe(stops + 1);
    expect(t.said.at(-1)?.text).toBe(FAREWELL.zh);

    t.conversation.heard("等一下", "");
    t.conversation.endpoint();
    expect(t.sent).toEqual(["明天几点开会？"]);
  });

  it("ends anyway when the farewell cannot be spoken", () => {
    const t = setup();
    t.conversation.heard("再见", "");
    t.conversation.endpoint();
    t.clock.advance(FAREWELL_LIMIT_MS - 1);
    expect(t.ends()).toBe(0);
    t.clock.advance(1);
    expect(t.ends()).toBe(1);
  });

  it("ends without a second farewell when said back to Rome's own, or as it comes back", async () => {
    for (const [turn, reply, back] of [
      ["我先去忙了", "好的，拜拜。", "拜拜"],
      ["我先去忙了", "好的，拜拜。", "好的拜拜"],
      ["That's all for now", "Okay, bye.", "Okay, bye."],
    ] as const) {
      const t = setup();
      await answered(t, turn, reply);
      const said = t.said.length;
      // Heard while Rome's farewell plays: its own voice, or the guardian's answer.
      t.conversation.heard(back, "");
      t.conversation.endpoint();
      expect(t.sent, back).toEqual([turn]);
      // Rome says nothing more.
      expect(t.said.length, back).toBe(said);
      // It ends once Rome's own words have played.
      t.clock.advance(2000 + FAREWELL_TAIL_MS - 1);
      expect(t.ends(), back).toBe(0);
      t.clock.advance(1);
      expect(t.ends(), back).toBe(1);
    }
  });

  it("waits for a reply still coming when said back to its farewell, then ends as it has played", async () => {
    const t = setup();
    t.conversation.heard("我先去忙了", "");
    t.conversation.endpoint();
    await settled();
    t.turns[0]?.push({ type: "turn_start", turnId: "t1", agent: "core:main" } as StreamAgentEvent, {
      type: "text_delta",
      content: "好的，拜拜。",
      agent: "core:main",
    });
    await settled();
    t.speak(0, 1000);
    t.conversation.heard("拜拜", "");
    t.conversation.endpoint();
    // The reply's stream ends with nothing more to say.
    t.clock.advance(500);
    t.turns[0]?.end();
    await settled();
    t.clock.advance(500 + FAREWELL_TAIL_MS - 1);
    expect(t.ends()).toBe(0);
    t.clock.advance(1);
    expect(t.ends()).toBe(1);
  });

  it("is not a turn that answers or asks", () => {
    const t = setup();
    for (const said of ["好的", "就这样吧", "要挂了吗？"]) {
      t.conversation.heard(said, "");
      t.conversation.endpoint();
    }
    t.clock.advance(FAREWELL_LIMIT_MS);
    expect(t.ends()).toBe(0);
    expect(t.sent).toEqual(["好的", "就这样吧", "要挂了吗？"]);
  });
});

describe("a call no one speaks on", () => {
  // The microphone sends audio every 100 ms for `ms`, as when not muted.
  function listening(t: ReturnType<typeof setup>, ms: number) {
    for (let gone = 0; gone < ms; gone += 100) {
      t.conversation.listened();
      t.clock.advance(100);
    }
  }

  // Rome answers the turn `text` with `reply`, which plays for 2 s.
  async function answered(t: ReturnType<typeof setup>, text: string, reply: string) {
    t.conversation.heard(text, "");
    t.conversation.endpoint();
    await settled();
    t.turns.at(-1)?.push({ type: "text", content: reply });
    t.turns.at(-1)?.end();
    await settled();
    t.speak(t.said.length - 1, 2000);
    listening(t, 2000);
  }

  it("asks whether the guardian is still there after 3 minutes of quiet, in their last language", async () => {
    const t = setup();
    await answered(t, "明天几点开会？", "明天上午十点。");
    listening(t, ASK_AFTER_MS - 100);
    expect(t.said.at(-1)?.text).toBe("明天上午十点。");
    listening(t, 100);
    expect(t.said.at(-1)?.text).toBe(STILL_THERE.zh);
    expect(t.sent).toEqual(["明天几点开会？"]);
    expect(t.ends()).toBe(0);
  });

  it("hangs up 30 s after its question has played, saying so, and ends as idle", async () => {
    const t = setup();
    await answered(t, "What's on tomorrow?", "A meeting at ten.");
    listening(t, ASK_AFTER_MS);
    expect(t.said.at(-1)?.text).toBe(STILL_THERE.en);
    t.speak(t.said.length - 1, 1000);
    listening(t, 1000 + ANSWER_WITHIN_MS - 100);
    expect(t.said.at(-1)?.text).toBe(STILL_THERE.en);
    listening(t, 100);
    expect(t.said.at(-1)?.text).toBe(IDLE_FAREWELL.en);
    t.speak(t.said.length - 1, 1500);
    listening(t, 1500 + FAREWELL_TAIL_MS);
    expect(t.ends()).toBe(1);
    expect(t.endReasons).toEqual(["idle"]);
    expect(t.failed()).toBeNull();
    expect(t.sent).toEqual(["What's on tomorrow?"]);
  });

  it("sends nothing for an answer that only says the guardian is there, and waits anew", async () => {
    const t = setup();
    await answered(t, "明天几点开会？", "明天上午十点。");
    listening(t, ASK_AFTER_MS);
    t.speak(t.said.length - 1, 1000);
    listening(t, 1000);
    t.conversation.heard("嗯，在呢", "");
    t.conversation.endpoint();
    expect(t.sent).toEqual(["明天几点开会？"]);
    expect(t.messages.filter((m) => m.type === "turn")).toHaveLength(1);
    // The quiet starts anew: no hang up 30 s on, a new question 3 minutes on.
    const said = t.said.length;
    listening(t, ANSWER_WITHIN_MS + 1000);
    expect(t.said.length).toBe(said);
    expect(t.ends()).toBe(0);
    listening(t, ASK_AFTER_MS - ANSWER_WITHIN_MS - 1000);
    expect(t.said.at(-1)?.text).toBe(STILL_THERE.zh);
  });

  it("waits anew in the language of a short answer", async () => {
    const t = setup();
    await answered(t, "What's on tomorrow?", "A meeting at ten.");
    listening(t, ASK_AFTER_MS);
    expect(t.said.at(-1)?.text).toBe(STILL_THERE.en);
    t.speak(t.said.length - 1, 1000);
    listening(t, 1000);
    t.conversation.heard("我在", "");
    t.conversation.endpoint();
    listening(t, ASK_AFTER_MS);
    expect(t.said.at(-1)?.text).toBe(STILL_THERE.zh);
  });

  it("counts the quiet once recognition takes back all it heard", async () => {
    const t = setup();
    await answered(t, "明天几点开会？", "明天上午十点。");
    t.conversation.heard("", "wor");
    t.conversation.heard("", "");
    listening(t, ASK_AFTER_MS);
    expect(t.said.at(-1)?.text).toBe(STILL_THERE.zh);
    expect(t.sent).toEqual(["明天几点开会？"]);
  });

  it("hangs up a call muted with a turn left unfinished", async () => {
    const t = setup();
    await answered(t, "明天几点开会？", "明天上午十点。");
    t.conversation.heard("", "帮我");
    // Muted: no audio comes, and recognition never ends the turn.
    t.clock.advance(MUTED_AFTER_MS + MUTED_HANG_UP_MS);
    expect(t.said.at(-1)?.text).toBe(IDLE_FAREWELL.zh);
    t.clock.advance(FAREWELL_LIMIT_MS);
    expect(t.endReasons).toEqual(["idle"]);
    expect(t.sent).toEqual(["明天几点开会？"]);
    // The words wait unsent in the message field.
    expect(t.messages.filter((m) => m.type === "heard").at(-1)).toEqual({
      type: "heard",
      settled: "",
      pending: "帮我",
    });
  });

  it("counts the quiet once a turn's words stall, though the microphone stays on", async () => {
    const t = setup();
    await answered(t, "What's on tomorrow?", "A meeting at ten.");
    // Recognition never ends the turn, and the microphone keeps sending audio.
    t.conversation.heard("book my ", "");
    listening(t, STALLED_AFTER_MS + ASK_AFTER_MS - 1000);
    expect(t.said.at(-1)?.text).toBe("A meeting at ten.");
    listening(t, 2000);
    expect(t.said.at(-1)?.text).toBe(STILL_THERE.en);
    t.speak(t.said.length - 1, 1000);
    listening(t, 1000 + ANSWER_WITHIN_MS);
    expect(t.said.at(-1)?.text).toBe(IDLE_FAREWELL.en);
    t.clock.advance(FAREWELL_LIMIT_MS);
    expect(t.endReasons).toEqual(["idle"]);
    expect(t.sent).toEqual(["What's on tomorrow?"]);
    expect(t.messages.filter((m) => m.type === "heard").at(-1)).toEqual({
      type: "heard",
      settled: "book my ",
      pending: "",
    });
  });

  it("does not count the quiet while a turn's words still change", async () => {
    const t = setup();
    await answered(t, "What's on tomorrow?", "A meeting at ten.");
    let words = "";
    for (let gone = 0; gone < ASK_AFTER_MS + STALLED_AFTER_MS; gone += 30_000) {
      words += "and ";
      t.conversation.heard("", words);
      listening(t, 30_000);
    }
    expect(t.said.map((s) => s.text)).not.toContain(STILL_THERE.en);
  });

  it("asks once more when its question was never heard, then hangs up", async () => {
    const t = setup();
    await answered(t, "What's on tomorrow?", "A meeting at ten.");
    listening(t, ASK_AFTER_MS);
    expect(t.said.at(-1)?.text).toBe(STILL_THERE.en);
    // Speech fails before any of the question's audio.
    const fails = () =>
      t.conversation.speakerListener.onSentenceError(
        t.said.at(-1)?.id ?? "",
        new SpeakerError("provider-unavailable", "gone"),
      );
    fails();
    listening(t, ANSWER_WITHIN_MS + 1000);
    expect(t.said.at(-1)?.text).toBe(STILL_THERE.en);
    expect(t.ends()).toBe(0);
    listening(t, ASK_AFTER_MS - ANSWER_WITHIN_MS - 1000);
    expect(t.said.filter((s) => s.text === STILL_THERE.en)).toHaveLength(2);
    fails();
    listening(t, ASK_AFTER_MS);
    expect(t.said.at(-1)?.text).toBe(IDLE_FAREWELL.en);
    t.clock.advance(FAREWELL_LIMIT_MS);
    expect(t.endReasons).toEqual(["idle"]);
  });

  it("takes the words after a question never heard as a turn", async () => {
    const t = setup();
    await answered(t, "What's on tomorrow?", "A meeting at ten.");
    listening(t, ASK_AFTER_MS);
    t.conversation.speakerListener.onSentenceError(
      t.said.at(-1)?.id ?? "",
      new SpeakerError("provider-unavailable", "gone"),
    );
    t.conversation.heard("Yes", "");
    t.conversation.endpoint();
    expect(t.sent).toEqual(["What's on tomorrow?", "Yes"]);
  });

  it("takes words begun before its question could be heard as a turn", async () => {
    const t = setup();
    await answered(t, "What's on tomorrow?", "A meeting at ten.");
    listening(t, ASK_AFTER_MS);
    expect(t.said.at(-1)?.text).toBe(STILL_THERE.en);
    t.conversation.heard("Yes", "");
    t.speak(t.said.length - 1, 1000);
    t.conversation.endpoint();
    expect(t.sent).toEqual(["What's on tomorrow?", "Yes"]);
  });

  it("leaves stalled words out of what is heard after its question", async () => {
    const t = setup();
    await answered(t, "What's on tomorrow?", "A meeting at ten.");
    t.conversation.heard("book my ", "");
    listening(t, STALLED_AFTER_MS + ASK_AFTER_MS + 1000);
    expect(t.said.at(-1)?.text).toBe(STILL_THERE.en);
    t.speak(t.said.length - 1, 1000);
    // The question coming back is no turn.
    t.conversation.heard("Are you still there?", "");
    t.conversation.endpoint();
    listening(t, 1000);
    t.conversation.heard("Yes", "");
    t.conversation.endpoint();
    expect(t.sent).toEqual(["What's on tomorrow?"]);
    expect(t.messages.filter((m) => m.type === "turn")).toHaveLength(1);
  });

  it("sends an answer that says more as a turn", async () => {
    const t = setup();
    await answered(t, "明天几点开会？", "明天上午十点。");
    listening(t, ASK_AFTER_MS);
    t.speak(t.said.length - 1, 1000);
    listening(t, 1000);
    t.conversation.heard("在，帮我订个会议室", "");
    t.conversation.endpoint();
    expect(t.sent).toEqual(["明天几点开会？", "在，帮我订个会议室"]);
  });

  it("does not take its own question coming back as an answer", async () => {
    const t = setup();
    await answered(t, "明天几点开会？", "明天上午十点。");
    listening(t, ASK_AFTER_MS);
    t.speak(t.said.length - 1, 1000);
    t.conversation.heard("你还在吗", "");
    t.conversation.endpoint();
    listening(t, 1000 + ANSWER_WITHIN_MS);
    expect(t.sent).toEqual(["明天几点开会？"]);
    expect(t.said.at(-1)?.text).toBe(IDLE_FAREWELL.zh);
  });

  it("does not count the quiet while the agent works or Rome speaks", async () => {
    const t = setup();
    t.conversation.heard("帮我查一下航班", "");
    t.conversation.endpoint();
    await settled();
    // The agent works for 5 minutes, the tone playing now and then.
    listening(t, ASK_AFTER_MS + 2 * 60_000);
    expect(t.said.map((s) => s.text)).not.toContain(STILL_THERE.zh);
    t.turns[0]?.push({ type: "text", content: "查到了，下午三点起飞。" });
    t.turns[0]?.end();
    await settled();
    t.speak(t.said.length - 1, 2000);
    listening(t, 2000 + ASK_AFTER_MS - 100);
    expect(t.said.at(-1)?.text).toBe("查到了，下午三点起飞。");
    listening(t, 100);
    expect(t.said.at(-1)?.text).toBe(STILL_THERE.zh);
  });

  it("does not wait for work still running elsewhere, such as the chat's own turn", async () => {
    const t = setup({ chatBusy: () => true });
    await answered(t, "帮我开个任务", "好，任务开好了。");
    listening(t, ASK_AFTER_MS);
    expect(t.said.at(-1)?.text).toBe(STILL_THERE.zh);
  });

  it("does not ask while muted, and hangs up after 10 minutes", async () => {
    const t = setup();
    await answered(t, "明天几点开会？", "明天上午十点。");
    // Muted: no audio comes.
    t.clock.advance(MUTED_HANG_UP_MS - 100);
    expect(t.said.at(-1)?.text).toBe("明天上午十点。");
    expect(t.ends()).toBe(0);
    t.clock.advance(100);
    expect(t.said.at(-1)?.text).toBe(IDLE_FAREWELL.zh);
    t.clock.advance(FAREWELL_LIMIT_MS);
    expect(t.endReasons).toEqual(["idle"]);
  });

  it("waits anew once the microphone is back", async () => {
    const t = setup();
    await answered(t, "明天几点开会？", "明天上午十点。");
    t.clock.advance(5 * 60_000);
    // Unmuted: the guardian is there.
    listening(t, ASK_AFTER_MS - 100);
    expect(t.said.at(-1)?.text).toBe("明天上午十点。");
    listening(t, 100);
    expect(t.said.at(-1)?.text).toBe(STILL_THERE.zh);
  });

  it("sends nothing for such an answer said over its question", async () => {
    const t = setup();
    await answered(t, "What's on tomorrow?", "A meeting at ten.");
    listening(t, ASK_AFTER_MS);
    t.speak(t.said.length - 1, 1500);
    listening(t, 300);
    // Enough words to stop the question.
    const stops = t.stops();
    t.conversation.heard("I'm here", "");
    expect(t.stops()).toBe(stops + 1);
    t.conversation.endpoint();
    expect(t.sent).toEqual(["What's on tomorrow?"]);
  });

  it("still hangs up when a late result is offered while it waits for an answer", async () => {
    const t = setup();
    await answered(t, "明天几点开会？", "明天上午十点。");
    listening(t, ASK_AFTER_MS);
    t.speak(t.said.length - 1, 1000);
    listening(t, 1000);
    t.conversation.arrived({
      sessionId: "concierge",
      turnId: "system-1",
      role: "assistant",
      content: JSON.stringify([{ type: "text", content: "会议室订好了。" }]),
    });
    await settled();
    listening(t, OFFER_AFTER_QUIET_MS);
    expect(t.said.at(-1)?.text).not.toBe(STILL_THERE.zh);
    t.speak(t.said.length - 1, 1000);
    listening(t, 1000 + ANSWER_WITHIN_MS);
    expect(t.said.at(-1)?.text).toBe(IDLE_FAREWELL.zh);
  });

  it("takes a short answer to a late result offered since as that offer's answer", async () => {
    const t = setup();
    await answered(t, "明天几点开会？", "明天上午十点。");
    listening(t, ASK_AFTER_MS);
    t.speak(t.said.length - 1, 1000);
    listening(t, 1000);
    t.conversation.arrived({
      sessionId: "concierge",
      turnId: "system-1",
      role: "assistant",
      content: JSON.stringify([{ type: "text", content: "会议室订好了。" }]),
    });
    await settled();
    listening(t, OFFER_AFTER_QUIET_MS);
    t.speak(t.said.length - 1, 1000);
    listening(t, 1000);
    t.conversation.heard("好的", "");
    t.conversation.endpoint();
    expect(t.sent).toEqual(["明天几点开会？", "好的"]);
    expect(t.notes[1]).toContain("会议室订好了。");
  });

  it("forgets a late result left unanswered once it asks whether the guardian is there", async () => {
    const t = setup();
    await answered(t, "明天几点开会？", "明天上午十点。");
    t.conversation.arrived({
      sessionId: "concierge",
      turnId: "system-1",
      role: "assistant",
      content: JSON.stringify([{ type: "text", content: "会议室订好了。" }]),
    });
    await settled();
    listening(t, OFFER_AFTER_QUIET_MS);
    t.speak(t.said.length - 1, 1000);
    listening(t, 1000 + ASK_AFTER_MS);
    expect(t.said.at(-1)?.text).toBe(STILL_THERE.zh);
    t.speak(t.said.length - 1, 1000);
    listening(t, 1000);
    t.conversation.heard("在", "");
    t.conversation.endpoint();
    expect(t.sent).toEqual(["明天几点开会？"]);
  });

  it("watches the quiet after a reply that ends silently while its tone plays", async () => {
    const t = setup();
    t.conversation.heard("把这个存一下", "");
    t.conversation.endpoint();
    await settled();
    listening(t, THINKING_TONE_AFTER_MS + 100);
    // The reply says nothing, and ends as its tone still plays.
    t.turns[0]?.end();
    await settled();
    listening(t, ASK_AFTER_MS + THINKING_TONE_MS);
    expect(t.said.at(-1)?.text).toBe(STILL_THERE.zh);
  });

  it("says once when a minute is left, after the reply playing", async () => {
    const t = setup();
    await answered(t, "讲个故事", "从前有座山。");
    t.conversation.heard("然后呢", "");
    t.conversation.endpoint();
    await settled();
    t.turns[1]?.push({ type: "text", content: "山里有座庙。" });
    await settled();
    t.speak(t.said.length - 1, 3000);
    t.conversation.timeNearlyUp();
    expect(t.said.at(-1)?.text).toBe("山里有座庙。");
    t.turns[1]?.end();
    await settled();
    listening(t, 3000);
    expect(t.said.at(-1)?.text).toBe(TIME_LEFT.zh);
    t.speak(t.said.length - 1, 1000);
    listening(t, 2000);
    expect(t.said.filter((s) => s.text === TIME_LEFT.zh)).toHaveLength(1);
  });

  it("says it once the guardian has muted with a turn left unfinished", async () => {
    const t = setup();
    await answered(t, "明天几点开会？", "明天上午十点。");
    t.conversation.heard("", "帮我");
    t.clock.advance(MUTED_AFTER_MS);
    t.conversation.timeNearlyUp();
    expect(t.said.at(-1)?.text).toBe(TIME_LEFT.zh);
    t.speak(t.said.length - 1, 1000);
    t.clock.advance(2000);
    expect(t.said.filter((s) => s.text === TIME_LEFT.zh)).toHaveLength(1);
  });

  it("says it in a quiet gap while the agent works after saying something", async () => {
    const t = setup();
    t.conversation.heard("查一下航班", "");
    t.conversation.endpoint();
    await settled();
    t.turns[0]?.push({ type: "text", content: "我查一下。" });
    await settled();
    t.speak(t.said.length - 1, 1000);
    listening(t, 1000);
    t.conversation.timeNearlyUp();
    listening(t, THINKING_TONE_MS + 1000);
    expect(t.said.map((s) => s.text)).toContain(TIME_LEFT.zh);
  });

  it("leaves stalled words out of what is heard after it", async () => {
    const t = setup();
    await answered(t, "What's on tomorrow?", "A meeting at ten.");
    t.conversation.heard("book my ", "");
    listening(t, STALLED_AFTER_MS + 1000);
    t.conversation.timeNearlyUp();
    expect(t.said.at(-1)?.text).toBe(TIME_LEFT.en);
    t.speak(t.said.length - 1, 1500);
    listening(t, 500);
    // The line coming back is no turn.
    t.conversation.heard("One minute left on this call.", "");
    t.conversation.endpoint();
    expect(t.sent).toEqual(["What's on tomorrow?"]);
  });

  it("says it while the agent works, before anything is said", async () => {
    const t = setup();
    t.conversation.heard("What flights are there?", "");
    t.conversation.endpoint();
    await settled();
    t.conversation.timeNearlyUp();
    expect(t.said.at(-1)?.text).toBe(TIME_LEFT.en);
  });
});

describe("words said over the reply, with a judge", () => {
  /** A reply of two sentences, the first playing for 3 s. */
  async function speaking(t: ReturnType<typeof setup>) {
    t.conversation.heard("讲个故事", "");
    t.conversation.endpoint();
    await settled();
    t.turns[0]?.push({ type: "text_delta", content: "从前有座山。山里有座庙。" });
    await settled();
    t.speak(0, 3000);
    expect(t.states().at(-1)).toBe("speaking");
  }

  it("goes on speaking when the guardian only listens along, and sends the words with their next turn", async () => {
    const j = standInJudge();
    const t = setup({ judge: j.judge });
    await speaking(t);

    t.conversation.heard("", "嗯");
    // The model is asked about the words, with what Rome is saying.
    expect(j.asked).toEqual([{ heard: "嗯", saying: ["从前有座山。"], finished: false }]);
    j.answer(0, "backchannel");
    await settled();
    // The same words with punctuation are not asked about again.
    t.conversation.heard("嗯，", "");
    t.conversation.endpoint();
    expect(j.asked).toHaveLength(1);
    await settled();
    expect(t.stops()).toBe(0);
    expect(t.messages.filter((m) => m.type === "clear")).toEqual([]);
    expect(t.sent).toEqual(["讲个故事"]);
    expect(t.states().at(-1)).toBe("speaking");

    // The rest of the reply is still said and played, and the words wait.
    t.turns[0]?.end();
    await settled();
    t.speak(1, 1000);
    t.clock.advance(5000);
    expect(t.sent).toEqual(["讲个故事"]);
    // They go to the chat with the guardian's next turn.
    t.conversation.heard("那庙里有谁", "");
    t.conversation.endpoint();
    await settled();
    expect(t.sent).toEqual(["讲个故事", "嗯， 那庙里有谁"]);
  });

  it("asks again, told the turn has ended, when the words so far were too few to tell", async () => {
    const j = standInJudge();
    const t = setup({ judge: j.judge });
    await speaking(t);
    t.conversation.heard("", "OK");
    j.answer(0, "unsure");
    await settled();
    t.conversation.heard("OK", "");
    t.conversation.endpoint();
    await settled();
    expect(j.asked.map((a) => [a.heard, a.finished])).toEqual([
      ["OK", false],
      ["OK", true],
    ]);
    j.answer(1, "backchannel");
    await settled();
    expect(t.stops()).toBe(0);
    expect(t.sent).toEqual(["讲个故事"]);
  });

  it("bounds how long Rome talks over the guardian, however many questions their words take", async () => {
    const j = standInJudge();
    const t = setup({ judge: j.judge });
    await speaking(t);
    t.conversation.heard("", "那个");
    t.clock.advance(1000);
    j.answer(0, "unsure");
    await settled();
    t.conversation.heard("", "那个我想");
    expect(j.asked).toHaveLength(2);
    // The wait runs from the first question, not from each.
    t.clock.advance(OVER_SPEECH_WAIT_MS - 1000);
    expect(t.stops()).toBe(1);
  });

  it("stops at once for a short word the model takes as the turn", async () => {
    const j = standInJudge();
    const t = setup({ judge: j.judge });
    await speaking(t);

    // Two characters: the word count alone would not stop Rome.
    t.conversation.heard("", "等下");
    expect(t.stops()).toBe(0);
    j.answer(0, "interrupt");
    await settled();
    expect(t.stops()).toBe(1);
    expect(t.messages.at(-2)).toEqual({ type: "clear" });
    expect(t.states().at(-1)).toBe("listening");

    t.conversation.heard("等下", "");
    t.conversation.endpoint();
    await settled();
    expect(t.sent).toEqual(["讲个故事", "等下"]);
  });

  it("waits for the verdict on a turn ended over the reply, and sends held words with the next turn", async () => {
    const j = standInJudge();
    const t = setup({ judge: j.judge });
    await speaking(t);

    t.conversation.heard("OK", "");
    t.conversation.endpoint();
    await settled();
    // The verdict on the words asked about decides the turn: Rome goes on meanwhile.
    expect(j.asked.map((a) => a.heard)).toEqual(["OK"]);
    expect(t.sent).toEqual(["讲个故事"]);
    j.answer(0, "backchannel");
    await settled();
    expect(t.sent).toEqual(["讲个故事"]);
    expect(t.stops()).toBe(0);

    // A turn of the guardian's while Rome still speaks takes the held words with it.
    t.conversation.heard("那庙里有谁", "");
    j.answer(1, "interrupt");
    await settled();
    t.conversation.endpoint();
    await settled();
    expect(t.stops()).toBe(1);
    expect(t.sent).toEqual(["讲个故事", "OK 那庙里有谁"]);
  });

  it("stops the reply as without a judge when no verdict comes in time, or the judge fails", async () => {
    const j = standInJudge();
    const t = setup({ judge: j.judge });
    await speaking(t);

    // Slow: the word count decides once the wait is over.
    t.conversation.heard("", "停一下");
    expect(t.stops()).toBe(0);
    t.clock.advance(OVER_SPEECH_WAIT_MS);
    expect(t.stops()).toBe(1);
    t.conversation.heard("停一下", "");
    t.conversation.endpoint();
    await settled();
    expect(t.sent).toEqual(["讲个故事", "停一下"]);

    // A turn ended over the reply with no verdict in time is sent, and stops it.
    t.turns[1]?.push({ type: "text_delta", content: "好的。我停下了。" });
    await settled();
    t.speak(2, 3000);
    t.conversation.heard("OK", "");
    t.conversation.endpoint();
    await settled();
    expect(t.sent).toHaveLength(2);
    t.clock.advance(OVER_SPEECH_WAIT_MS);
    await settled();
    expect(t.sent).toEqual(["讲个故事", "停一下", "OK"]);
    expect(t.stops()).toBe(2);

    // Failed: the word count decides.
    t.turns[2]?.push({ type: "text_delta", content: "收到。还有别的吗？" });
    await settled();
    t.speak(4, 3000);
    t.conversation.heard("", "嗯");
    j.fail(j.asked.length - 1);
    await settled();
    expect(t.stops()).toBe(2);
    // Too few words to stop Rome by count: the next words are asked about again.
    t.conversation.heard("", "嗯，等一下");
    expect(t.stops()).toBe(2);
    j.fail(j.asked.length - 1);
    await settled();
    expect(t.stops()).toBe(3);
  });

  it("lets go of words held for the end of the reply when the guardian says goodbye", async () => {
    const j = standInJudge();
    const t = setup({ judge: j.judge });
    await speaking(t);
    t.conversation.heard("嗯", "");
    j.answer(0, "backchannel");
    await settled();
    t.conversation.endpoint();
    await settled();

    t.conversation.heard("拜拜", "");
    t.conversation.endpoint();
    await settled();
    expect(t.said.at(-1)?.text).toBe(FAREWELL.zh);
    t.speak(t.said.length - 1, 500);
    t.clock.advance(FAREWELL_LIMIT_MS);
    expect(t.ends()).toBe(1);
    expect(t.sent).toEqual(["讲个故事"]);
  });

  it("judges an answer said after Rome's audio, while the agent's turn is still ending, and sends it when it takes the turn", async () => {
    const j = standInJudge();
    const t = setup({ judge: j.judge });
    await speaking(t);
    t.speak(1, 1000);
    // The audio has played, but the turn has not ended.
    t.clock.advance(4500);
    expect(t.states().at(-1)).toBe("thinking");
    t.conversation.heard("好的", "");
    t.conversation.endpoint();
    await settled();
    expect(j.asked).toEqual([
      { heard: "好的", saying: ["从前有座山。", "山里有座庙。"], finished: false },
    ]);
    expect(t.sent).toEqual(["讲个故事"]);
    j.answer(0, "interrupt");
    await settled();
    expect(t.sent).toEqual(["讲个故事", "好的"]);
    expect(t.signals[0]?.aborted).toBe(true);
  });

  /** Rome says one sentence, then the agent looks something up, its turn still going. */
  async function working(t: ReturnType<typeof setup>) {
    t.conversation.heard("帮我查一下明天的天气", "");
    t.conversation.endpoint();
    await settled();
    t.turns[0]?.push({ type: "text_delta", content: "好，我查一下。\n" });
    await settled();
    t.turns[0]?.push({ type: "tool_use", id: "c1", tool: "WebSearch", input: {} });
    await settled();
    t.speak(0, 800);
  }

  it("holds an 嗯 said while the agent works after its first sentence, and says the rest of the answer", async () => {
    const j = standInJudge();
    const t = setup({ judge: j.judge });
    await working(t);
    // The first sentence has played and its echo time has passed: the agent still works.
    t.clock.advance(800 + 3000);
    expect(t.states().at(-1)).toBe("thinking");
    t.conversation.heard("嗯", "");
    expect(j.asked).toEqual([{ heard: "嗯", saying: ["好，我查一下。"], finished: false }]);
    j.answer(0, "backchannel");
    await settled();
    t.conversation.endpoint();
    await settled();
    expect(t.sent).toEqual(["帮我查一下明天的天气"]);
    expect(t.signals[0]?.aborted).toBe(false);
    expect(t.stops()).toBe(0);

    // The agent's work ends, and the rest of the answer is said.
    t.turns[0]?.push({ type: "text_delta", content: "明天晴，最高二十度。" });
    t.turns[0]?.end();
    await settled();
    expect(t.said.map((s) => s.text)).toEqual(["好，我查一下。", "明天晴，最高二十度。"]);
    t.speak(1, 1000);
    t.clock.advance(5000);
    // The words go to the chat with the guardian's next turn.
    t.conversation.heard("那后天呢", "");
    t.conversation.endpoint();
    await settled();
    expect(t.sent).toEqual(["帮我查一下明天的天气", "嗯 那后天呢"]);
  });

  it("asks about a word of Rome's coming back while the agent works once the turn ends, and goes on when it is not the guardian's", async () => {
    const j = standInJudge();
    const t = setup({ judge: j.judge });
    await working(t);
    // Recognition runs behind: part of Rome's line comes back after its audio.
    t.clock.advance(800 + 300);
    t.conversation.heard("一下", "");
    // Rome's own words are not asked about as they come in.
    expect(j.asked).toEqual([]);
    t.conversation.endpoint();
    expect(j.asked).toEqual([{ heard: "一下", saying: ["好，我查一下。"], finished: true }]);
    j.answer(0, "backchannel");
    await settled();
    expect(t.sent).toEqual(["帮我查一下明天的天气"]);
    expect(t.signals[0]?.aborted).toBe(false);
  });

  it("judges words said while the agent works after only a line that names its work", async () => {
    const j = standInJudge();
    const t = setup({ judge: j.judge });
    t.conversation.heard("帮我查一下明天的天气", "");
    t.conversation.endpoint();
    await settled();
    t.turns[0]?.push({ type: "tool_use", id: "c1", tool: "WebSearch", input: {} });
    await settled();
    expect(t.said).toHaveLength(1);
    t.speak(0, 800);
    t.clock.advance(4000);
    t.conversation.heard("嗯", "");
    t.conversation.endpoint();
    expect(j.asked.map((a) => a.heard)).toEqual(["嗯"]);
    j.answer(0, "backchannel");
    await settled();
    expect(t.sent).toEqual(["帮我查一下明天的天气"]);
    expect(t.signals[0]?.aborted).toBe(false);
  });

  it("sends words said before Rome has said anything without judging them", async () => {
    const j = standInJudge();
    const t = setup({ judge: j.judge });
    t.conversation.heard("帮我查一下明天的天气", "");
    t.conversation.endpoint();
    await settled();
    // Recognition ends the turn early, and the guardian goes on.
    t.conversation.heard("北京的", "");
    t.conversation.endpoint();
    await settled();
    expect(j.asked).toEqual([]);
    expect(t.sent).toEqual(["帮我查一下明天的天气", "北京的"]);
    expect(t.signals[0]?.aborted).toBe(true);
  });

  it("sends words said while the agent works when no verdict comes in time", async () => {
    const j = standInJudge();
    const t = setup({ judge: j.judge });
    await working(t);
    t.clock.advance(800 + 3000);
    t.conversation.heard("嗯", "");
    t.conversation.endpoint();
    await settled();
    expect(t.sent).toEqual(["帮我查一下明天的天气"]);
    t.clock.advance(OVER_SPEECH_WAIT_MS);
    await settled();
    expect(t.sent).toEqual(["帮我查一下明天的天气", "嗯"]);
    expect(t.signals[0]?.aborted).toBe(true);
  });

  it("holds a backchannel judged while Rome spoke, though the turn ends after its audio", async () => {
    const j = standInJudge();
    const t = setup({ judge: j.judge });
    await speaking(t);
    t.turns[0]?.end();
    await settled();
    t.conversation.heard("", "嗯");
    j.answer(0, "backchannel");
    await settled();
    t.speak(1, 500);
    t.clock.advance(5000);
    t.conversation.heard("嗯", "");
    t.conversation.endpoint();
    await settled();
    expect(t.sent).toEqual(["讲个故事"]);
    expect(t.stops()).toBe(0);
  });

  it("judges a turn that ends while the one before awaits its verdict together with it", async () => {
    const j = standInJudge();
    const t = setup({ judge: j.judge });
    await speaking(t);
    t.conversation.heard("嗯", "");
    t.conversation.endpoint();
    t.conversation.heard("嗯", "");
    t.conversation.endpoint();
    await settled();
    expect(j.asked.map((a) => [a.heard, a.finished])).toEqual([
      ["嗯", false],
      ["嗯", false],
      ["嗯 嗯", true],
    ]);
    // Earlier questions failing leaves nothing unhandled.
    j.fail(0);
    j.fail(1);
    j.answer(2, "backchannel");
    await settled();
    expect(t.stops()).toBe(0);
    expect(t.sent).toEqual(["讲个故事"]);
  });

  it("tells the judge only the sentences that have begun to play, though speech runs ahead", async () => {
    const j = standInJudge();
    const t = setup({ judge: j.judge });
    t.conversation.heard("讲个故事", "");
    t.conversation.endpoint();
    await settled();
    t.turns[0]?.push({ type: "text_delta", content: "从前有座山。山里有座庙。要再讲一个吗？" });
    await settled();
    for (let i = 0; i < 3; i++) t.speak(i, 3000);
    t.conversation.heard("", "嗯");
    expect(j.asked[0]?.saying).toEqual(["从前有座山。"]);
    j.answer(0, "backchannel");
    await settled();
    t.clock.advance(3500);
    t.conversation.heard("", "嗯，好");
    expect(j.asked[1]?.saying).toEqual(["从前有座山。", "山里有座庙。"]);
  });

  it("forgets the sentences a stopped reply never played, and what came before the guardian's turn", async () => {
    const j = standInJudge();
    const t = setup({ judge: j.judge });
    t.conversation.heard("讲个故事", "");
    t.conversation.endpoint();
    await settled();
    t.turns[0]?.push({ type: "text_delta", content: "从前有座山。要再讲一个吗？" });
    await settled();
    for (let i = 0; i < 2; i++) t.speak(i, 3000);
    t.clock.advance(1000);
    // Stopped before its question played.
    t.conversation.heard("", "换一个");
    j.answer(0, "interrupt");
    await settled();
    t.conversation.heard("换一个", "");
    t.conversation.endpoint();
    await settled();
    t.turns[1]?.push({ type: "text_delta", content: "好的。" });
    t.turns[1]?.end();
    await settled();
    t.speak(2, 3000);
    t.clock.advance(2500);
    t.conversation.heard("", "嗯");
    // Nor what Rome said before the guardian's turn, such as a question it answered.
    expect(j.asked.at(-1)?.saying).toEqual(["好的。"]);
  });

  it("does not ask about Rome's own words when recognition turns the words into them", async () => {
    const j = standInJudge();
    const t = setup({ judge: j.judge });
    await speaking(t);
    t.conversation.heard("", "从前有座小");
    // While the question is out, recognition settles the words as Rome's own sentence.
    t.conversation.heard("", "从前有座山");
    j.answer(0, "unsure");
    await settled();
    expect(j.asked.map((a) => a.heard)).toEqual(["从前有座小"]);
  });

  it("leaves a lone word to the verdict at the end of the turn, however late the end comes", async () => {
    const j = standInJudge();
    const t = setup({ judge: j.judge });
    await speaking(t);
    t.conversation.heard("", "嗯");
    j.answer(0, "unsure");
    await settled();
    t.clock.advance(OVER_SPEECH_WAIT_MS + 100);
    t.conversation.heard("嗯", "");
    t.conversation.endpoint();
    await settled();
    expect(j.asked.map((a) => [a.heard, a.finished])).toEqual([
      ["嗯", false],
      ["嗯", true],
    ]);
    j.answer(1, "backchannel");
    await settled();
    expect(t.stops()).toBe(0);
    expect(t.sent).toEqual(["讲个故事"]);
  });

  it("does not stop Rome on an interrupt verdict once the words have become its own", async () => {
    const j = standInJudge();
    const t = setup({ judge: j.judge });
    await speaking(t);
    t.conversation.heard("", "从前有座小");
    t.conversation.heard("", "从前有座山");
    j.answer(0, "interrupt");
    await settled();
    expect(t.stops()).toBe(0);
  });

  it("sends a joined turn judged a backchannel when the reply has already stopped", async () => {
    const j = standInJudge();
    const t = setup({ judge: j.judge });
    await speaking(t);
    t.conversation.heard("嗯", "");
    t.conversation.endpoint();
    await settled();
    t.conversation.heard("", "等一下");
    j.answer(1, "interrupt");
    await settled();
    expect(t.stops()).toBe(1);
    t.conversation.heard("等一下", "");
    t.conversation.endpoint();
    await settled();
    j.answer(2, "backchannel");
    await settled();
    expect(t.sent).toEqual(["讲个故事", "嗯 等一下"]);
  });

  it("asks nothing of words said once Rome has finished speaking", async () => {
    const j = standInJudge();
    const t = setup({ judge: j.judge });
    await speaking(t);
    t.turns[0]?.end();
    await settled();
    t.speak(1, 1000);
    t.clock.advance(5000);
    expect(t.states().at(-1)).toBe("listening");

    t.conversation.heard("好的", "");
    t.conversation.endpoint();
    await settled();
    expect(j.asked).toEqual([]);
    expect(t.sent).toEqual(["讲个故事", "好的"]);
  });
});

describe("the spoken turn's note", () => {
  it("asks for a secretary's answer on the phone, and no decision by voice on what needs its text", () => {
    for (const rule of [
      "Lead with the conclusion, in one or two",
      "Do not repeat back what they said",
      "do not ask follow-up questions",
      "no headings, lists or other formatting",
      "at most two options",
      "If something went wrong",
      "the details are in the chat",
      "only mentioned on the call",
      "may be made by voice",
      "core:set_call_voice",
    ]) {
      expect(SPOKEN_TURN_NOTE).toContain(rule);
    }
    expect(SPOKEN_TURN_NOTE.startsWith("<voice_context>")).toBe(true);
    expect(SPOKEN_TURN_NOTE.endsWith("</voice_context>")).toBe(true);
  });
});

describe("late messages in a voice conversation", () => {
  /** A message the Concierge adds outside the guardian's spoken turns. */
  const late = (turnId: string, text: string, replyTo?: string, id?: string) => ({
    ...(id ? { id } : {}),
    sessionId: "concierge",
    turnId,
    role: "assistant",
    content: JSON.stringify([
      ...(replyTo ? [{ type: "reply_to", messageId: replyTo, author: "guardian", text: "…" }] : []),
      { type: "text", content: text },
    ]),
  });
  const texts = (c: ReturnType<typeof setup>) => c.said.map((s) => s.text);
  /** Rome speaks its question, and the guardian answers. */
  const answer = (c: ReturnType<typeof setup>, words: string) => {
    c.speak(c.said.length - 1);
    c.clock.advance(1000);
    c.conversation.heard(words, "");
    c.conversation.endpoint();
  };

  it("asks once both are quiet for 3 s, and sends the answer to the chat with what was asked", async () => {
    const c = setup({ tasksOf: oneTask });
    c.conversation.arrived(late("system-1", "酒店查好了。一共三家。", "start-1", "msg-1"));
    await settled();
    c.clock.advance(OFFER_AFTER_QUIET_MS - 1);
    expect(c.said).toEqual([]);
    c.clock.advance(1);
    expect(texts(c)).toEqual(["「夏威夷酒店」有结果了，要听吗？"]);

    answer(c, "念一下，然后再查下明天天气");
    // Whatever the answer, it is the guardian's turn. The agent reads it.
    expect(c.sent).toEqual(["念一下，然后再查下明天天气"]);
    expect(c.notes[0]).toContain('"「夏威夷酒店」有结果了，要听吗？"');
    expect(c.notes[0]).toContain("message msg-1");
    expect(c.notes[0]).toContain("酒店查好了。一共三家。");
    await settled();
    c.turns[0]?.push({ type: "said", text: "三家酒店都在海边。明天晴。" });
    c.turns[0]?.end();
    await settled();
    expect(texts(c).slice(1)).toEqual(["三家酒店都在海边。", "明天晴。"]);
  });

  it("adds the note to the next turn only", async () => {
    const c = setup();
    c.conversation.arrived(late("system-1", "PR 合并了。"));
    await settled();
    c.clock.advance(OFFER_AFTER_QUIET_MS);
    answer(c, "先不用");
    c.turns[0]?.end();
    await settled();
    c.conversation.heard("明天几点开会", "");
    c.conversation.endpoint();
    expect(c.sent).toEqual(["先不用", "明天几点开会"]);
    expect(c.notes[0]).toContain("PR 合并了。");
    expect(c.notes[1]).toBeUndefined();
  });

  it("waits while the guardian speaks and while Rome answers", async () => {
    const c = setup();
    c.conversation.heard("帮我看看", "");
    c.conversation.arrived(late("system-1", "PR 合并了。"));
    c.clock.advance(5_000);
    expect(c.said).toEqual([]);
    c.conversation.endpoint();
    expect(c.notes).toEqual([undefined]);
    await settled();
    c.turns[0]?.push({ type: "said", text: "好的，我去看。" });
    c.turns[0]?.end();
    await settled();
    expect(texts(c)).toEqual(["好的，我去看。"]);
    c.speak(0, 2_000);
    // Rome speaks for 2 s, then both are quiet for 3 s.
    c.clock.advance(2_000 + OFFER_AFTER_QUIET_MS - 1);
    expect(c.said).toHaveLength(1);
    c.clock.advance(1);
    expect(texts(c)[1]).toBe("有新消息了，要听吗？");
  });

  it("asks about each new report on a task, but about one report once", async () => {
    const c = setup({ tasksOf: oneTask });
    c.conversation.arrived(late("system-1", "要订哪天的？", "start-1", "msg-1"));
    await settled();
    c.clock.advance(OFFER_AFTER_QUIET_MS);
    expect(texts(c)).toEqual(["「夏威夷酒店」有结果了，要听吗？"]);
    answer(c, "念吧");
    c.turns[0]?.end();
    await settled();
    // The same report's card, stored after Rome asked: it is not asked about again.
    c.conversation.arrived({
      id: "msg-2",
      sessionId: "concierge",
      turnId: "system-1",
      role: "assistant",
      content: JSON.stringify([
        { type: "widget", forwardedFrom: { chatId: "task-1", title: "夏威夷酒店" } },
      ]),
    });
    await settled();
    c.clock.advance(60_000);
    expect(c.said).toHaveLength(1);

    // The task reports again, such as its final result: Rome asks about it too.
    c.conversation.arrived(late("system-2", "订好了，十二月二十号。", "start-1", "msg-3"));
    await settled();
    c.clock.advance(OFFER_AFTER_QUIET_MS);
    expect(texts(c)).toHaveLength(2);
    answer(c, "念吧");
    expect(c.notes[1]).toContain("订好了，十二月二十号。");
    expect(c.notes[1]).toContain("message msg-3");
  });

  it("does not offer the messages of the guardian's own spoken turn", async () => {
    const c = setup();
    c.conversation.heard("查一下天气", "");
    c.conversation.endpoint();
    // The turn's message comes before its id is known.
    c.conversation.arrived(late("spoken-1", "明天晴。"));
    await settled();
    c.conversation.arrived(late("spoken-1", "温度二十度。"));
    c.turns[0]?.end();
    await settled();
    c.clock.advance(60_000);
    expect(c.said).toEqual([]);
  });

  it("tells only the newest report on a task, the one before being out of date", async () => {
    const c = setup({ tasksOf: oneTask });
    c.conversation.heard("说说别的", "");
    c.conversation.arrived(late("system-1", "还在跑，过了一半。", "start-1"));
    c.conversation.arrived(late("system-2", "跑完了，全部通过。", "start-1"));
    c.conversation.endpoint();
    await settled();
    c.turns[0]?.end();
    await settled();
    c.clock.advance(OFFER_AFTER_QUIET_MS);
    expect(texts(c)).toEqual(["「夏威夷酒店」有结果了，要听吗？"]);
    answer(c, "好，念吧");
    expect(c.notes[1]).toContain("跑完了，全部通过。");
    expect(c.notes[1]).not.toContain("过了一半");
  });

  it("asks one question at a time, the next only after the guardian answers", async () => {
    const c = setup();
    c.conversation.arrived(late("system-1", "A 跑完了。"));
    c.conversation.arrived(late("system-2", "B 跑完了。"));
    await settled();
    c.clock.advance(OFFER_AFTER_QUIET_MS);
    expect(texts(c)).toEqual(["有新消息了，要听吗？"]);
    c.speak(0);
    // No answer for a minute: the first question still waits.
    c.clock.advance(60_000);
    expect(c.said).toHaveLength(1);
    c.conversation.heard("要", "");
    c.conversation.endpoint();
    expect(c.notes[0]).toContain("A 跑完了。");
    expect(c.notes[0]).not.toContain("B 跑完了。");
    c.turns[0]?.end();
    await settled();
    c.clock.advance(OFFER_AFTER_QUIET_MS);
    expect(texts(c)[1]).toBe("有新消息了，要听吗？");
    answer(c, "好");
    expect(c.notes[1]).toContain("B 跑完了。");
  });

  it("files a task's text result and its card under the task, as one offer", async () => {
    const c = setup({ tasksOf: oneTask });
    c.conversation.arrived(late("system-1", "订好了。", "start-1", "msg-1"));
    // The card quotes nothing: it names its task chat.
    c.conversation.arrived({
      id: "msg-2",
      sessionId: "concierge",
      turnId: "system-1",
      role: "assistant",
      content: JSON.stringify([
        { type: "widget", forwardedFrom: { chatId: "task-1", title: "夏威夷酒店" } },
      ]),
    });
    await settled();
    c.clock.advance(60_000);
    expect(texts(c)).toEqual(["「夏威夷酒店」有结果了，要听吗？"]);
    answer(c, "念吧");
    // In the order they came, whichever task was found first.
    expect(c.notes[0]).toContain("message msg-1, msg-2");
  });

  it("names a task as the Concierge said it aloud, from its start message or its card, asking each a new way", async () => {
    const c = setup({
      tasksOf: async (messageId) =>
        messageId === "start-1"
          ? [{ chatId: "task-1", name: "Voice bug", spokenName: "查语音第二句不念的事" }]
          : [],
      taskOf: async (taskChatId) =>
        taskChatId === "task-2"
          ? { chatId: "task-2", name: "Hotels", spokenName: "订夏威夷的酒店" }
          : null,
    });
    c.conversation.arrived(late("system-1", "找到原因了。", "start-1", "msg-1"));
    c.conversation.arrived({
      id: "msg-2",
      sessionId: "concierge",
      turnId: "system-2",
      role: "assistant",
      // A forwarded result card names its task chat.
      content: JSON.stringify([
        { type: "widget", text: "订好了。", forwardedFrom: { chatId: "task-2", title: "Hotels" } },
      ]),
    });
    await settled();
    c.clock.advance(OFFER_AFTER_QUIET_MS);
    expect(texts(c)).toEqual(["你让我查语音第二句不念的事，有结果了，要听吗？"]);
    answer(c, "先不听");
    expect(c.notes[0]).toContain('"你让我查语音第二句不念的事，有结果了，要听吗？"');
    c.turns[0]?.end();
    await settled();
    c.clock.advance(OFFER_AFTER_QUIET_MS);
    expect(texts(c)[1]).toBe("你交代的订夏威夷的酒店，有消息了，要听听吗？");
  });

  it("asks once a tone the reply ended during has played and both were quiet", async () => {
    const c = setup();
    c.conversation.heard("帮我查一下", "");
    c.conversation.endpoint();
    await settled();
    // The agent works with nothing said: the tone plays.
    c.clock.advance(THINKING_TONE_AFTER_MS);
    c.conversation.arrived(late("system-1", "PR 合并了。"));
    await settled();
    // The reply ends with nothing said while the tone still plays.
    c.turns[0]?.end();
    await settled();
    c.clock.advance(THINKING_TONE_MS + OFFER_AFTER_QUIET_MS - 1);
    expect(c.said).toEqual([]);
    c.clock.advance(1);
    expect(texts(c)).toEqual(["有新消息了，要听吗？"]);
  });

  it("asks about a task's question card as waiting, in the language of its name before anyone spoke", async () => {
    const c = setup();
    c.conversation.arrived({
      id: "msg-1",
      sessionId: "concierge",
      turnId: "system-1",
      role: "assistant",
      content: JSON.stringify([
        { type: "task_chat", chatId: "task-1", title: "夏威夷酒店", show: "ask" },
      ]),
    });
    await settled();
    c.clock.advance(OFFER_AFTER_QUIET_MS);
    expect(texts(c)).toEqual(["「夏威夷酒店」在等你回复，要听吗？"]);
    answer(c, "念吧");
    expect(c.notes[0]).toContain("not a result");
  });

  it("asks once about a turn's plain messages, which name no task", async () => {
    const c = setup({ tasksOf: oneTask });
    c.conversation.arrived(late("system-1", "PR 合并了。", undefined, "msg-1"));
    c.conversation.arrived(late("system-1", "检查全过了。", undefined, "msg-2"));
    // A reply to a message that started no task is a plain message too.
    c.conversation.arrived(late("system-1", "顺便说一句。", "typed-1", "msg-3"));
    await settled();
    c.clock.advance(OFFER_AFTER_QUIET_MS);
    expect(texts(c)).toEqual(["有新消息了，要听吗？"]);
    answer(c, "念吧");
    expect(c.notes[0]).toContain("PR 合并了。\n检查全过了。\n顺便说一句。");
    c.turns[0]?.end();
    await settled();
    c.clock.advance(60_000);
    expect(c.said).toHaveLength(1);
  });

  it("asks about each report apart when several tasks share the start message", async () => {
    const c = setup({
      tasksOf: async () => [
        { chatId: "task-1", name: "A" },
        { chatId: "task-2", name: "B" },
      ],
    });
    c.conversation.arrived(late("system-1", "第一个好了。", "start-1", "msg-1"));
    c.conversation.arrived(late("system-1", "第二个好了。", "start-1", "msg-2"));
    await settled();
    c.clock.advance(OFFER_AFTER_QUIET_MS);
    answer(c, "要");
    expect(c.notes[0]).toContain("第一个好了。");
    expect(c.notes[0]).not.toContain("第二个好了。");
    c.turns[0]?.end();
    await settled();
    c.clock.advance(OFFER_AFTER_QUIET_MS);
    answer(c, "要");
    expect(c.notes[1]).toContain("第二个好了。");
  });

  it("offers nothing before the client can play, and waits 3 s of quiet from then", async () => {
    const c = setup({ notReady: true });
    c.conversation.arrived(late("system-1", "PR 合并了。"));
    await settled();
    c.clock.advance(60_000);
    expect(c.said).toEqual([]);
    c.conversation.ready();
    c.clock.advance(OFFER_AFTER_QUIET_MS - 1);
    expect(c.said).toEqual([]);
    c.clock.advance(1);
    expect(texts(c)).toEqual(["有新消息了，要听吗？"]);
  });

  it("waits while the chat still runs a turn, such as one still saying the report", async () => {
    let busy = true;
    const c = setup({ chatBusy: () => busy });
    c.conversation.arrived(late("system-1", "PR 合并了。"));
    await settled();
    c.clock.advance(30_000);
    expect(c.said).toEqual([]);
    busy = false;
    c.clock.advance(1_000);
    expect(texts(c)).toEqual(["有新消息了，要听吗？"]);
  });

  it("offers nothing once the conversation has ended", async () => {
    const c = setup();
    c.conversation.arrived(late("system-1", "PR 合并了。"));
    await settled();
    c.conversation.close();
    c.clock.advance(60_000);
    c.conversation.arrived(late("system-2", "另一个结果。"));
    c.clock.advance(60_000);
    expect(c.said).toEqual([]);
  });
});

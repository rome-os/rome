import { describe, expect, it } from "@rstest/core";
import type { VoiceConversationServerMessage } from "@rome/api-types/voice-conversation";
import type { StreamAgentEvent } from "@rome-os/app-runtime";
import { SpeakerError, type SpeakerSession } from "../voice-output/speaker.js";
import {
  createConversation,
  FAREWELL,
  FAREWELL_LIMIT_MS,
  FAREWELL_TAIL_MS,
  OVER_SPEECH_WAIT_MS,
  SPOKEN_TURN_NOTE,
  THINKING_TONE_AFTER_MS,
  THINKING_TONE_EVERY_MS,
  THINKING_TONE_ON_WORK_MS,
  type ReplyEvent,
  type ReplyTurn,
} from "./conversation.js";
import type { OverSpeech } from "./over-speech.js";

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

function setup(
  options: {
    judge?: (heard: string, saying: readonly string[], finished: boolean) => Promise<OverSpeech>;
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
  const signals: AbortSignal[] = [];
  const turns: ReturnType<typeof scriptedTurn>[] = [];
  const said: { id: string; text: string }[] = [];
  let stops = 0;
  let ends = 0;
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
    send: async (text, inputId, signal) => {
      sent.push(text);
      inputIds.push(inputId);
      signals.push(signal);
      const turn = scriptedTurn();
      turns.push(turn);
      return turn.turn;
    },
    message: (m) => messages.push(m),
    audio: (pcm) => played.push(pcm.byteLength),
    fail: (reason) => {
      failed = reason;
    },
    end: () => {
      ends++;
    },
    schedule: clock.schedule,
    now: clock.now,
    ...(options.judge ? { judge: options.judge } : {}),
  });
  conversation.attach(speaker);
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
    signals,
    turns,
    said,
    states,
    speak,
    stops: () => stops,
    ends: () => ends,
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

  it("sends an answer said after Rome's audio, while the agent's turn is still ending, without judging it", async () => {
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
    expect(j.asked).toEqual([]);
    expect(t.sent).toEqual(["讲个故事", "好的"]);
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

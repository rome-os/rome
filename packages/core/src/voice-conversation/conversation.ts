// One voice conversation: what Rome does with what it hears, and what it says
// back. Each finished turn of the guardian's goes to the chat. The reply is
// read as it streams, cut into sentences and spoken. Speaking over the reply
// stops it at once. Until anything is said, a soft tone plays once the agent
// starts work such as a data read or a task, or after a long quiet. The socket, listening and the chat are the
// caller's: this file holds no I/O of its own, so tests drive it by hand.

import type {
  VoiceConversationServerMessage,
  VoiceConversationState,
  VoiceConversationStopReason,
} from "@rome/api-types/voice-conversation";
import { randomUUID } from "node:crypto";
import type { StreamAgentEvent } from "@rome-os/app-runtime";
import { isWorkingTool, WORKING_GRACE_MS } from "../concierge/message-status.js";
import { createLogger } from "../logger.js";
import type { SpeakerListener, SpeakerSession } from "../voice-output/speaker.js";
import { enoughWords, isEcho, isLateEcho } from "./barge-in.js";
import { createSentenceSplitter, type SentenceSplitter } from "./sentences.js";
import {
  createSpeakableFilter,
  plainSentence,
  type ReplyLanguage,
  type SpeakableFilter,
} from "./speakable.js";
import { THINKING_TONE_MS, thinkingTone } from "./thinking-tone.js";

const log = createLogger("voice-conversation");

/**
 * Opens the model's prompt for a turn the guardian spoke, for that turn only:
 * the reply is read aloud, as a secretary answers on the phone. It leads with
 * the conclusion in a sentence or two, without echoing the guardian or asking
 * back, names what the guardian must decide, and says what went wrong. Details
 * stay in the chat, and nothing that needs its original text is settled by
 * voice. The conversation does not read code or tables out.
 */
export const SPOKEN_TURN_NOTE = [
  "<voice_context>",
  "This was said aloud on a voice call, and whoever said it hears your reply read aloud. Answer as a secretary on the phone, in the language they spoke:",
  "- Lead with the conclusion, in one or two short spoken sentences.",
  "- Do not repeat back what they said, and do not ask follow-up questions.",
  "- Use no headings, lists or other formatting.",
  "- If they must decide something, name it with at most two options.",
  "- If something went wrong, say so plainly.",
  "- Leave details, code and tables to the chat as usual. They are not read aloud, so say only that the details are in the chat.",
  "- Anything that needs its original text to decide, such as a pull request's text before it opens, a merge, an email, spending or an approval, is only mentioned on the call: say it is waiting in the chat, and do not take a spoken answer as the decision. A decision that needs no original text and sends nothing out may be made by voice.",
  "</voice_context>",
].join("\n");

/**
 * How long a working tool call runs before the thinking tone plays: as long
 * as before the chat shows the message being worked on.
 */
export const THINKING_TONE_ON_WORK_MS = WORKING_GRACE_MS;
/** How long the agent may think, with no working tool call, before the tone plays. */
export const THINKING_TONE_AFTER_MS = 5_000;
/** How often the tone plays again, from its start, while the quiet goes on. */
export const THINKING_TONE_EVERY_MS = 8_000;
const FAILED = {
  zh: "出了点问题，详细内容在聊天里。",
  en: "Something went wrong. The details are in the chat.",
};
// Recognition lags the audio, and the client still plays what it holds, so
// Rome's own last words may be heard this long after they were sent.
const ECHO_TAIL_MS = 2_000;

/**
 * What a reply is made of: the turn's events, or, for an agent whose text is
 * private, the messages it delivers. `said` is a message's text, or the rest
 * of it, and ends its sentence. `writing` is more of a message still being
 * written. `shown` is something in the chat that is not said, such as a card.
 */
export type ReplyEvent =
  | StreamAgentEvent
  | { type: "said"; text: string }
  | { type: "writing"; text: string }
  | { type: "shown" };

/** A turn of the chat's agent, as far as the conversation reads it. */
export interface ReplyTurn {
  /** The turn's id, to tell whether a later send joined this same turn. */
  id?: string;
  events(): AsyncIterable<ReplyEvent>;
  /** Lets go of what the send holds for a turn the conversation does not read. */
  leave?(): void;
}

/**
 * How a turn goes to the chat: `now` ends the turn the chat is running, and
 * `next` joins it, so the agent takes it in without stopping its work.
 */
export type TurnPriority = "now" | "next";

export interface ConversationDeps {
  /**
   * Sends the guardian's turn to the chat as the message `inputId`, and
   * resolves with the turn that answers it. Rejects when the chat refuses it.
   * `signal` aborts once the conversation no longer waits for that turn, so
   * the send lets go of what it holds.
   */
  send(
    text: string,
    inputId: string,
    signal: AbortSignal,
    priority: TurnPriority,
  ): Promise<ReplyTurn>;
  /** A text frame to the client. */
  message(message: VoiceConversationServerMessage): void;
  /** Reply audio to the client, in the order to play it. */
  audio(pcm: Uint8Array): void;
  /** Ends the conversation. */
  fail(reason: VoiceConversationStopReason): void;
  /** Runs `fn` after `ms`, and returns the cancel. */
  schedule?: (ms: number, fn: () => void) => () => void;
  now?: () => number;
}

export interface Conversation {
  /** The listener to open the speaker with. */
  readonly speakerListener: SpeakerListener;
  /** Starts speaking on the opened session. */
  attach(speaker: SpeakerSession): void;
  /** What the transcriber heard of the guardian's turn: new settled text, and the whole pending tail. */
  heard(settled: string, pending: string): void;
  /** The guardian finished a turn. */
  endpoint(): void;
  /** Stops speaking and reading. Nothing is sent after this. */
  close(): void;
}

interface Reply {
  language: ReplyLanguage;
  filter: SpeakableFilter;
  splitter: SentenceSplitter;
  /** Sentences said, to name the next one. */
  said: number;
  ended: boolean;
  /** The thinking tone played for this reply. */
  toned: boolean;
  /** The agent started a working tool call, such as a data read or a task. */
  working: boolean;
  /** Aborts once the conversation moves on from this reply. */
  left: AbortController;
  /** The id of the turn it reads, once the send resolved. */
  turnId?: string;
}

/** A sentence said, until all its audio has gone to the client. */
interface Queued {
  id: string;
  text: string;
  /** Audio that came before the sentence's turn to play. */
  waiting: Uint8Array[];
  started: boolean;
  /** Some of its audio has gone to the client, so its words may come back. */
  sounded: boolean;
  done: boolean;
}

const realSchedule = (ms: number, fn: () => void) => {
  const timer = setTimeout(fn, ms);
  return () => clearTimeout(timer);
};

const languageOf = (text: string): ReplyLanguage => (/\p{Script=Han}/u.test(text) ? "zh" : "en");

export function createConversation(deps: ConversationDeps): Conversation {
  const schedule = deps.schedule ?? realSchedule;
  const now = deps.now ?? Date.now;
  let speaker: SpeakerSession | null = null;
  let closed = false;
  let state: VoiceConversationState = "listening";

  // The guardian's turn so far.
  let settled = "";
  let pending = "";
  // The turn began while Rome's words could still come back, and did not
  // count as speaking over them. A turn begun after that is the guardian's.
  let maybeEcho = false;
  let begun = false;
  let begunAt = 0;
  // For a turn begun once Rome's audio had played, the sentences that could
  // come back then: only a whole run of the last ones is an echo.
  let lateEcho: string[] | null = null;
  // The sentences Rome played again during such a turn: any of their words may come back.
  let lateAfter: Queued[] = [];

  let reply: Reply | null = null;
  // Turns the guardian's words started while the agent worked, after the
  // running one: read in turn as each reply ends.
  const waiting: { turn: ReplyTurn; language: ReplyLanguage }[] = [];
  // The turns read so far, so a later send that joined one is not read again.
  const readTurns = new Set<string>();
  // Aborts the joined sends still out once the conversation moves on from them.
  let joining = new AbortController();
  let replies = 0;
  const queue: Queued[] = [];
  // When the audio sent so far ends, as the client plays it.
  let playsUntil = 0;
  // Until when what is heard may be Rome's own voice.
  let echoUntil = 0;
  // Rome's sentences whose audio may still come back. Those of the reply now
  // playing last as long as `echoUntil`. Those of a reply stopped keep their
  // own end, however soon the next reply plays.
  let spoken: { text: string; until: number | null }[] = [];
  const echoAt = (at: number) =>
    spoken.filter((s) => at < (s.until ?? echoUntil)).map((s) => s.text);
  let stopPlayed = () => {};
  let stopTone: (() => void) | null = null;
  // When the last tone ends, as the client plays it. A tone is not speaking.
  let toneUntil = 0;

  const setState = (next: VoiceConversationState) => {
    if (next === state || closed) return;
    state = next;
    deps.message({ type: "state", state });
  };

  // The state follows from what plays and what the agent still does.
  const update = () => {
    if (closed) return;
    const playing = now() < playsUntil;
    const working = reply !== null && (!reply.ended || queue.length > 0);
    setState(playing ? "speaking" : working ? "thinking" : "listening");
    // The tone tells that the agent works until it first says something. Once
    // it has, the reply may be all there is, so a tone would promise more.
    const waitingFor = reply;
    const quiet =
      waitingFor !== null &&
      !waitingFor.ended &&
      waitingFor.said === 0 &&
      !playing &&
      queue.length === 0;
    if (waitingFor && quiet && !stopTone) {
      const after = waitingFor.toned
        ? THINKING_TONE_EVERY_MS
        : waitingFor.working
          ? THINKING_TONE_ON_WORK_MS
          : THINKING_TONE_AFTER_MS;
      stopTone = schedule(after, () => {
        stopTone = null;
        if (reply !== waitingFor || closed || !speaker) return;
        waitingFor.toned = true;
        deps.audio(thinkingTone(speaker.format.sampleRate));
        toneUntil = Math.max(toneUntil, now()) + THINKING_TONE_MS;
        update();
      });
    } else if (!quiet && stopTone) {
      stopTone();
      stopTone = null;
    }
  };

  const play = (pcm: Uint8Array) => {
    if (!speaker || pcm.byteLength === 0) return;
    deps.audio(pcm);
    // PCM s16le mono: two bytes a sample.
    const ms = (pcm.byteLength / 2 / speaker.format.sampleRate) * 1000;
    // The client plays the reply after any tone it still holds.
    playsUntil = Math.max(playsUntil, toneUntil, now()) + ms;
    echoUntil = playsUntil + ECHO_TAIL_MS;
    stopPlayed();
    stopPlayed = schedule(Math.ceil(playsUntil - now()), update);
    update();
  };

  // Sends audio of the head sentence. Only words with audio can come back, so
  // a sentence counts as said from its first audio, not from its turn to play.
  const playOf = (head: Queued, pcm: Uint8Array) => {
    if (pcm.byteLength === 0) return;
    if (!head.sounded) {
      head.sounded = true;
      // Rome's words are kept while any of its audio may still be heard, however far
      // the speech runs ahead of playback, and forgotten after: for a turn under
      // way, after the time it began, as it still matches them.
      const from = begun ? begunAt : now();
      spoken = spoken.filter((s) => from < (s.until ?? echoUntil));
      spoken.push({ text: head.text, until: null });
    }
    if (begun && lateEcho && lateAfter.at(-1) !== head) lateAfter.push(head);
    play(pcm);
  };

  // Sends the head sentence's audio, and moves on past each finished one.
  const pump = () => {
    while (queue.length > 0) {
      const head = queue[0] as Queued;
      if (!head.started) {
        head.started = true;
        deps.message({ type: "caption", text: head.text });
      }
      for (const pcm of head.waiting.splice(0)) playOf(head, pcm);
      if (!head.done) break;
      queue.shift();
    }
    update();
  };

  const say = (to: Reply, text: string) => {
    if (!speaker || reply !== to) return;
    const id = `${replies}-${to.said++}`;
    queue.push({ id, text, waiting: [], started: false, sounded: false, done: false });
    speaker.say(id, text);
    pump();
  };

  const speakAll = (to: Reply, sentences: string[]) => {
    for (const sentence of sentences) {
      const plain = plainSentence(sentence);
      if (plain) say(to, plain);
    }
  };

  const feed = (to: Reply, markdown: string) =>
    speakAll(to, to.splitter.push(to.filter.push(markdown)));

  const finish = (to: Reply) => {
    if (to.ended) return;
    speakAll(to, [...to.splitter.push(to.filter.end()), ...to.splitter.end()]);
    to.ended = true;
    update();
    readWaiting();
  };

  // Stops the reply: what is said and queued, and what the client still plays.
  const drop = () => {
    leaveWaiting();
    if (reply || queue.length > 0) speaker?.stop();
    reply?.left.abort();
    reply = null;
    const unplayed = now() < Math.max(playsUntil, toneUntil) || queue.some((q) => q.started);
    queue.length = 0;
    playsUntil = 0;
    toneUntil = 0;
    // The client drops the audio not played, so only the recognition tail can come back.
    echoUntil = Math.min(echoUntil, now() + ECHO_TAIL_MS);
    for (const s of spoken) s.until ??= echoUntil;
    stopPlayed();
    if (unplayed) deps.message({ type: "clear" });
    update();
  };

  const read = async (to: Reply, turn: ReplyTurn) => {
    // Text from another agent, such as a subagent the turn called, is not the reply.
    let agent: string | undefined;
    // Blocks whose text came in deltas: their whole block repeats it.
    const streamed = new Set<string>();
    let streamedLoose = false;
    let saidAny = false;
    for await (const event of turn.events()) {
      if (reply !== to) return;
      if (event.type === "said" || event.type === "writing") {
        saidAny ||= event.text.trim() !== "";
        // A message ends its sentence.
        feed(to, event.type === "said" ? `${event.text}\n` : event.text);
        continue;
      }
      if (event.type === "shown") {
        speakAll(to, to.splitter.push(to.filter.point()));
        continue;
      }
      if (event.type === "turn_start") agent ??= event.agent;
      const own = !event.agent || !agent || event.agent === agent;
      if (event.type === "text_delta" && own) {
        if (event.blockId) streamed.add(event.blockId);
        else streamedLoose = true;
        saidAny ||= event.content.trim() !== "";
        feed(to, event.content);
      } else if (event.type === "text" && own) {
        const repeated = event.blockId ? streamed.has(event.blockId) : streamedLoose;
        streamedLoose = false;
        if (!repeated) {
          saidAny ||= event.content.trim() !== "";
          feed(to, event.content);
        }
        // A block ends its sentence.
        feed(to, "\n");
      } else if (event.type === "tool_use" && own) {
        // What came before a tool call is said before the call, not after it.
        feed(to, "\n");
        // Work starts: the tone comes sooner than for a quiet with no work.
        if (!to.working && isWorkingTool(event.tool)) {
          to.working = true;
          stopTone?.();
          stopTone = null;
          update();
        }
      } else if (event.type === "error" && own && !saidAny) {
        say(to, FAILED[to.language]);
        saidAny = true;
      }
    }
    if (reply === to) finish(to);
  };

  // A new reply, in the language of the words it answers.
  const open = (language: ReplyLanguage): Reply => {
    replies++;
    const to: Reply = {
      language,
      filter: createSpeakableFilter(language),
      splitter: createSentenceSplitter(),
      said: 0,
      ended: false,
      toned: false,
      working: false,
      left: new AbortController(),
    };
    reply = to;
    return to;
  };

  // Reads `turn` as reply `to`.
  const listen = (to: Reply, turn: ReplyTurn) => {
    to.turnId = turn.id;
    if (turn.id !== undefined) readTurns.add(turn.id);
    read(to, turn).catch((err: unknown) => {
      // The reply still shows in the chat. Rome says what it has.
      log.warn("voice reply not read", {
        error: err instanceof Error ? err.message : String(err),
      });
      if (reply === to) finish(to);
    });
  };

  const refused = (to: Reply, err: unknown) => {
    if (reply !== to || closed) return;
    log.warn("voice turn not sent", {
      error: err instanceof Error ? err.message : String(err),
    });
    deps.fail("chat-refused");
  };

  // Sends the guardian's words into the turn reply `into` reads.
  const steer = (into: Reply, text: string, inputId: string) => {
    const { signal } = joining;
    deps.send(text, inputId, signal, "next").then(
      (turn) => {
        // Joined a turn read already, or one waiting, or the conversation let it go.
        const known =
          (turn.id !== undefined && readTurns.has(turn.id)) ||
          waiting.some((w) => w.turn.id === turn.id);
        if (known || signal.aborted || closed) {
          turn.leave?.();
          return;
        }
        // It starts a turn of its own after the running one: read it once that ends.
        waiting.push({ turn, language: languageOf(text) });
        readWaiting();
      },
      (err: unknown) => {
        if (signal.aborted || closed) return;
        refused(into, err);
      },
    );
  };

  // Once the reply ends, reads the next turn the guardian's later words started.
  const readWaiting = () => {
    if (!reply || !reply.ended || closed) return;
    const next = waiting.shift();
    if (!next) return;
    const to = open(next.language);
    update();
    listen(to, next.turn);
  };

  // Lets go of the turns waiting to be read and of the joined sends still out.
  const leaveWaiting = () => {
    for (const w of waiting.splice(0)) w.turn.leave?.();
    joining.abort();
    joining = new AbortController();
  };

  const conversation: Conversation = {
    speakerListener: {
      onAudio(frame) {
        const queued = queue.find((q) => q.id === frame.sentenceId);
        if (!queued) return;
        if (queued === queue[0]) playOf(queued, frame.pcm);
        else queued.waiting.push(frame.pcm);
      },
      onSentenceEnd(sentenceId) {
        const queued = queue.find((q) => q.id === sentenceId);
        if (!queued) return;
        queued.done = true;
        pump();
      },
      onSentenceError(sentenceId, error) {
        log.warn("sentence not spoken", { kind: error.kind });
        conversation.speakerListener.onSentenceEnd(sentenceId);
      },
      onClosed(error) {
        if (closed) return;
        log.warn("speaking stopped", { kind: error.kind });
        deps.fail("speaking-failed");
      },
    },

    attach(session) {
      speaker = session;
    },

    heard(newSettled, newPending) {
      if (closed) return;
      settled += newSettled;
      pending = newPending;
      deps.message({ type: "heard", settled, pending });
      const words = `${settled}${pending}`;
      if (!begun && words.trim()) {
        begun = true;
        begunAt = now();
        // Recognition runs behind the audio, so Rome's words may come back after it played.
        const playing = begunAt < playsUntil;
        const back = echoAt(begunAt);
        maybeEcho = playing || back.length > 0;
        lateEcho = playing ? null : back;
        lateAfter = [];
      }
      // A turn begun after the audio keeps the sentences that could come back
      // then, even once their time has passed, and adds what Rome played since.
      const back = lateEcho ? [...lateEcho, ...lateAfter.map((q) => q.text)] : echoAt(begunAt);
      if (state === "speaking" && enoughWords(words) && !isEcho(words, back.join(" "))) {
        log.info("guardian spoke over the reply");
        maybeEcho = false;
        drop();
      }
    },

    endpoint() {
      if (closed) return;
      const text = `${settled}${pending}`.trim();
      const suspect = maybeEcho;
      const late = lateEcho;
      const after = lateAfter.map((q) => q.text);
      settled = "";
      pending = "";
      maybeEcho = false;
      lateEcho = null;
      lateAfter = [];
      begun = false;
      // Rome's own words coming back are not a turn. A short answer is always
      // the guardian's: "No" or "香蕉" is likely to be part of what Rome just said.
      // Heard after the audio played, only Rome's whole last sentences are its
      // own: "下午的航班" picks from them.
      const romes =
        suspect &&
        enoughWords(text) &&
        (late ? isLateEcho(text, late, after) : isEcho(text, echoAt(begunAt).join(" ")));
      if (!text || romes) {
        if (text) deps.message({ type: "heard", settled: "", pending: "" });
        return;
      }
      // The client shows the turn as this message until the chat has it.
      const inputId = randomUUID();
      deps.message({ type: "turn", text, inputId });
      // While the agent works and has said nothing, the turn joins its work:
      // the agent takes it in, as a reply to a line or a word more, and does
      // not lose what it was doing.
      if (reply && !reply.ended && reply.said === 0 && reply.turnId !== undefined) {
        steer(reply, text, inputId);
        return;
      }
      drop();
      const to = open(languageOf(text));
      update();
      deps.send(text, inputId, to.left.signal, "now").then(
        (turn) => listen(to, turn),
        (err: unknown) => refused(to, err),
      );
    },

    close() {
      if (closed) return;
      closed = true;
      leaveWaiting();
      reply?.left.abort();
      reply = null;
      queue.length = 0;
      stopPlayed();
      stopTone?.();
      speaker?.close();
    },
  };
  return conversation;
}

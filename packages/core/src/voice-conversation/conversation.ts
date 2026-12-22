// One voice conversation: what Rome does with what it hears, and what it says
// back. Each finished turn of the guardian's goes to the chat. The reply is
// read as it streams, cut into sentences and spoken. Speaking while Rome
// answers, over its reply or while the agent still works, stops the answer,
// unless the model tells it is only listening along, such as an "嗯" or an
// "OK". Until anything is said, a soft tone plays once the agent
// starts work such as a data read or a task, or after a long quiet, and slow
// work, such as handing off a task, gets one short line that names it. A turn
// that only says goodbye goes to no one: Rome says a short farewell, and the
// conversation ends once it has played. A message the chat gets outside the
// guardian's spoken turns, such as a task's result, is offered once both are
// quiet for 3 s. The answer goes to the chat as a turn, with a note on what
// was asked, so the agent reads it (`late-results.ts`). A call no one speaks
// on ends by itself, after Rome asks whether the guardian is still there, and
// Rome says when a minute is left (`idle.ts`). The socket, listening
// and the chat are the caller's: this file holds no I/O of its own, so tests
// drive it by hand.

import type {
  VoiceConversationEndReason,
  VoiceConversationServerMessage,
  VoiceConversationState,
  VoiceConversationStopReason,
} from "@rome/api-types/voice-conversation";
import { randomUUID } from "node:crypto";
import type { StreamAgentEvent } from "@rome-os/app-runtime";
import { isWorkingTool, WORKING_GRACE_MS } from "../concierge/message-status.js";
import { createLogger } from "../logger.js";
import type { SpeakerListener, SpeakerSession } from "../voice-output/speaker.js";
import { enoughWords, isEcho, isLateEcho, sameWords } from "./barge-in.js";
import type { AddedMessage } from "./delivered-reply.js";
import { isGoodbye } from "./goodbye.js";
import {
  ANSWER_WITHIN_MS,
  ASK_AFTER_MS,
  IDLE_FAREWELL,
  isStillHere,
  MUTED_AFTER_MS,
  MUTED_HANG_UP_MS,
  STALLED_AFTER_MS,
  STILL_THERE,
  TIME_LEFT,
} from "./idle.js";
import {
  type LateMessage,
  type LateTask,
  lateMessage,
  offerLine,
  offerNote,
  wordsOf,
} from "./late-results.js";
import type { OverSpeech } from "./over-speech.js";
import { createSentenceSplitter, type SentenceSplitter } from "./sentences.js";
import {
  createSpeakableFilter,
  plainSentence,
  type ReplyLanguage,
  type SpeakableFilter,
} from "./speakable.js";
import { THINKING_TONE_MS, thinkingTone } from "./thinking-tone.js";
import { createWorkingLines, workOf } from "./working-lines.js";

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
  "- If they ask you to speak slower or faster, or in another voice, call `core:set_call_voice`: the call speaks so from your next sentence.",
  "- Leave details, code and tables to the chat as usual. They are not read aloud, so say only that the details are in the chat.",
  "- Anything that needs its original text to decide, such as a pull request's text before it opens, a merge, an email, spending or an approval, is only mentioned on the call: say it is waiting in the chat, and do not take a spoken answer as the decision. A decision that needs no original text and sends nothing out may be made by voice.",
  "</voice_context>",
].join("\n");

/** How long the guardian and Rome are both quiet before Rome offers a late message. */
export const OFFER_AFTER_QUIET_MS = 3_000;
// While the chat's own turn still runs, such as a report still being said, how
// often Rome looks again.
const CHAT_BUSY_RECHECK_MS = 1_000;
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
/**
 * How long Rome goes on answering while the judge of the guardian's words has
 * no verdict, or waits for the verdict on a turn they ended. Past it, the word
 * count decides, as without a judge, so speaking over Rome still stops it.
 */
export const OVER_SPEECH_WAIT_MS = 1_500;
// Recognition lags the audio, and the client still plays what it holds, so
// Rome's own last words may be heard this long after they were sent.
const ECHO_TAIL_MS = 2_000;
/** What Rome says when the guardian says goodbye, before the conversation ends. */
export const FAREWELL = {
  zh: "好，再见。",
  en: "Okay, bye.",
};
/** How long after its farewell has played the conversation ends: the client's playback runs a little behind. */
export const FAREWELL_TAIL_MS = 300;
/** The longest a farewell may take before the conversation ends anyway, as when it cannot be spoken. */
export const FAREWELL_LIMIT_MS = 5_000;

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
  /** The turn's id, so its own messages are not taken for late ones. */
  id?: string;
  events(): AsyncIterable<ReplyEvent>;
}

export interface ConversationDeps {
  /**
   * Sends the guardian's turn to the chat as the message `inputId`, and
   * resolves with the turn that answers it. Rejects when the chat refuses it.
   * `signal` aborts once the conversation no longer waits for that turn, so
   * the send lets go of what it holds. `note`, when given, follows the spoken
   * note in the turn's prompt, for that turn only.
   */
  send(text: string, inputId: string, signal: AbortSignal, note?: string): Promise<ReplyTurn>;
  /** A text frame to the client. */
  message(message: VoiceConversationServerMessage): void;
  /** Reply audio to the client, in the order to play it. */
  audio(pcm: Uint8Array): void;
  /** Ends the conversation. */
  fail(reason: VoiceConversationStopReason): void;
  /**
   * Ends the conversation as the guardian asked, by saying goodbye, or, with
   * `reason` "idle", as no one spoke on it.
   */
  end(reason?: VoiceConversationEndReason): void;
  /**
   * What words said while Rome answers mean: listening along, or taking the
   * turn. `saying` is what Rome has said, its latest sentences last. `finished`:
   * the guardian ended the turn, so the verdict is never `unsure`. Without
   * one, three Chinese characters or two English words stop Rome.
   */
  judge?: (heard: string, saying: readonly string[], finished: boolean) => Promise<OverSpeech>;
  /** The tasks started at message `messageId`: each one's chat, name and spoken name. */
  tasksOf?: (messageId: string) => Promise<LateTask[]>;
  /** The task whose chat is `taskChatId`, or null when there is none. */
  taskOf?: (taskChatId: string) => Promise<LateTask | null>;
  /** Whether the chat runs a turn now, such as one still saying a report. */
  chatBusy?: () => boolean;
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
  /** The client can play Rome's audio now. Nothing is offered before. */
  ready(): void;
  /** A message the chat got, from any turn. One outside the guardian's spoken turns is offered. */
  arrived(message: AddedMessage): void;
  /** Microphone audio came from the client. None comes while it is muted. */
  listened(): void;
  /** A minute is left before the call's time limit: Rome says so once it can. */
  timeNearlyUp(): void;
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
  /** Rome said a line that names the agent's slow work. */
  lined: boolean;
  /** Aborts once the conversation moves on from this reply. */
  left: AbortController;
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
  // Words said while Rome answers, with a judge: the model tells whether the
  // guardian listens along, so Rome goes on, or takes the turn.
  // The guardian's turn was heard while Rome answered.
  let over = false;
  // The latest verdict on the turn's words, and the words it was asked on.
  let verdict: { words: string; is: OverSpeech } | null = null;
  // The question out on the turn's words: one at a time, the latest words next.
  let asking: { words: string; answer: Promise<OverSpeech> } | null = null;
  // The judge failed or was slow on this turn: the word count decides.
  let unjudged = false;
  // Counts the guardian's turns, so a verdict on an earlier one is let go.
  let turnNo = 0;
  // Ends Rome's wait for a verdict on the words said while it answers: once
  // it runs out, the word count decides. Only listening along ends it, so the
  // wait is bounded however many questions the words take.
  let stopTurnWait: (() => void) | null = null;
  // What the guardian said listening along, sent with their next turn.
  const held: string[] = [];
  // Rome's sentences sent to play, with when each starts to play, for the judge.
  let lastSaid: { text: string; startsAt: number }[] = [];
  // A turn ended while Rome answers, awaiting its verdict.
  let deciding: { text: string; cancel: () => void } | null = null;

  let reply: Reply | null = null;
  let replies = 0;
  // The guardian said goodbye: Rome says its farewell, then the conversation ends.
  let leaving = false;
  let stopLeave: (() => void) | null = null;
  let stopLeaveLimit: (() => void) | null = null;
  let left = false;
  // Why the conversation ends as Rome leaves, when no one asked it to.
  let leftFor: VoiceConversationEndReason | undefined;
  const end = () => {
    if (closed || left) return;
    left = true;
    stopLeave?.();
    stopLeaveLimit?.();
    deps.end(leftFor);
  };
  const leave = (ms: number) => {
    stopLeave?.();
    stopLeave = schedule(ms, end);
  };
  // Once all Rome says has gone to the client, the conversation ends as it finishes playing.
  const maybeLeave = () => {
    if (leaving && queue.length === 0 && (!reply || reply.ended)) {
      leave(Math.max(0, playsUntil - now()) + FAREWELL_TAIL_MS);
    }
  };
  // Lines for slow work, each kind's taken in turn.
  const workingLines = createWorkingLines();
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

  // Late messages. Those that come while a spoken turn is sent wait until its
  // id is known, so its own messages are not offered.
  const ownTurns = new Set<string>();
  let sending = 0;
  const unsorted: AddedMessage[] = [];
  const offers: LateMessage[] = [];
  let clientReady = false;
  // The reports asked about in this conversation: each is asked about once,
  // and a task's newer report is asked about again.
  const offered = new Set<string>();
  // The message Rome asked about and how, until the guardian's next turn.
  let asked: { message: LateMessage; question: string } | null = null;
  let lastHeardAt = 0;
  let lastLanguage: ReplyLanguage | null = null;
  let stopOffering: (() => void) | null = null;

  // A call no one speaks on. When the quiet began: Rome last had something to
  // do, or someone last spoke.
  let quietFrom = now();
  // Rome had something to do when last looked at, so the quiet starts anew once it has not.
  let busy = true;
  // Rome asked whether the guardian is still there, its question has played,
  // and they have not spoken since.
  let stillThere = false;
  // The sentence of Rome's question, until its audio plays or the guardian
  // speaks. Only a question heard waits for an answer. One never played is
  // asked once more; never played again, Rome hangs up.
  let question: string | null = null;
  // Rome asked again after a question never played.
  let askedAgain = false;
  // When the words of the turn under way last changed.
  let heardAt = now();
  // When microphone audio last came. None for a while means the guardian is muted.
  let audioAt = now();
  let stopIdle: (() => void) | null = null;
  // A minute is left before the time limit, and Rome has not said so yet.
  let timeLeft = false;
  // Rome's own lines speak the guardian's last language, else that of Rome's last reply.
  const callLanguage = (): ReplyLanguage => lastLanguage ?? reply?.language ?? "en";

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
    considerOffer();
    sayTimeLeft();
    watchIdle();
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
      // Speech runs ahead of playback: the judge hears of a sentence once it plays.
      const startsAt = Math.max(playsUntil, toneUntil, now());
      lastSaid = [...lastSaid, { text: head.text, startsAt }].slice(-50);
      if (head.id === question) {
        question = null;
        askedAgain = false;
        // A turn begun before the question could be heard is not its answer.
        if (!begun) {
          stillThere = true;
          // A late result asked about before goes unanswered: it stays in the chat.
          asked = null;
        }
      }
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
    maybeLeave();
  };

  // A `line`, named by its kind, is not part of the reply, such as one that
  // names the agent's work, so the tone still plays in the quiet after it.
  const say = (to: Reply, text: string, line?: string) => {
    if (!speaker || reply !== to) return;
    const id = line ? `${replies}-${line}` : `${replies}-${to.said++}`;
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
    // A goodbye said while the reply was still coming waits for its end.
    maybeLeave();
  };

  const replyIn = (language: ReplyLanguage): Reply => ({
    language,
    filter: createSpeakableFilter(language),
    splitter: createSentenceSplitter(),
    said: 0,
    ended: false,
    toned: false,
    working: false,
    lined: false,
    left: new AbortController(),
  });

  // Offers the next late message once the guardian and Rome have both been quiet long enough.
  function considerOffer() {
    stopOffering?.();
    stopOffering = null;
    // One question at a time: the next waits for the answer to the last.
    if (closed || leaving || !speaker || !clientReady || asked) return;
    const next = offers[0];
    if (!next) return;
    const working = reply !== null && (!reply.ended || queue.length > 0);
    if (begun || deciding || working) return;
    // Rome's audio and any tone count as Rome speaking: the quiet starts once they have played.
    const playing = Math.max(playsUntil, toneUntil);
    if (deps.chatBusy?.()) {
      stopOffering = schedule(CHAT_BUSY_RECHECK_MS, considerOffer);
      return;
    }
    const wait = Math.max(lastHeardAt, playing) + OFFER_AFTER_QUIET_MS - now();
    if (wait > 0) {
      stopOffering = schedule(wait, considerOffer);
      return;
    }
    offers.shift();
    offered.add(reportOf(next));
    replies++;
    const to = replyIn(lastLanguage ?? languageOf(wordsOf(next)));
    reply = to;
    const question = offerLine(next, to.language, offered.size - 1);
    asked = { message: next, question };
    say(to, question);
    to.ended = true;
    update();
  }

  // One report: what it reports on, from one turn.
  const reportOf = (message: LateMessage) =>
    `${message.key}|${message.turnId ?? message.ids[0] ?? ""}`;

  // Files a late message under its task, with the reports waiting before it.
  const place = (message: LateMessage) => {
    // More of a report already asked about, such as its card stored late, is not asked about again.
    if (closed || offered.has(reportOf(message))) return;
    const queued = offers.find((o) => o.key === message.key);
    if (queued && queued.turnId === message.turnId) {
      // More of the same turn's report, such as its card.
      queued.events.push(...message.events);
      queued.ids.push(...message.ids);
      queued.text = `${queued.text}\n${message.text}`;
      queued.name ??= message.name;
      queued.spokenName ??= message.spokenName;
      queued.waiting ||= message.waiting;
      queued.waitingOn ??= message.waitingOn;
    } else if (queued) {
      // A newer report on the same task: the one before it is out of date.
      offers[offers.indexOf(queued)] = {
        ...message,
        name: message.name ?? queued.name,
        spokenName: message.spokenName ?? queued.spokenName,
      };
    } else {
      offers.push(message);
    }
    considerOffer();
  };

  // Files a message the chat got, once its task is known. Messages are filed
  // in the order they came, however long each one's task takes to find.
  let filing = Promise.resolve();
  const file = (added: AddedMessage) => {
    if (added.turnId && ownTurns.has(added.turnId)) return;
    const message = lateMessage(added.content, added.turnId, added.id);
    if (!message) return;
    const lookup = found(message).catch((err: unknown) => {
      log.warn("late message's task not found", {
        error: err instanceof Error ? err.message : String(err),
      });
    });
    filing = filing.then(() => lookup).then(() => place(message));
  };

  // Finds the task a late message reports on, and how to say it. A card names
  // its task chat. A text result replies to its task's start message, where
  // the task is looked up: both are filed under the task chat, so one task is
  // one offer.
  const found = async (message: LateMessage) => {
    if (message.taskChat) {
      const task = await deps.taskOf?.(message.taskChat);
      message.spokenName ??= task?.spokenName ?? null;
      return;
    }
    if (!message.start || !deps.tasksOf) return;
    const tasks = await deps.tasksOf(message.start);
    const [task] = tasks;
    if (tasks.length === 1 && task) {
      message.key = `task:${task.chatId}`;
      message.name ??= task.name;
      message.spokenName ??= task.spokenName ?? null;
      message.task = true;
    } else if (tasks.length > 1) {
      // Several tasks started there: which one reports is not known, so the
      // report is asked about on its own.
      message.key = `msg:${message.ids[0] ?? message.key}`;
      message.task = true;
    }
  };

  // A spoken turn was sent, or failed to be: what waited on it is sorted.
  const sent = (turnId: string | undefined) => {
    if (turnId) ownTurns.add(turnId);
    sending--;
    if (sending > 0 || closed) return;
    for (const added of unsorted.splice(0)) file(added);
  };

  // Stops the reply: what is said and queued, and what the client still plays.
  const drop = () => {
    if (reply || queue.length > 0) speaker?.stop();
    reply?.left.abort();
    reply = null;
    const unplayed = now() < Math.max(playsUntil, toneUntil) || queue.some((q) => q.started);
    queue.length = 0;
    // Sentences that had not begun to play never will: the guardian never hears them.
    lastSaid = lastSaid.filter((s) => s.startsAt <= now());
    playsUntil = 0;
    toneUntil = 0;
    // The client drops the audio not played, so only the recognition tail can come back.
    echoUntil = Math.min(echoUntil, now() + ECHO_TAIL_MS);
    for (const s of spoken) s.until ??= echoUntil;
    stopPlayed();
    if (unplayed) deps.message({ type: "clear" });
    update();
  };

  // Slow work starts while nothing is said: one line names it.
  const startWork = (to: Reply, work: string | null) => {
    if (!work || to.lined || to.said > 0 || queue.length > 0) return;
    const line = workingLines.next(work, to.language);
    if (!line) return;
    to.lined = true;
    // The tone plays only after a full quiet, as after an earlier tone.
    to.toned = true;
    say(to, line, "line");
  };

  const read = async (to: Reply, turn: ReplyTurn) => {
    // Text from another agent, such as a subagent the turn called, is not the reply.
    let agent: string | undefined;
    // Blocks whose text came in deltas: their whole block repeats it.
    const streamed = new Set<string>();
    let streamedLoose = false;
    let saidAny = false;
    // The input written so far of each tool call whose work is not yet known.
    const inputs = new Map<string, string>();
    const known = new Set<string>();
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
      } else if (event.type === "tool_input_delta" && own) {
        // A call's work is known from its first input, long before the call is whole.
        if (known.has(event.toolUseId)) continue;
        const input = (inputs.get(event.toolUseId) ?? "") + event.content;
        const work = workOf(event.tool, input);
        if (!work) {
          inputs.set(event.toolUseId, input);
          continue;
        }
        known.add(event.toolUseId);
        inputs.delete(event.toolUseId);
        startWork(to, work);
      } else if (event.type === "tool_use" && own) {
        // What came before a tool call is said before the call, not after it.
        feed(to, "\n");
        startWork(to, workOf(event.tool, JSON.stringify(event.input ?? {})));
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

  // Stops what Rome says, says `line`, and ends the conversation once that has
  // played, or at the latest after `FAREWELL_LIMIT_MS`.
  const leaveSaying = (line: string, language: ReplyLanguage) => {
    // Words held for the next turn, or awaiting a verdict, go to no one.
    held.length = 0;
    deciding?.cancel();
    deciding = null;
    // Set first, so nothing else is offered or asked as the reply stops.
    leaving = true;
    drop();
    stopLeaveLimit = schedule(FAREWELL_LIMIT_MS, end);
    replies++;
    const to = replyIn(language);
    reply = to;
    say(to, line);
    to.ended = true;
    update();
    maybeLeave();
  };

  const sayGoodbye = (text: string) => {
    log.info("guardian said goodbye");
    const language = languageOf(text);
    // The words heard are not left to send.
    deps.message({ type: "heard", settled: "", pending: "" });
    leaveSaying(FAREWELL[language], language);
  };

  // The guardian is muted: no microphone audio has come for a while.
  const muted = () => now() - audioAt >= MUTED_AFTER_MS;

  // The guardian is in the middle of a turn. A turn left unfinished as they
  // muted, or whose words stopped changing long ago, may never end, so it does
  // not count: its words wait unsent.
  const speakingNow = () => begun && !muted() && now() - heardAt < STALLED_AFTER_MS;

  // Rome has nothing to do: no reply is worked on or plays, no tone plays, and
  // no turn of the guardian's is under way or awaits its verdict.
  const romeQuiet = () =>
    !speakingNow() &&
    deciding === null &&
    queue.length === 0 &&
    (reply === null || reply.ended) &&
    now() >= Math.max(playsUntil, toneUntil);

  // Watches the quiet: Rome asks whether the guardian is still there, or
  // hangs up, once it has lasted long enough. Work still running elsewhere,
  // such as a task, does not count: only what Rome does on the call.
  function watchIdle() {
    stopIdle?.();
    stopIdle = null;
    if (closed || leaving || !speaker || !clientReady) return;
    if (!romeQuiet()) {
      busy = true;
      // Rome's last audio or tone still plays: look again once it has, as
      // nothing else may, such as after a reply that said nothing.
      const playing = Math.max(playsUntil, toneUntil) - now();
      // A turn under way stops counting once no audio comes, or its words stall.
      const unfinished = speakingNow()
        ? Math.min(audioAt + MUTED_AFTER_MS, heardAt + STALLED_AFTER_MS) - now()
        : 0;
      const next = Math.max(playing, unfinished);
      if (next > 0) stopIdle = schedule(next, update);
      return;
    }
    const at = now();
    if (busy) {
      busy = false;
      quietFrom = at;
    }
    // Muted, the guardian cannot answer: Rome does not ask, and hangs up later.
    const silent = muted();
    const due = silent
      ? Math.max(quietFrom, audioAt) + MUTED_HANG_UP_MS
      : quietFrom + (stillThere ? ANSWER_WITHIN_MS : ASK_AFTER_MS);
    if (at < due) {
      stopIdle = schedule(due - at, watchIdle);
      return;
    }
    // A question asked again and still unheard was never played, as when speech fails.
    if (silent || stillThere || (question !== null && askedAgain)) {
      log.info("no one spoke on the call: hanging up", { muted: silent });
      leftFor = "idle";
      const language = callLanguage();
      leaveSaying(IDLE_FAREWELL[language], language);
      return;
    }
    log.info("no one spoke on the call: asking whether the guardian is still there");
    // Stalled words are left unsent in the message field: what is heard next,
    // such as the answer or the question coming back, is a turn of its own.
    if (begun) forgetTurn();
    replies++;
    const to = replyIn(callLanguage());
    reply = to;
    askedAgain = question !== null;
    question = `${replies}-${to.said}`;
    say(to, STILL_THERE[to.language]);
    to.ended = true;
    update();
  }

  // Says that a minute is left, once Rome says nothing and the guardian does
  // not speak.
  function sayTimeLeft() {
    if (!timeLeft || closed || leaving || !speaker || !clientReady) return;
    if (speakingNow() || deciding || queue.length > 0 || now() < Math.max(playsUntil, toneUntil)) {
      return;
    }
    // Stalled words are left unsent, as before the question: what is heard
    // next, such as the line coming back, is a turn of its own. Muted, nothing
    // comes back, and the turn may go on once the microphone is back.
    if (begun && !muted()) forgetTurn();
    // While the agent works on a turn, it is a line of that turn's, said in
    // the quiet, before anything else is said or after what was has played.
    if (reply && !reply.ended) {
      timeLeft = false;
      say(reply, TIME_LEFT[reply.language], "time-left");
      return;
    }
    timeLeft = false;
    replies++;
    const to = replyIn(callLanguage());
    reply = to;
    say(to, TIME_LEFT[to.language]);
    to.ended = true;
    update();
  }

  // Ends the conversation once the reply playing has been said, with nothing more.
  const leaveAfterReply = () => {
    log.info("guardian said goodbye with Rome");
    deps.message({ type: "heard", settled: "", pending: "" });
    leaving = true;
    stopLeaveLimit = schedule(FAREWELL_LIMIT_MS, end);
    maybeLeave();
  };

  // Rome can be heard speaking: its audio plays, or a sentence waits to.
  const audible = () => now() < playsUntil || queue.length > 0;

  // Rome's words that may come back in the turn under way. A turn begun after
  // the audio keeps the sentences that could come back then, even once their
  // time has passed, and adds what Rome played since.
  const backOf = () =>
    lateEcho ? [...lateEcho, ...lateAfter.map((q) => q.text)] : echoAt(begunAt);

  // Rome's last sentences the guardian has heard begin, however long ago, for the judge.
  const saying = () =>
    lastSaid
      .filter((s) => s.startsAt <= now())
      .slice(-3)
      .map((s) => s.text);

  // Rome answers the guardian's turn: it can be heard, or it has begun to say
  // something and the agent's turn has not ended, as in the quiet while it
  // looks something up after its first sentence. An "嗯" then, or Rome's own
  // word coming back, is not a new turn. Before Rome says anything, words are
  // often the rest of the guardian's own turn, cut off by recognition.
  const answering = () => audible() || (reply !== null && !reply.ended && saying().length > 0);

  // The guardian speaks over the reply: Rome stops it.
  const interrupt = () => {
    log.info("guardian spoke over the reply");
    maybeEcho = false;
    drop();
  };

  const endTurnWait = () => {
    stopTurnWait?.();
    stopTurnWait = null;
  };

  // The turn under way is over: what follows is a turn of its own.
  function forgetTurn() {
    settled = "";
    pending = "";
    maybeEcho = false;
    lateEcho = null;
    lateAfter = [];
    begun = false;
    over = false;
    verdict = null;
    asking = null;
    unjudged = false;
    endTurnWait();
    turnNo++;
  }

  // The judge failed or was slow on this turn: the word count decides, as without a judge.
  // Words too few for the word count to stop Rome are left to the verdict
  // asked when the turn ends, so a late end does not cut a lone "嗯".
  const unjudge = () => {
    endTurnWait();
    const words = `${settled}${pending}`;
    if (!enoughWords(words)) return;
    unjudged = true;
    if (state === "speaking" && !isEcho(words, backOf())) interrupt();
  };

  // Asks the judge about the turn's words so far. With a question already out,
  // the latest words are asked once its verdict comes.
  const ask = (words: string) => {
    const judge = deps.judge;
    if (!judge || asking || (verdict && sameWords(verdict.words, words))) return;
    const no = turnNo;
    const startedAt = now();
    const answer = judge(words, saying(), false);
    asking = { words, answer };
    stopTurnWait ??= schedule(OVER_SPEECH_WAIT_MS, () => {
      stopTurnWait = null;
      if (no !== turnNo || closed || leaving) return;
      log.warn("over-speech judge slow");
      unjudge();
    });
    answer.then(
      (is) => {
        if (no !== turnNo || closed || leaving) return;
        asking = null;
        verdict = { words, is };
        log.info("over-speech judged", { verdict: is, ms: now() - startedAt });
        if (unjudged) return;
        if (is === "interrupt") {
          endTurnWait();
          // The words may have become Rome's own since they were asked about.
          if (isEcho(`${settled}${pending}`, backOf())) return;
          if (answering()) interrupt();
          return;
        }
        if (is === "backchannel") endTurnWait();
        const latest = `${settled}${pending}`;
        if (!sameWords(latest, words) && answering() && !isEcho(latest, backOf())) ask(latest);
      },
      (err: unknown) => {
        if (no !== turnNo || closed) return;
        asking = null;
        log.warn("over-speech judge failed", {
          error: err instanceof Error ? err.message : String(err),
        });
        unjudge();
      },
    );
  };

  // A turn ended while Rome answers: Rome goes on while the verdict comes, and
  // holds the words for the guardian's next turn when they only listen along.
  // With no verdict in time, the turn stops the reply, as without a judge.
  const decide = (text: string, answer: Promise<OverSpeech>) => {
    const startedAt = now();
    let done = false;
    const settle = (is: OverSpeech | null) => {
      if (done) return;
      done = true;
      stopWait();
      deciding = null;
      if (closed || leaving) return;
      // With the reply already stopped, nothing goes on: the words go now.
      if (is !== "backchannel" || reply === null) {
        take(text);
        return;
      }
      log.info("guardian listened along", { ms: now() - startedAt });
      held.push(text);
      if (!begun) deps.message({ type: "heard", settled: "", pending: "" });
      update();
    };
    const stopWait = schedule(OVER_SPEECH_WAIT_MS, () => {
      if (done) return;
      log.warn("over-speech judge slow");
      settle(null);
    });
    deciding = {
      text,
      cancel: () => {
        done = true;
        stopWait();
      },
    };
    answer.then(settle, (err: unknown) => {
      log.warn("over-speech judge failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      settle(null);
    });
  };

  // Sends the guardian's words as a turn, after any held while a reply went
  // on or awaiting a verdict, and stops what Rome still says.
  function take(said?: string) {
    const earlier = deciding;
    deciding = null;
    earlier?.cancel();
    const text = [...held.splice(0), ...(earlier ? [earlier.text] : []), ...(said ? [said] : [])]
      .join(" ")
      .trim();
    if (!text) return;
    lastHeardAt = now();
    lastLanguage = languageOf(text);
    // The guardian spoke: whether they are still there is answered.
    stillThere = false;
    question = null;
    askedAgain = false;
    // An answer to "want to hear it?" goes to the chat as any turn does. The
    // agent reads it, told what was asked and what the result says.
    const note = asked ? offerNote(asked.message, asked.question) : undefined;
    asked = null;
    drop();
    // The guardian has had their say: what Rome said before, such as a
    // question they answered, is not what their next words react to.
    lastSaid = [];
    replies++;
    const to = replyIn(languageOf(text));
    reply = to;
    // The client shows the turn as this message until the chat has it.
    const inputId = randomUUID();
    deps.message({ type: "turn", text, inputId });
    update();
    sending++;
    deps.send(text, inputId, to.left.signal, note).then(
      (turn) => {
        sent(turn.id);
        return read(to, turn).catch((err: unknown) => {
          // The reply still shows in the chat. Rome says what it has.
          log.warn("voice reply not read", {
            error: err instanceof Error ? err.message : String(err),
          });
          if (reply === to) finish(to);
        });
      },
      (err: unknown) => {
        sent(undefined);
        if (reply !== to || closed) return;
        log.warn("voice turn not sent", {
          error: err instanceof Error ? err.message : String(err),
        });
        deps.fail("chat-refused");
      },
    );
  }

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

    ready() {
      if (closed) return;
      clientReady = true;
      // The quiet before a first offer counts from here, as does the call's.
      lastHeardAt = Math.max(lastHeardAt, now());
      audioAt = Math.max(audioAt, now());
      update();
    },

    heard(newSettled, newPending) {
      if (closed || leaving) return;
      const before = `${settled}${pending}`;
      settled += newSettled;
      pending = newPending;
      deps.message({ type: "heard", settled, pending });
      const words = `${settled}${pending}`;
      if (words !== before) heardAt = now();
      // Recognition took back all it had heard: the turn ends with nothing said.
      if (begun && !words.trim()) {
        conversation.endpoint();
        return;
      }
      if (words.trim()) lastHeardAt = now();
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
      // The guardian speaks: the quiet starts anew once their words stop.
      if (words !== before) watchIdle();
      const back = backOf();
      if (deps.judge && !unjudged) {
        if (!words.trim() || !answering()) return;
        over = true;
        if (!isEcho(words, back)) ask(words);
      } else if (state === "speaking" && enoughWords(words) && !isEcho(words, back)) {
        interrupt();
      }
    },

    endpoint() {
      if (closed || leaving) return;
      const text = `${settled}${pending}`.trim();
      const suspect = maybeEcho;
      const late = lateEcho;
      const after = lateAfter.map((q) => q.text);
      const overReply = over && !unjudged;
      const known = verdict;
      const out = asking;
      forgetTurn();
      // A goodbye ends the conversation, and goes to no one. Said back to
      // Rome's own farewell, or that farewell heard coming back, however long,
      // it means both have said goodbye: Rome finishes, and says nothing more.
      if (isGoodbye(text)) {
        if (suspect && isEcho(text, late ? [...late, ...after] : echoAt(begunAt))) {
          leaveAfterReply();
        } else {
          sayGoodbye(text);
        }
        return;
      }
      // Rome's own words coming back are not a turn. A short answer is always
      // the guardian's: "No" or "香蕉" is likely to be part of what Rome just said.
      // Heard after the audio played, only Rome's whole last sentences are its
      // own: "下午的航班" picks from them.
      const romes =
        suspect &&
        enoughWords(text) &&
        (late ? isLateEcho(text, late, after) : isEcho(text, echoAt(begunAt)));
      if (!text || romes) {
        if (text) deps.message({ type: "heard", settled: "", pending: "" });
        update();
        return;
      }
      // Asked whether they are still there, an answer that only says so, such
      // as "在" or "嗯", goes to no one. The quiet starts anew. Once Rome has
      // offered a late result since, a "好的" answers that offer.
      if (stillThere && !asked && isStillHere(text)) {
        log.info("guardian is still there");
        stillThere = false;
        lastLanguage = languageOf(text);
        busy = true;
        deps.message({ type: "heard", settled: "", pending: "" });
        update();
        return;
      }
      // Said while Rome answers: Rome goes on if the guardian only listens
      // along. Once the answer is over, only words already judged are held back.
      const judge = deps.judge;
      const judged = (known && sameWords(known.words, text)) || (out && sameWords(out.words, text));
      if (!judge || !overReply || !(answering() || judged || deciding)) {
        take(text);
        return;
      }
      // A turn still awaiting its verdict goes with this one, judged as one.
      const earlier = deciding;
      if (earlier) {
        deciding = null;
        earlier.cancel();
        const joined = `${earlier.text} ${text}`;
        decide(joined, judge(joined, saying(), true));
        return;
      }
      // A verdict on the same words is kept, but not an `unsure` one: the
      // turn has ended, so the judge is asked again, told so.
      const finished = (is: OverSpeech) =>
        is === "unsure" ? judge(text, saying(), true) : Promise.resolve(is);
      const answer =
        known && sameWords(known.words, text)
          ? finished(known.is)
          : out && sameWords(out.words, text)
            ? out.answer.then(finished)
            : judge(text, saying(), true);
      decide(text, answer);
    },

    arrived(added) {
      if (closed || added.role !== "assistant") return;
      if (added.turnId && ownTurns.has(added.turnId)) return;
      if (sending > 0) unsorted.push(added);
      else file(added);
    },

    listened() {
      if (closed) return;
      const at = now();
      const unmuted = at - audioAt >= MUTED_AFTER_MS;
      audioAt = at;
      // The microphone is back: the guardian is there, and the quiet starts anew.
      if (unmuted && !leaving) {
        stillThere = false;
        question = null;
        askedAgain = false;
        busy = true;
        watchIdle();
      }
    },

    timeNearlyUp() {
      if (closed || leaving) return;
      timeLeft = true;
      update();
    },

    close() {
      if (closed) return;
      closed = true;
      deciding?.cancel();
      deciding = null;
      held.length = 0;
      // Late messages stay in the chat. Nothing more is offered.
      offers.length = 0;
      unsorted.length = 0;
      stopOffering?.();
      stopIdle?.();
      reply?.left.abort();
      reply = null;
      queue.length = 0;
      stopPlayed();
      stopTone?.();
      stopLeave?.();
      stopLeaveLimit?.();
      speaker?.close();
    },
  };
  return conversation;
}

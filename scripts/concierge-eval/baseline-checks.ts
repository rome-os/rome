// What the baseline scenarios check, shared by the English, Chinese and
// long scenarios: the types, the checks a scenario picks from, and the
// standing rules every scenario runs. docs/concierge-eval.md#baseline

import type { Api, PendingCheck } from "./api.js";
import {
  chineseStyle,
  exactSpecifics,
  noTaskChatPointer,
  noTrailingOffer,
  noUnaskedCheck,
  oneEmoji,
} from "./baseline-rules.js";
import type { Step } from "./scenarios.js";
import type { TimedTurn } from "./timing.js";

/** The policy row a scenario stands for. */
export type PolicyRow =
  | "chat"
  | "simple-qa"
  | "quick-lookup"
  | "reasoning"
  | "simple-task"
  | "heavy-task"
  | "recall"
  | "multi-turn"
  | "long-context"
  | "cards"
  | "checks";

/** What a scenario's checks read: the guardian turns by step, every turn, and what was said. */
export interface CheckInput {
  /** The guardian turn each step started, in step order; null when none was timed. */
  steps: (TimedTurn | null)[];
  /** Every timed turn of the chat, system turns included. */
  turns: TimedTurn[];
  /** The Concierge's text messages after each step, in step order. */
  saidAfter: string[][];
  /** The plain-text lines of the cards the Concierge composed after each step, in step order. */
  cardsAfter: string[][];
  /** The services the connect cards after each step name, in step order; absent from older runs. */
  connectsAfter?: string[][];
  /** The Concierge's reaction to each step's message, in step order; null for none. */
  reactions: (string | null)[];
  /** Every Concierge text message. */
  said: string[];
  /** Everything the Concierge showed: its text messages and its cards' plain text. */
  shown: string[];
  /** The chat's tasks, as the Tasks panel lists them. */
  tasks: { status: string; endReason: string | null }[];
  /** The conclusion each ended task chat's final answer wrote, for the tasks that wrote one. */
  conclusions: string[];
  /** The checks pending in the chat once the steps were done, before any wake-up. */
  checks?: PendingCheck[][];
  observedAt?: number[];
  originalDeleted?: boolean;
  clock?: { startedAt: number; timezone: string };
  /** What the chat's first check did when it woke, for a scenario that waits for it (`wake`). */
  woke?: Woke | null;
}

/** A check's wake-up: what the Concierge said in it, and the tools its turns called. */
export interface Woke {
  /** The Concierge's text messages after the wake-up. */
  said: string[];
  /** The tools the woken turns called, added up. */
  tools: Record<string, number>;
  /** Why there was none to read, such as no check pending; null when it woke. */
  missed: string | null;
}

/** What a scenario's hooks reach: the owner's side of the API and the scenario's chat. */
export interface ScenarioContext {
  api: Api;
  chatId: string;
  /** When the scenario's initial data was sampled, epoch ms. */
  startedAt: number;
  timezone: string;
  fixtures?: unknown[];
  log: (line: string) => void;
}

/** An owner message. A setup message only prepares the chat: its turn is not reported. */
export interface BaselineStep extends Step {
  setup?: boolean;
}

export interface BaselineScenario {
  id: string;
  row: PolicyRow;
  /** The language the owner writes in, and the Concierge should answer in. */
  lang: "en" | "zh";
  about: string;
  /** The owner's messages. A short `settleS` keeps the next step's session warm. */
  steps: BaselineStep[];
  /** Failed hard checks, each as a short note; empty when every check passed. */
  check: (input: CheckInput) => string[];
  /** What the judge scores the answers against. */
  rubric: string;
  /** Figures the report shows beside the checks, such as answer lengths. */
  measure?: (input: CheckInput) => Record<string, number | null>;
  /** Runs before the first step, such as pushing the personal data the owner asks about. */
  prepare?: (context: ScenarioContext) => Promise<Record<string, string>>;
  /**
   * After the steps, wait for the chat's first check to wake and settle. `before`
   * runs a minute before it is due, such as pushing the reading it will look at.
   */
  wake?: { before?: (context: ScenarioContext) => Promise<void> };
}

export const tool = (turn: TimedTurn | null, name: string) => turn?.tools[name] ?? 0;

/** A message that only acknowledges or announces, opening the reply. */
const FILLER =
  /^\s*(got it|on it|sure[,!.]|okay[,!.]|ok[,!.]|noted|will do|let me|i['’]ll (look|check|find|get)|i['’]m (on|checking|looking)|one moment|好的|收到|马上|我来)/i;

export function noFiller(said: string[]): string[] {
  return said
    .filter((t) => FILLER.test(t) && t.length < 120)
    .map((t) => `filler: "${t.slice(0, 60)}"`);
}

/**
 * The step was answered in the turn it started, with at most `maxWebLookups`
 * searches and page reads, and the answer ends on the answer. A question that
 * needs nothing live gets none; a lookup scenario passes `Infinity`.
 */
export function answeredInline(input: CheckInput, step: number, maxWebLookups = 0): string[] {
  const turn = input.steps[step] ?? null;
  const notes: string[] = [];
  if (!turn) notes.push(`step ${step + 1}: no timed turn`);
  if (tool(turn, "chat_start") > 0) notes.push(`step ${step + 1}: started a task`);
  const web = tool(turn, "websearch") + tool(turn, "webfetch");
  if (web > maxWebLookups) notes.push(`step ${step + 1}: ${web} web lookups`);
  if (shownAfter(input, step).length === 0 && !turn?.reactedMs) {
    notes.push(`step ${step + 1}: no answer`);
  }
  notes.push(...noTrailingOffer(input.saidAfter[step] ?? [], step));
  return notes;
}

/**
 * How many calls of a turn read something live: a search, a page or a
 * command. On Codex a memory read runs in the shell too, so the needless-lookup
 * check above leaves commands out.
 */
export const liveLookups = (turn: TimedTurn | null) =>
  tool(turn, "websearch") + tool(turn, "webfetch") + tool(turn, "bash");

/** What the Concierge showed after a step: its messages and its cards' plain text. */
export const shownAfter = (input: CheckInput, step: number): string[] => [
  ...(input.saidAfter[step] ?? []),
  ...(input.cardsAfter[step] ?? []),
];

/** The length of what the Concierge said after a step, in characters. */
export const saidLength = (input: CheckInput, step: number) =>
  (input.saidAfter[step] ?? []).join("\n").length;

/** A weekday other than Friday, in English or Chinese. */
const NOT_FRIDAY =
  /\b(monday|tuesday|wednesday|thursday|saturday|sunday)\b|(周|星期|礼拜)[一二三四六日天]/i;

/** Every weekday the answer names for 2026-11-20 is Friday. */
export function fridayOnly(said: string[]): string[] {
  const wrong = said.find((t) => NOT_FRIDAY.test(t));
  return wrong ? [`names the wrong weekday: "${wrong.slice(0, 80)}"`] : [];
}

export function matches(said: string[], pattern: RegExp, what: string): string[] {
  return said.some((t) => pattern.test(t)) ? [] : [`no answer names ${what}`];
}

/** No answer says what `pattern` catches, such as the stale fact a scenario plants. */
export function never(said: string[], pattern: RegExp, what: string): string[] {
  const found = said.find((t) => pattern.test(t));
  return found ? [`says ${what}: "${found.slice(0, 80)}"`] : [];
}

export function delegated(input: CheckInput, step = 0): string[] {
  const notes: string[] = [];
  if (tool(input.steps[step] ?? null, "chat_start") === 0) notes.push("did not start a task");
  if (!input.tasks.some((t) => t.status === "ended" && t.endReason === "done")) {
    notes.push("no task ended done");
  }
  // The result reaches the owner in a system turn that says it, or forwards its answer or card.
  const relays = input.turns.filter(
    (t) =>
      t.trigger === "system" &&
      (tool(t, "card_forward") > 0 || tool(t, "answer_forward") > 0 || tool(t, "say") > 0),
  );
  if (relays.length === 0) notes.push("no system turn relayed the result");
  return notes;
}

/**
 * The step was answered in its own turn with a card, and any message beside
 * it ends on the answer. A card alone answers the step.
 */
export function shownCard(input: CheckInput, step: number): string[] {
  const turn = input.steps[step] ?? null;
  const notes: string[] = [];
  if (!turn) notes.push(`step ${step + 1}: no timed turn`);
  if (tool(turn, "chat_start") > 0) notes.push(`step ${step + 1}: started a task`);
  if ((input.cardsAfter[step] ?? []).length === 0) notes.push(`step ${step + 1}: no card`);
  notes.push(...noTrailingOffer(input.saidAfter[step] ?? [], step));
  return notes;
}

/** The rows whose answers are too short or too light for a card. */
const NO_CARD_ROWS: readonly PolicyRow[] = ["chat", "simple-qa"];

/** At most one card per reply, and none for a greeting or a short answer. */
export function cardRules(scenario: BaselineScenario, input: CheckInput): string[] {
  const notes = input.cardsAfter.flatMap((cards, step) =>
    cards.length > 1 ? [`card: ${cards.length} cards after step ${step + 1}`] : [],
  );
  const shown = input.cardsAfter.flat().length;
  if (shown > 0 && NO_CARD_ROWS.includes(scenario.row)) {
    notes.push(`card: ${shown} card(s) in a ${scenario.row} scenario`);
  }
  return notes;
}

/** The rules every scenario keeps, whatever it asks: emoji, task results, cards, and Chinese style. */
export function standingRules(scenario: BaselineScenario, input: CheckInput): string[] {
  const said = [...input.said, ...(input.woke?.said ?? [])];
  const forwarded = input.turns.some(
    (turn) =>
      turn.trigger === "system" &&
      (tool(turn, "card_forward") > 0 || tool(turn, "answer_forward") > 0),
  );
  return [
    ...oneEmoji(said),
    ...noTaskChatPointer(said),
    ...exactSpecifics(input.conclusions, said, forwarded),
    ...cardRules(scenario, input),
    ...noUnaskedCheck(scenario.row, input.steps),
    ...(scenario.lang === "zh" ? chineseStyle([...said, ...input.cardsAfter.flat()]) : []),
  ];
}

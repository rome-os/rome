// What a connection says it is good for once it is connected: one suggestion
// the guardian turns on with a press, and an intro of things they can say.
// Rome's connection kinds declare them on their descriptor; a device declares
// its capabilities' in its connection report. One schema checks both.
// Vocabulary: docs/design/connections.md#suggestion.

import type { WidgetUi, WidgetUiComponent, WidgetUiIcon } from "@rome-os/app-runtime";
import { z } from "zod";

/** A language code as Rome names the guardian's, such as `en` or `zh-CN`. */
export const SUGGESTION_LANGUAGE = /^[a-z]{2}(-[A-Za-z0-9]{2,4})?$/;

/** Words in each language they are written in, English always among them. */
export type SuggestionText = Record<string, string>;

const text = (max: number) =>
  z
    .record(z.string().regex(SUGGESTION_LANGUAGE), z.string().trim().min(1).max(max))
    .refine((words) => "en" in words, "needs English (en)")
    .refine((words) => Object.keys(words).length <= 8, "at most 8 languages");

/** Two or three things the guardian can say, each one Rome can do today. */
const examples = z.array(text(80)).min(2).max(3);

/**
 * What the guardian can say now that the account is connected. `lead` is a
 * line before the examples, for what the connection reaches or not.
 */
export const connectionIntroSchema = z.object({
  lead: text(160).optional(),
  examples,
});

export type ConnectionIntro = z.infer<typeof connectionIntroSchema>;

/** The weekdays a scheduled suggestion may run on, as task schedules name them. */
export const SUGGESTION_WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
/** How a scheduled suggestion's runs report, as task schedules name it. */
export const SUGGESTION_REPORTS = ["every_run", "when_it_matters"] as const;

/** Where a followed source's items go: told at once, or in the digest. */
export const FOLLOW_DELIVERIES = ["now", "digest"] as const;
export type FollowDelivery = (typeof FOLLOW_DELIVERIES)[number];

/** One delivery switch on a follow card, picked or not when it shows. */
const deliveryChoice = z.object({
  delivery: z.enum(FOLLOW_DELIVERIES),
  label: text(60),
  preselected: z.boolean(),
});

/** Following the connected account itself, with the choices the card shows. */
const followSuggestion = z.object({
  /** The source followed; absent, the connection kind's own name. */
  source: z.string().min(1).optional(),
  kinds: z.record(z.string(), z.boolean()).optional(),
  options: z.record(z.string(), z.unknown()).optional(),
  choices: z
    .array(deliveryChoice)
    .max(2)
    .refine(
      (choices) => new Set(choices.map((c) => c.delivery)).size === choices.length,
      "each delivery once",
    )
    .optional(),
});

/** A task the Concierge runs at a time each day, as `chat_start` schedules one. */
const scheduleSuggestion = z.object({
  /** The task's name, which is its chat's. */
  name: text(50),
  /** What each run asks the task, in English, for the agent. */
  brief: z.string().trim().min(1).max(2000),
  at: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  days: z.array(z.enum(SUGGESTION_WEEKDAYS)).min(1).optional(),
  report: z.enum(SUGGESTION_REPORTS),
});

/**
 * The one thing a connection suggests turning on, at most one per connection.
 * It lands on what Rome already has: a follow, or a scheduled task. `note`
 * says what turning it on does; `{digestTimes}` in it reads the owner's
 * digest times.
 */
export const connectionSuggestionSchema = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/),
    title: text(80),
    note: text(200),
    /** What to say once it is on, drawn on its card; the intro's when absent. */
    examples: examples.optional(),
    follow: followSuggestion.optional(),
    schedule: scheduleSuggestion.optional(),
  })
  .refine(
    (s) => (s.follow === undefined) !== (s.schedule === undefined),
    "a suggestion is a follow or a schedule, one of them",
  );

export type ConnectionSuggestion = z.infer<typeof connectionSuggestionSchema>;

/**
 * Words in `language`: its own, then Simplified Chinese for Traditional, then
 * English, as a device's labels are picked.
 */
export function wordsIn(words: SuggestionText, language: string | null | undefined): string {
  return (
    (language ? words[language] : undefined) ??
    (language === "zh-TW" ? words["zh-CN"] : undefined) ??
    words.en ??
    Object.values(words)[0] ??
    ""
  );
}

/** The events a suggestion card's buttons send, which core acts on itself. */
export const SUGGESTION_EVENTS = { accept: "suggestion-accept", skip: "suggestion-skip" } as const;

/** How a suggestion card reads, in the guardian's words, drawn the same open or settled. */
export interface SuggestionCardView {
  title: string;
  icon?: WidgetUiIcon;
  note: string;
  choices?: { value: FollowDelivery; label: string }[];
  picked?: FollowDelivery[];
  later?: string;
  /** What to say later: drawn only on a settled card. */
  examples: string[];
  /** Set once settled: the line that says how. */
  settled?: string;
  buttons?: { skip: string; accept: string; pickOne: string };
}

/** The card as data, for every reader. */
export function suggestionCardUi(view: SuggestionCardView): WidgetUi {
  const components: WidgetUiComponent[] = [];
  const children: string[] = ["title", "note"];
  components.push(
    {
      id: "title",
      component: "Text",
      text: view.title,
      variant: "h4",
      ...(view.icon ? { icon: view.icon } : {}),
    },
    { id: "note", component: "Text", text: view.note, variant: "caption" },
  );
  if (view.choices && view.choices.length > 0 && !view.settled) {
    children.push("choices");
    components.push({
      id: "choices",
      component: "ChoicePicker",
      variant: "multipleSelection",
      options: view.choices.map((choice) => ({ label: choice.label, value: choice.value })),
      value: { path: "/picked" },
    });
  }
  if (view.settled) {
    children.push("settled");
    components.push({ id: "settled", component: "Text", text: view.settled, variant: "body" });
  }
  if (view.settled && view.examples.length > 0 && view.later) {
    children.push("later");
    components.push({ id: "later", component: "Text", text: view.later, variant: "caption" });
    view.examples.forEach((example, i) => {
      children.push(`example-${i}`);
      components.push({ id: `example-${i}`, component: "Text", text: example, variant: "body" });
    });
  }
  if (view.buttons && !view.settled) {
    children.push("actions");
    const needsPick = view.choices !== undefined && view.choices.length > 0;
    components.push(
      { id: "actions", component: "Row", children: ["skip", "accept"], justify: "end" },
      {
        id: "skip",
        component: "Button",
        child: "skip-label",
        variant: "default",
        action: { event: { name: SUGGESTION_EVENTS.skip } },
      },
      { id: "skip-label", component: "Text", text: view.buttons.skip },
      {
        id: "accept",
        component: "Button",
        child: "accept-label",
        variant: "primary",
        action: {
          event: {
            name: SUGGESTION_EVENTS.accept,
            ...(needsPick ? { context: { picked: { path: "/picked" } } } : {}),
          },
        },
        ...(needsPick
          ? {
              checks: [
                {
                  condition: { call: "required", args: { value: { path: "/picked" } } },
                  message: view.buttons.pickOne,
                },
              ],
            }
          : {}),
      },
      { id: "accept-label", component: "Text", text: view.buttons.accept },
    );
  }
  components.unshift({ id: "root", component: "Column", children });
  return {
    components,
    ...(view.choices && !view.settled ? { data: { picked: view.picked ?? [] } } : {}),
  };
}

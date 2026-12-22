import {
  CLAUDE_OPUS_SELECTION,
  DEFAULT_REASONING_EFFORT,
  MODEL_CATALOG,
  REASONING_EFFORT_VALUES,
} from "@rome/api-types/models";
import type { DefaultModelProvider } from "@rome/api-types/chat";
import type { ReasoningEffort } from "./chat-types";
import { LARGE_MODEL_OPTIONS } from "./model-options";

export { LARGE_MODEL_OPTIONS } from "./model-options";

export const DEFAULT_PROJECT_NAME = "default";

export const DEFAULT_LARGE_MODEL_SELECTION = "auto";

// The curated "commonly used" subset the model menu shows before the guardian
// expands it or types to filter. Nothing in the client records which models a
// guardian actually reaches for, so this list is hand-picked (see #180): the
// automatic choice plus the latest-generation flagship of each provider family
// — Claude Opus and GPT-6.3 Astra (the newest OpenAI generation in the
// shared catalog). Every other model stays one "show all" click (or a few
// keystrokes) away, and a deliberately pinned model is always shown too, so
// nothing is stranded. Revisit this set once real usage data exists.
//
// Typed against the catalog's id union (not `string[]`) so a typo, or retiring
// or renaming a model in LARGE_MODEL_OPTIONS, is a typecheck error rather than a
// silent drop from the curated set — `.includes(option.id)` still narrows fine
// because option.id is a member of the same union.
export const COMMON_LARGE_MODEL_IDS: ReadonlyArray<(typeof LARGE_MODEL_OPTIONS)[number]["id"]> = [
  "auto",
  CLAUDE_OPUS_SELECTION,
  "openai/gpt-6.3-astra",
];

/** Display family only, never an execution identity or an access check. */
export function modelFamily(modelId: string): "anthropic" | "openai" | null {
  const native = MODEL_CATALOG.find((entry) => entry.id === modelId)?.modelId ?? modelId;
  if (native.startsWith("claude-")) return "anthropic";
  if (native.startsWith("gpt-")) return "openai";
  return null;
}

/**
 * Whether a model can run with the providers signed in. Rome credits run
 * ChatGPT models. An unknown sign-in state (null) hides nothing.
 */
export function canRunModel(
  modelId: string,
  signedIn: Record<DefaultModelProvider, boolean> | null | undefined,
): boolean {
  if (!signedIn) return true;
  const family = modelFamily(modelId);
  if (family === "anthropic") return signedIn.anthropic;
  if (family === "openai") return signedIn.openai || signedIn.rome_credits;
  return true;
}

/**
 * The model options to offer: models of signed-in providers, plus `selected`
 * so a chat's own pick stays visible after its provider signs out.
 */
export function runnableLargeModelOptions(
  signedIn: Record<DefaultModelProvider, boolean> | null | undefined,
  selected: string,
): ReadonlyArray<(typeof LARGE_MODEL_OPTIONS)[number]> {
  return LARGE_MODEL_OPTIONS.filter(
    (option) => option.id === selected || canRunModel(option.id, signedIn),
  );
}

export { DEFAULT_REASONING_EFFORT };
// One label per effort, so an effort added to the shared list fails the type
// check here instead of missing from the menu.
export const REASONING_EFFORT_LABEL_KEYS: Record<ReasoningEffort, string> = {
  low: "reasoningEffort.options.fast",
  medium: "reasoningEffort.options.balanced",
  high: "reasoningEffort.options.think",
  xhigh: "reasoningEffort.options.ultrathink",
};
export const REASONING_EFFORT_OPTIONS: ReadonlyArray<{
  id: ReasoningEffort;
  labelKey: string;
}> = REASONING_EFFORT_VALUES.map((id) => ({ id, labelKey: REASONING_EFFORT_LABEL_KEYS[id] }));

/** The longest name a chat takes. Keep in sync with CONVERSATION_TITLE_MAX_LENGTH in core. */
export const SESSION_NAME_MAX_LENGTH = 50;

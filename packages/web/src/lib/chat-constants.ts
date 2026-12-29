import {
  COMMON_MODEL_SELECTIONS,
  DEFAULT_REASONING_EFFORT,
  MODEL_CATALOG,
  REASONING_EFFORT_VALUES,
  canRunProviderModels,
  openCodeCandidate,
} from "@rome/api-types/models";
import type { DefaultModelProvider } from "@rome/api-types/chat";
import type { ReasoningEffort } from "./chat-types";
import { LARGE_MODEL_OPTIONS } from "./model-options";

export { LARGE_MODEL_OPTIONS } from "./model-options";

export const DEFAULT_PROJECT_NAME = "default";

export const DEFAULT_LARGE_MODEL_SELECTION = "auto";

// The rows the model menu shows before "show all". The iOS app reads the same
// shared list from `GET /api/models`.
export const COMMON_LARGE_MODEL_IDS: ReadonlyArray<(typeof LARGE_MODEL_OPTIONS)[number]["id"]> = [
  DEFAULT_LARGE_MODEL_SELECTION,
  ...COMMON_MODEL_SELECTIONS,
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
  // Neither a Claude nor a ChatGPT login makes an OpenCode candidate ready.
  if (openCodeCandidate(modelId)) return false;
  if (!signedIn) return true;
  const family = modelFamily(modelId);
  return family === null || canRunProviderModels(family, signedIn);
}

/**
 * The model options to offer: models of signed-in providers without those in
 * `notInPlan`, plus `selected` so a chat's own pick stays visible after its
 * provider signs out.
 */
export function runnableLargeModelOptions(
  signedIn: Record<DefaultModelProvider, boolean> | null | undefined,
  selected: string,
  newChatModels?: readonly string[],
  notInPlan: readonly string[] = [],
): ReadonlyArray<(typeof LARGE_MODEL_OPTIONS)[number]> {
  return LARGE_MODEL_OPTIONS.filter(
    (option) =>
      option.id === selected ||
      (option.providerId === "opencode"
        ? newChatModels?.includes(option.id)
        : canRunModel(option.id, signedIn) && !notInPlan.includes(option.id)),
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

// Fixed execution identities shared by clients and core. Display names never route requests.

import type { DefaultModelProvider } from "./chat.js";

// The efforts a turn can ask for, as the app SDK defines them, so the dashboard
// offers and accepts the same list core runs.
export {
  DEFAULT_REASONING_EFFORT,
  REASONING_EFFORT_VALUES,
  type ReasoningEffort,
} from "@rome-os/app-runtime";

export const MODEL_CATALOG = [
  {
    id: "anthropic/claude-opus-5-6[1m]",
    providerId: "anthropic",
    modelId: "claude-opus-5-6[1m]",
    name: "Opus 5.6",
  },
  {
    id: "anthropic/claude-opus-5-5[1m]",
    providerId: "anthropic",
    modelId: "claude-opus-5-5[1m]",
    name: "Opus 5.5",
  },
  {
    id: "anthropic/claude-sonnet-5-6",
    providerId: "anthropic",
    modelId: "claude-sonnet-5-6",
    name: "Sonnet 5.6",
  },
  {
    id: "anthropic/claude-sonnet-5-5",
    providerId: "anthropic",
    modelId: "claude-sonnet-5-5",
    name: "Sonnet 5.5",
  },
  {
    id: "anthropic/claude-haiku-5-5",
    providerId: "anthropic",
    modelId: "claude-haiku-5-5",
    name: "Haiku 5.5",
  },
  {
    id: "anthropic/claude-fable-5-2[1m]",
    providerId: "anthropic",
    modelId: "claude-fable-5-2[1m]",
    name: "Fable 5.2",
  },
  {
    id: "anthropic/claude-fable-5-1[1m]",
    providerId: "anthropic",
    modelId: "claude-fable-5-1[1m]",
    name: "Fable 5.1",
  },
  {
    id: "openai/gpt-6.3-astra",
    providerId: "openai",
    modelId: "gpt-6.3-astra",
    name: "GPT-6.3 Astra",
  },
  { id: "openai/gpt-6.2-sol", providerId: "openai", modelId: "gpt-6.2-sol", name: "GPT-6.2 Sol" },
  { id: "openai/gpt-6.1-sol", providerId: "openai", modelId: "gpt-6.1-sol", name: "GPT-6.1 Sol" },
  {
    id: "openai/gpt-6.1-terra",
    providerId: "openai",
    modelId: "gpt-6.1-terra",
    name: "GPT-6.1 Terra",
  },
  { id: "openai/gpt-6-luna", providerId: "openai", modelId: "gpt-6-luna", name: "GPT-6 Luna" },
  {
    id: "openai/gpt-5.6-terra",
    providerId: "openai",
    modelId: "gpt-5.6-terra",
    name: "GPT-5.6 Terra",
  },
] as const;

// A candidate has a fixed identity for validation and recovery. It stays out of
// the default menus and task tool schemas. Only a ready model may be picked.
export const OPEN_CODE_CANDIDATES = [
  {
    id: "opencode/google/gemini-3.8-flash",
    providerId: "opencode",
    modelId: "google/gemini-3.8-flash",
    name: "Gemini 3.8 Flash",
  },
  {
    id: "opencode/qwen/qwen3-32b",
    providerId: "opencode",
    modelId: "qwen/qwen3-32b",
    name: "Qwen3 32B",
  },
] as const;

export const KNOWN_MODELS = [...MODEL_CATALOG, ...OPEN_CODE_CANDIDATES] as const;
export type ModelSelectionId = (typeof KNOWN_MODELS)[number]["id"];

export function openCodeCandidate(id: unknown) {
  return OPEN_CODE_CANDIDATES.find((entry) => entry.id === id);
}

export const LEGACY_MODEL_SELECTIONS = {
  "claude-opus": "anthropic/claude-opus-5-6[1m]",
  "claude-opus-5-5": "anthropic/claude-opus-5-5[1m]",
  "claude-opus-5": "anthropic/claude-opus-5-6[1m]",
  "claude-opus-4-6": "anthropic/claude-opus-5-6[1m]",
  "claude-sonnet": "anthropic/claude-sonnet-5-5",
  "claude-haiku": "anthropic/claude-haiku-5-5",
  "claude-fable": "anthropic/claude-fable-5-1[1m]",
  "gpt-6-astra": "openai/gpt-6.3-astra",
  "gpt-6-1-sol": "openai/gpt-6.1-sol",
  "gpt-6-sol": "openai/gpt-6.2-sol",
  "gpt-6-luna": "openai/gpt-6-luna",
  "gpt-5-6-sol": "openai/gpt-6.2-sol",
  "gpt-5-6-terra": "openai/gpt-5.6-terra",
  "gpt-5-6-luna": "openai/gpt-6-luna",
  // Retired from the directory: each moves to the newest model of its line.
  // docs/adrs/fixed-model-identities.md#retiring-a-model
  "anthropic/claude-opus-5[1m]": "anthropic/claude-opus-5-6[1m]",
  "anthropic/claude-opus-4-8[1m]": "anthropic/claude-opus-5-6[1m]",
  "anthropic/claude-opus-4-6[1m]": "anthropic/claude-opus-5-6[1m]",
  "openai/gpt-6-astra": "openai/gpt-6.3-astra",
  "openai/gpt-6-sol": "openai/gpt-6.2-sol",
  "openai/gpt-5.6-sol": "openai/gpt-6.2-sol",
  "openai/gpt-5.6-luna": "openai/gpt-6-luna",
} as const satisfies Record<string, ModelSelectionId>;

export const CLAUDE_OPUS_SELECTIONS = [
  "anthropic/claude-opus-5-6[1m]",
  "anthropic/claude-opus-5-5[1m]",
] as const satisfies readonly ModelSelectionId[];
export const CLAUDE_OPUS_SELECTION = CLAUDE_OPUS_SELECTIONS[0];

/** Claude's Sonnet models, best first: 5.6, else 5.5 for a login that may not run it. */
export const CLAUDE_SONNET_SELECTIONS = [
  "anthropic/claude-sonnet-5-6",
  "anthropic/claude-sonnet-5-5",
] as const satisfies readonly ModelSelectionId[];
export const CLAUDE_SONNET_SELECTION = CLAUDE_SONNET_SELECTIONS[0];

/**
 * Codex's strong models, best first: GPT-6.3 Astra, else GPT-6.2 Sol, else
 * GPT-6.1 Sol, else GPT-5.6 Terra, which every plan serves. GPT-6.1 Sol stays
 * for a Rome credits gateway that does not serve GPT-6.2 Sol. Rome runs the
 * first one the account may use. docs/domains/agents.md#model-strength
 */
export const CODEX_STRONG_SELECTIONS = [
  "openai/gpt-6.3-astra",
  "openai/gpt-6.2-sol",
  "openai/gpt-6.1-sol",
  "openai/gpt-5.6-terra",
] as const satisfies readonly ModelSelectionId[];

/** Codex's medium tier models, best first: the strong ones after Astra. */
export const CODEX_MEDIUM_SELECTIONS = [
  "openai/gpt-6.2-sol",
  "openai/gpt-6.1-sol",
  "openai/gpt-5.6-terra",
] as const satisfies readonly ModelSelectionId[];

/**
 * The models a model picker shows first, before "show all": the newest flagship
 * of each provider family, hand-picked. Auto comes before them.
 */
export const COMMON_MODEL_SELECTIONS: readonly ModelSelectionId[] = [
  CLAUDE_OPUS_SELECTION,
  CODEX_STRONG_SELECTIONS[0],
];

/** Whether the sign-ins can run a provider's models. Rome credits run ChatGPT models. */
export function canRunProviderModels(
  providerId: "anthropic" | "openai",
  signedIn: Record<DefaultModelProvider, boolean>,
): boolean {
  return providerId === "anthropic" ? signedIn.anthropic : signedIn.openai || signedIn.rome_credits;
}

/** One model a chat can be pinned to. */
export interface ModelOption {
  /** What a chat's `largeModelSelection` is set to. */
  id: string;
  name: string;
  /** `anthropic` or `openai` today. A client keeps an option whose provider it does not know. */
  provider: string;
  /** Shown before "show all". */
  common: boolean;
  /**
   * False when no signed-in provider runs it, or the ChatGPT plan does not serve it. Offer it
   * only where a chat already has it.
   */
  available: boolean;
}

/** `GET /api/models`: what a model picker offers, in the order to show it. */
export interface ModelOptionsResponse {
  /** The choice that follows the default provider, with the model a new chat on it runs, or null when Rome cannot name it. */
  auto: { id: "auto"; model: string | null; modelName: string | null };
  models: ModelOption[];
}

export function isModelSelectionId(value: unknown): value is ModelSelectionId {
  return typeof value === "string" && KNOWN_MODELS.some((entry) => entry.id === value);
}

/** Read-only compatibility for saved choices, never a floating alias resolver. */
export function canonicalModelSelection(value: unknown): ModelSelectionId | null {
  if (isModelSelectionId(value)) return value;
  return typeof value === "string" && Object.hasOwn(LEGACY_MODEL_SELECTIONS, value)
    ? LEGACY_MODEL_SELECTIONS[value as keyof typeof LEGACY_MODEL_SELECTIONS]
    : null;
}

// Extra concrete historical names are display-only, not selectable aliases.
const HISTORICAL_MODEL_NAMES: Record<string, string> = {
  "claude-opus-5-6": "Opus 5.6",
  "claude-opus-5-5": "Opus 5.5",
  "claude-opus-5": "Opus 5",
  "claude-opus-4-8": "Opus 4.8",
  "claude-opus-4-6": "Opus 4.6",
  "claude-sonnet-5": "Sonnet 5",
  "claude-sonnet-4-6": "Sonnet 4.6",
  "claude-sonnet-4-5": "Sonnet 4.5",
  "claude-haiku-4-5": "Haiku 4.5",
  "claude-fable-5-2": "Fable 5.2",
  "claude-fable-5-1": "Fable 5.1",
  "claude-fable-5[1m]": "Fable 5",
  "claude-opus-5[1m]": "Opus 5",
  "claude-opus-4-8[1m]": "Opus 4.8",
  "claude-opus-4-6[1m]": "Opus 4.6",
  "gpt-6-astra": "GPT-6 Astra",
  "gpt-6-sol": "GPT-6 Sol",
  "gpt-5.6-sol": "GPT-5.6 Sol",
  "gpt-5.6-luna": "GPT-5.6 Luna",
  "gpt-5.5": "GPT-5.5",
  "gpt-5.4": "GPT-5.4",
  "gpt-5.4-mini": "GPT-5.4 Mini",
  "gpt-5.3-codex": "GPT-5.3 Codex",
};

/** The name of a model Rome knows, else undefined. */
export function knownModelName(modelId: string): string | undefined {
  return (
    KNOWN_MODELS.find((entry) => entry.modelId === modelId)?.name ?? HISTORICAL_MODEL_NAMES[modelId]
  );
}

export function modelDisplayName(modelId: string): string {
  return knownModelName(modelId) ?? modelId;
}

/** Read legacy choices only at input boundaries. Unknown choices never become Auto. */
export function readModelSelectionInput(value: unknown): ModelSelectionId | "auto" | undefined {
  if (value === undefined) return undefined;
  if (value === "auto") return value;
  const id = canonicalModelSelection(value);
  if (!id) throw new Error("A known fixed model selection is required");
  return id;
}

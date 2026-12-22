// How much a task chat the Concierge starts gets: quick, standard or deep.
// Each depth is a model and a reasoning effort on each provider, aligned
// across providers: quick runs the provider's medium-tier model, standard and
// deep its best, at medium, medium and high effort.
// docs/domains/agents.md#task-depth

import {
  CLAUDE_OPUS_SELECTIONS,
  CLAUDE_SONNET_SELECTIONS,
  CODEX_MEDIUM_SELECTIONS,
  CODEX_STRONG_SELECTIONS,
  MODEL_SELECTIONS,
  canonicalModelSelection,
  type ModelSelectionId,
} from "./model-selection.js";
import { firstAllowedSelection } from "./model-strength.js";
import type { ModelReasoningEffort } from "./model-port.js";

export const TASK_DEPTHS = ["quick", "standard", "deep"] as const;
export type TaskDepth = (typeof TASK_DEPTHS)[number];

/** The depth of a task the Concierge names none for. */
export const DEFAULT_TASK_DEPTH: TaskDepth = "standard";

/** The stored name of the guardian's own model and effort for a depth. */
export const TASK_DEPTH_MAPPINGS_SETTING_KEY = "taskDepthMappings";

export type TaskDepthProvider = "anthropic" | "openai";

/** A depth on one provider: its models, best first, and the effort it runs at. */
export interface TaskDepthRule {
  /** The first one the account may use runs; the last runs when it may use none. */
  models: readonly ModelSelectionId[];
  effort: ModelReasoningEffort;
}

/**
 * Rome's depths. Codex's quick depth runs its medium tier's model (GPT-6.2 Sol),
 * as Claude's runs Sonnet, its medium tier's: Luna is Codex's small model.
 */
export const TASK_DEPTH_RULES: Record<TaskDepthProvider, Record<TaskDepth, TaskDepthRule>> = {
  anthropic: {
    quick: { models: CLAUDE_SONNET_SELECTIONS, effort: "medium" },
    standard: { models: CLAUDE_OPUS_SELECTIONS, effort: "medium" },
    deep: { models: CLAUDE_OPUS_SELECTIONS, effort: "high" },
  },
  openai: {
    quick: { models: CODEX_MEDIUM_SELECTIONS, effort: "medium" },
    standard: { models: CODEX_STRONG_SELECTIONS, effort: "medium" },
    deep: { models: CODEX_STRONG_SELECTIONS, effort: "high" },
  },
};

/** The guardian's own model or effort for a depth on a provider, from settings. */
export type TaskDepthOverrides = Partial<
  Record<
    TaskDepthProvider,
    Partial<Record<TaskDepth, { model?: ModelSelectionId; effort?: ModelReasoningEffort }>>
  >
>;

const EFFORTS: readonly ModelReasoningEffort[] = ["low", "medium", "high"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads the stored overrides. Settings can be written outside the dashboard,
 * so a model on another provider, an unknown model or effort reads as absent.
 */
export function readTaskDepthOverrides(value: unknown): TaskDepthOverrides {
  const overrides: TaskDepthOverrides = {};
  if (!isRecord(value)) return overrides;
  for (const provider of ["anthropic", "openai"] as const) {
    const depths = value[provider];
    if (!isRecord(depths)) continue;
    for (const depth of TASK_DEPTHS) {
      const rule = depths[depth];
      if (!isRecord(rule)) continue;
      // A retired model reads as its successor (docs/adrs/fixed-model-identities.md#retiring-a-model).
      const selection = canonicalModelSelection(rule.model);
      const model =
        selection && MODEL_SELECTIONS[selection].providerId === provider ? selection : undefined;
      const effort = EFFORTS.find((e) => e === rule.effort);
      if (!model && !effort) continue;
      overrides[provider] = {
        ...overrides[provider],
        [depth]: { ...(model ? { model } : {}), ...(effort ? { effort } : {}) },
      };
    }
  }
  return overrides;
}

/**
 * The model and effort of `depth` on `provider`: the guardian's own when set,
 * else Rome's, its model the first on its list that `allows`, or the list's
 * last when it allows none. Without `allows`, the list's first.
 * On readback, a Claude task keeps the Opus or Sonnet version Rome stored for its depth.
 */
export function selectionOfDepth(
  provider: TaskDepthProvider,
  depth: TaskDepth,
  allows?: (model: string) => boolean,
  overrides: TaskDepthOverrides = {},
  stored?: ModelSelectionId | null,
): { model: ModelSelectionId; effort: ModelReasoningEffort } {
  const rule = TASK_DEPTH_RULES[provider][depth];
  const own = overrides[provider]?.[depth];
  // The guardian's own model holds only where the login may run it.
  const allowed = (id: ModelSelectionId) => !allows || allows(MODEL_SELECTIONS[id].model);
  const ownModel = own?.model && allowed(own.model) ? own.model : undefined;
  const saved =
    provider === "anthropic" && stored && rule.models.includes(stored) && allowed(stored)
      ? stored
      : undefined;
  const model =
    ownModel ??
    saved ??
    (allows
      ? firstAllowedSelection(rule.models, (m) => allows(m))
      : (rule.models[0] as ModelSelectionId));
  return { model, effort: own?.effort ?? rule.effort };
}

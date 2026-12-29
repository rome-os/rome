// How strong a model a chat runs on, per provider: fast is the provider's
// medium-tier model (Sonnet, GPT-6.2 Sol), strong its best. The Concierge runs strong, and picks one of
// the two for each task chat it starts. docs/domains/agents.md#model-strength

import {
  CODEX_LUNA_MODEL,
  CLAUDE_OPUS_SELECTION,
  CLAUDE_SONNET_SELECTION,
  CODEX_MEDIUM_SELECTIONS,
  CODEX_STRONG_SELECTIONS,
  MODEL_SELECTIONS,
  type ModelSelectionId,
} from "./model-selection.js";
import { providerOfDefault, type DefaultProvider } from "./default-provider.js";
import { accountAllowsModel, type ModelAccountReport } from "./model-account-report.js";

export type ModelStrength = "fast" | "strong";

/** Codex's quick model the account may use: Luna, else Terra. */
export function codexFastSelection(account: ModelAccountReport["account"]): ModelSelectionId {
  return accountAllowsModel(account, CODEX_LUNA_MODEL)
    ? "openai/gpt-6-luna"
    : "openai/gpt-5.6-terra";
}

/** The first model of a best-first Codex list that `allows`, else its last, Terra. */
export function firstAllowedSelection(
  selections: readonly ModelSelectionId[],
  allows: (model: string) => boolean,
): ModelSelectionId {
  return (
    selections.find((id) => allows(MODEL_SELECTIONS[id].model)) ??
    (selections[selections.length - 1] as ModelSelectionId)
  );
}

/** Codex's strongest model the account may use: Astra, else Sol, else Terra. */
export function codexStrongSelection(account: ModelAccountReport["account"]): ModelSelectionId {
  return firstAllowedSelection(CODEX_STRONG_SELECTIONS, (model) =>
    accountAllowsModel(account, model),
  );
}

/**
 * Codex's medium-tier model the account may use, as Sonnet is Claude's:
 * GPT-6.2 Sol, else 6.1 Sol, else Terra.
 */
export function codexMediumSelection(account: ModelAccountReport["account"]): ModelSelectionId {
  return firstAllowedSelection(CODEX_MEDIUM_SELECTIONS, (model) =>
    accountAllowsModel(account, model),
  );
}

/** The model of `strength` on a provider: Sonnet or Opus on Claude, Sol or Astra by the account on Codex. */
export function selectionOfStrength(
  provider: "anthropic" | "openai",
  strength: ModelStrength,
  codexAccount?: ModelAccountReport["account"],
): ModelSelectionId {
  if (provider === "anthropic")
    return strength === "fast" ? CLAUDE_SONNET_SELECTION : CLAUDE_OPUS_SELECTION;
  if (!codexAccount) {
    return strength === "fast" ? CODEX_MEDIUM_SELECTIONS[0] : CODEX_STRONG_SELECTIONS[0];
  }
  return strength === "fast"
    ? codexMediumSelection(codexAccount)
    : codexStrongSelection(codexAccount);
}

/**
 * How strong a selection is: each provider's medium-tier and small models
 * are fast, the rest strong, so a fast chat moves between Sonnet and Sol. Sol
 * or Terra is Codex's strong model for an account whose plan withholds what
 * comes before it, so it counts as strong there.
 */
export function strengthOfSelection(
  id: ModelSelectionId,
  codexAccount?: ModelAccountReport["account"],
): ModelStrength {
  if (codexAccount && /sol|terra/.test(id) && codexStrongSelection(codexAccount) === id) {
    return "strong";
  }
  return /sonnet|haiku|luna|terra|sol/.test(id) ? "fast" : "strong";
}

/**
 * The model a chat that follows the default runs: its stored model while that
 * is on the default provider and the account may use it, else the default
 * provider's model of the same strength. With no default, the stored model stays.
 */
export function followingSelection(
  stored: ModelSelectionId,
  defaultProvider: DefaultProvider | null,
  codexAccount?: ModelAccountReport["account"],
): ModelSelectionId {
  if (!defaultProvider || MODEL_SELECTIONS[stored].providerId === "opencode") return stored;
  const provider = providerOfDefault(defaultProvider);
  if (MODEL_SELECTIONS[stored].providerId === provider) {
    // Rome credits run what their gateway serves, whatever the guardian's plan.
    const refused =
      defaultProvider === "openai" &&
      codexAccount !== undefined &&
      !accountAllowsModel(codexAccount, MODEL_SELECTIONS[stored].model);
    if (!refused) return stored;
  }
  return selectionOfStrength(provider, strengthOfSelection(stored, codexAccount), codexAccount);
}

/**
 * The model a chat that follows the default stores: the one it runs, but on
 * ChatGPT its own one, whatever the plan serves. `followingSelection` then
 * picks its stand-in before each turn, so the chat gets its own model back
 * once the plan serves it.
 */
export function followingSelectionToStore(
  stored: ModelSelectionId,
  defaultProvider: DefaultProvider | null,
  codexAccount?: ModelAccountReport["account"],
): ModelSelectionId {
  return followingSelection(
    stored,
    defaultProvider,
    defaultProvider === "openai" ? undefined : codexAccount,
  );
}

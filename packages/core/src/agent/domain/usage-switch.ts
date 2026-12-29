// Where a chat moves when one model hits its own limit: a different model of
// the same provider. Rome never moves a chat to another provider on its own
// (docs/adrs/default-provider-over-automatic-failover.md). Neither Rome credits
// nor ChatGPT credits may fund the move.

import {
  CLAUDE_OPUS_SELECTIONS,
  CLAUDE_SONNET_SELECTIONS,
  CODEX_LUNA_MODEL,
  CODEX_MEDIUM_SELECTIONS,
  CODEX_STRONG_SELECTIONS,
  CODEX_TERRA_MODEL,
  MODEL_SELECTIONS,
} from "./model-selection.js";
import type { ModelSelectionId } from "./model-selection.js";
import {
  accountAllowsModel,
  type AccountedProviderId,
  type ModelAccountReports,
  type ModelAccountReport,
} from "./model-account-report.js";

export type SwitchableProviderId = AccountedProviderId;

export interface UsageSwitchTarget {
  provider: SwitchableProviderId;
  selectionId: ModelSelectionId;
}

/** The account's usage is limited by a subscription. An unread or per-use account is not. */
function subscription(report: ModelAccountReport | undefined): boolean {
  return report !== undefined && report.account.usageLimited !== false;
}

/**
 * Where a Codex chat on Astra or Sol moves: from Astra to the Sol the login
 * allows, from Sol to Astra, as Claude moves between Opus and Sonnet. Only
 * when the login allows neither does it fall back to the small model, Luna
 * else Terra. Null when it allows none of them.
 */
function codexFrontierSwitch(
  model: string,
  allows: (model: string) => boolean,
): ModelSelectionId | null {
  const allowed = (id: ModelSelectionId) => allows(MODEL_SELECTIONS[id].model);
  const frontier = /astra/.test(model)
    ? CODEX_MEDIUM_SELECTIONS.find((id) => /sol/.test(id) && allowed(id))
    : ([CODEX_STRONG_SELECTIONS[0]] as ModelSelectionId[]).find(allowed);
  if (frontier) return frontier;
  return (["openai/gpt-6-luna", "openai/gpt-5.6-terra"] as const).find(allowed) ?? null;
}

/**
 * A different model of the same provider when it is available and the chat's
 * model hit a limit. `allows` says which Codex models the login may run, the
 * guardian's plan when left out; on Rome credits, the gateway's list.
 */
export function sameProviderTarget(
  state: ModelAccountReports,
  from: SwitchableProviderId,
  model: string,
  allows?: (model: string) => boolean,
): UsageSwitchTarget | null {
  const source = state[from];
  if (
    !source ||
    source.state !== "available" ||
    !subscription(source) ||
    source.requiresChatgptCredits
  )
    return null;
  if (from === "anthropic") {
    let candidates: readonly ModelSelectionId[];
    // A refusal rules out one version, so a newer or older one of the same
    // model comes first. A limit moves to the other model. Fable has a weekly
    // limit of its own, so Opus has room left.
    const refused = !accountAllowsModel(source.account, model);
    const opusFirst = [...CLAUDE_OPUS_SELECTIONS, ...CLAUDE_SONNET_SELECTIONS];
    if (/sonnet/.test(model))
      candidates = refused
        ? [...CLAUDE_SONNET_SELECTIONS, ...CLAUDE_OPUS_SELECTIONS]
        : CLAUDE_OPUS_SELECTIONS;
    else if (/opus/.test(model)) candidates = refused ? opusFirst : CLAUDE_SONNET_SELECTIONS;
    else if (/fable/.test(model)) candidates = opusFirst;
    else if (/haiku/.test(model)) candidates = CLAUDE_SONNET_SELECTIONS;
    else return null;
    const selectionId = candidates.find((id) =>
      accountAllowsModel(source.account, MODEL_SELECTIONS[id].model),
    );
    return selectionId ? { provider: from, selectionId } : null;
  }
  const codexAllows = allows ?? ((m: string) => accountAllowsModel(source.account, m));
  let selectionId: ModelSelectionId;
  if (/luna/.test(model)) selectionId = "openai/gpt-5.6-terra";
  else if (/terra/.test(model)) {
    // A plan can serve only the older Terra, so a refused newer one moves there.
    if (codexAllows(CODEX_LUNA_MODEL)) selectionId = "openai/gpt-6-luna";
    else if (!codexAllows(model) && codexAllows(CODEX_TERRA_MODEL))
      selectionId = "openai/gpt-5.6-terra";
    else return null;
  } else if (/sol|astra/.test(model)) {
    const target = codexFrontierSwitch(model, codexAllows);
    if (!target) return null;
    selectionId = target;
  } else return null;
  return { provider: from, selectionId };
}

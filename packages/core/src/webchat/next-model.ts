// The model a chat's next turn runs, for its model menu to name. Core decides
// it as the turn does, from the same facts, reading only: the chat's model
// after `followDefault`, its session's pin, its agent, Rome credits and a
// hold. docs/domains/agents.md#default-provider

import {
  modelResolutionRequest,
  type AccountedProviderId,
  type AgentDefinition,
  type ModelResolutionRequest,
  type ProviderId,
} from "../agent/index.js";
import { resolveWebchatLargeModelSelection } from "../core/model-selector.js";

export interface NextModelDeps {
  /** What an ask resolves to now, read only; null when none can run it. */
  preview(
    request: ModelResolutionRequest,
  ): Promise<{ providerId: ProviderId; model: string } | null>;
  /**
   * Whether the Claude login is an Anthropic-compatible provider, which maps
   * Claude's models to its own, so Rome cannot name the one it runs.
   */
  claudeCompatible(): Promise<boolean>;
  /** The agent a chat's session runs, or undefined for one Rome does not know. */
  agent(agentName: string): AgentDefinition | undefined;
  /**
   * The chat's stored model, after `followDefault` moves a model Rome chose.
   * `held` is the provider its conversation is held on, null for none.
   */
  storedModel(chat: NextModelChat, held: AccountedProviderId | null): string | null;
  /** The model picking Auto stores for the chat (`ChatProviders.autoSelection`). */
  autoSelection(chat: NextModelChat): string | null;
  /** The model the chat's session last ran: its pin. */
  sessionPin(
    chat: NextModelChat,
    agentName: string,
  ): Promise<{ providerId: ProviderId; model: string } | undefined>;
  /** Whether every chat runs on Rome credits now. */
  onRomeCredits(): boolean;
  /** The provider the chat's conversation is held on, when it is. */
  heldProvider(chat: NextModelChat): AccountedProviderId | undefined;
}

/** What the read needs of a chat. */
export interface NextModelChat {
  id: string;
  agentName?: string | null;
  largeModelSelection?: string | null;
  largeModelSelectionBy?: string | null;
  type?: string;
  sourceChannel?: string | null;
  sourceThreadId?: string | null;
}

export interface NextModel {
  /** True only for a ready, exact OpenCode model with its own billing route. */
  canSelectOpenCode?(model: string): Promise<boolean>;
  /** The model a new chat on Auto runs, at its large tier, or null when Rome cannot name it. */
  forNewChat(): Promise<string | null>;
  /** The model `chat`'s next turn runs on its agent `agentName`, or null when Rome cannot name it. */
  forChat(chat: NextModelChat, agentName: string): Promise<string | null>;
  /**
   * The model `chat`'s next turn would run once its owner picks Auto
   * (`ChatProviders.pick`): Rome's choice for the chat replaces its stored
   * model and its hold goes. Only an OpenCode pin clears. Null when Rome cannot
   * name it.
   */
  forChatOnAuto(chat: NextModelChat, agentName: string): Promise<string | null>;
}

export function createNextModel(deps: NextModelDeps): NextModel {
  const named = async (
    run: { providerId: ProviderId; model: string } | null,
  ): Promise<string | null> => {
    if (!run || run.providerId === "mock") return null;
    if (run.providerId === "anthropic" && (await deps.claudeCompatible())) return null;
    return run.model;
  };
  const preview = (request: ModelResolutionRequest) => deps.preview(request).catch(() => null);

  const forChat = async (
    chat: NextModelChat,
    agentName: string,
    held: AccountedProviderId | undefined,
    onAuto = false,
  ): Promise<string | null> => {
    const agent = deps.agent(agentName);
    if (!agent || agent.codeBacked) return null;
    const pin = await deps.sessionPin(chat, agentName);
    let request: ModelResolutionRequest;
    try {
      request = modelResolutionRequest(
        resolveWebchatLargeModelSelection(deps.storedModel(chat, held ?? null))?.id,
        onAuto && pin?.providerId === "opencode" ? undefined : pin,
        agent,
        deps.onRomeCredits(),
        held,
      );
    } catch {
      // A stored model Rome no longer knows, or an agent it cannot run:
      // the chat's turn refuses it too.
      return null;
    }
    return named(await preview(request));
  };

  return {
    canSelectOpenCode: async (model) => {
      if (deps.onRomeCredits()) return false;
      const available = await preview({ kind: "exact", providerId: "opencode", model });
      return available?.providerId === "opencode" && available.model === model;
    },
    forNewChat: async () => named(await preview({ kind: "tier", tier: "large" })),
    forChat: (chat, agentName) => forChat(chat, agentName, deps.heldProvider(chat)),
    forChatOnAuto: (chat, agentName) =>
      forChat(
        { ...chat, largeModelSelection: deps.autoSelection(chat), largeModelSelectionBy: "auto" },
        agentName,
        undefined,
        true,
      ),
  };
}

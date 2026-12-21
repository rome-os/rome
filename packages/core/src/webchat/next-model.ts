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
  /** The chat's stored model, after `followDefault` moves a model Rome chose. */
  storedModel(chat: NextModelChat): string | null;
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
  /** The model a new chat on Auto runs, at its large tier, or null when Rome cannot name it. */
  forNewChat(): Promise<string | null>;
  /** The model `chat`'s next turn runs on its agent `agentName`, or null when Rome cannot name it. */
  forChat(chat: NextModelChat, agentName: string): Promise<string | null>;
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

  return {
    forNewChat: async () => named(await preview({ kind: "tier", tier: "large" })),
    async forChat(chat, agentName) {
      const agent = deps.agent(agentName);
      if (!agent || agent.codeBacked) return null;
      const pin = await deps.sessionPin(chat, agentName);
      let request: ModelResolutionRequest;
      try {
        request = modelResolutionRequest(
          resolveWebchatLargeModelSelection(deps.storedModel(chat))?.id,
          pin,
          agent,
          deps.onRomeCredits(),
          deps.heldProvider(chat),
        );
      } catch {
        // A stored model Rome no longer knows, or an agent it cannot run:
        // the chat's turn refuses it too.
        return null;
      }
      return named(await preview(request));
    },
  };
}

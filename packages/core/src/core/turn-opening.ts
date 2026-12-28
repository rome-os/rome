// What a turn of a chat on a connection takes from that chat beyond what its
// caller wrote. A Concierge turn there opens with the chat's settings, as a
// dashboard Concierge chat's turns do (concierge/service.ts `turnHeader`), and
// runs the model Rome chose for the chat, whichever way it runs: a platform's
// message, a task's report, a wake-up. The session puts the opening before what
// the turn catches up on, never inside the message of who wrote the prompt
// (SendTurnOptions.opening).
import { openCodeCandidate } from "@rome/api-types/models";
import {
  ChatRouteChanged,
  OpenCodeInputRefused,
  ModelResolutionError,
  type ModelSelectionId,
} from "../agent/index.js";
import { channelChatId } from "../db/session-kind.js";
import type { RunLineDeps } from "../connections/speaker-messages.js";
import type { WebChatRepository } from "../webchat/repository.js";
import type { ThreadContext } from "./types.js";

/** What a turn takes from its chat. */
export interface TurnSetup {
  /** The header blocks the turn's input opens with, or null for none. */
  opening: string | null;
  /** The model the turn runs; null to run by its agent's tier. */
  model: ModelSelectionId | null;
  verifySelection?: () => Promise<void>;
}

/** The setup of a turn in chat `romeSessionId`, or null to leave the turn as it is. */
export type TurnOpening = (turn: {
  agentName: string;
  romeSessionId: string;
  /** The channel the turn's thread is on; absent for a turn with no thread. */
  channel: string | undefined;
  /** Only read the current model. Do not rebuild headers or save a default. */
  checkOnly?: true;
}) => Promise<TurnSetup | null>;

/**
 * The setup of a turn of `agentName` on thread `threadContext`, read before
 * its session is opened or resumed, so the session opens on the chat's model:
 * one opened on its agent's tier and moved before its first turn would start
 * a provider thread only to leave it. The turn runs in the chat its caller
 * names, else in its thread's, as the turn's conversation resolves it
 * (`resolveTurnConversation`). Null for a turn with no thread, or when the
 * chat sets nothing.
 */
export async function readTurnSetup(
  turnOpening: TurnOpening | undefined,
  turn: { agentName: string; namedChat?: string; threadContext?: ThreadContext },
): Promise<TurnSetup | null> {
  const thread = turn.threadContext;
  if (!turnOpening || !thread) return null;
  const chat = {
    agentName: turn.agentName,
    romeSessionId: threadChatOf(thread, turn.namedChat),
    channel: thread.channel,
  };
  const setup = await turnOpening(chat);
  if (!setup) return null;
  return {
    ...setup,
    async verifySelection() {
      const current = await turnOpening({ ...chat, checkOnly: true });
      if (openCodeCandidate(setup.model)?.id !== openCodeCandidate(current?.model)?.id)
        throw new ChatRouteChanged();
    },
  };
}

/** The chat a turn on `thread` runs in: the one its caller names, else its thread's. */
export function threadChatOf(thread: ThreadContext, namedChat?: string): string {
  return namedChat ?? thread.romeSessionId ?? channelChatId(thread.channel, thread.threadId);
}

/**
 * Told when a turn for a message said in a chat on a connection could not
 * open its session, so no turn ever had the message.
 */
export type TurnUnopened = (turn: {
  agentName: string;
  channel: string;
  chatId: string;
  messageKey: string;
}) => Promise<void>;

/** What the session's open takes from `setup`: the model its next turn runs. */
export function modelOpening(setup: TurnSetup | null) {
  return setup ? { selectionId: setup.model, verifySelection: setup.verifySelection } : {};
}

/** Keep a connection message on the route its chat named before acquisition. */
export function messageRoute(setup: TurnSetup | null) {
  return setup ? { expectedOpenCodeRoute: openCodeCandidate(setup.model)?.modelId ?? null } : {};
}

/** Both writes name the same platform prompt. A late turn assignment
 * leaves an earlier cancellation intact in either message store. */
export function platformPrompt(
  conversation: { romeSessionId: string; promptPersisted: boolean },
  platformId: string | undefined,
  lineId: number | null | undefined,
  links: RunLineDeps["links"] | undefined,
  repo: Pick<WebChatRepository, "assignConversationMessageTurn"> | undefined,
) {
  if (!conversation.promptPersisted || !platformId) return;
  const chat = conversation.romeSessionId;
  const link = async (
    turnId: string | null,
    state?: import("@rome-os/app-runtime").AgentInputState,
    model?: string,
  ) => {
    if (!links) return repo?.assignConversationMessageTurn(chat, platformId, turnId, state, model);
    if (lineId != null) links.prompt(lineId, chat, turnId, state, model);
  };
  let queued: Promise<void> | undefined;
  let openCode = false;
  let pending: "queued" | "submitted" | undefined;
  const onPlatformInput = (
    turnId: string,
    state: import("@rome-os/app-runtime").AgentInputState | "ended",
    model?: string,
  ) => {
    // A terminal middleware result or failed send need not pass through
    // the normal acceptance path. Never retry an unacknowledged submission.
    if (state === "ended") {
      if (!pending) return Promise.resolve();
      state = pending === "submitted" ? "unknown" : openCode ? "cancelled" : "failed";
    }
    // A provider can acknowledge consumption or even finish synchronously
    // before sendUserInput resolves. Acceptance must not undo that receipt.
    if ((state === "accepted" || state === "consumed") && !pending) return Promise.resolve();
    if (state === "queued") openCode = !!model;
    pending =
      state === "accepted"
        ? "submitted"
        : state === "queued" || state === "submitted"
          ? state
          : undefined;
    const write = link(turnId, state, model);
    if (state === "queued") queued = write;
    return write;
  };
  return {
    link: (turnId: string) => queued ?? link(turnId),
    reserve: (model?: string) => link(null, "queued", model),
    cancel: () => link(null, "cancelled"),
    fail: () => link(null, "failed"),
    onPlatformInput,
  };
}

/** Persist the original model before any wait on a provider. A restart
 * can then distinguish an undelivered prompt from ordinary history. */
export async function reservePlatformPrompt(
  setup: TurnSetup | null,
  chat: string | undefined,
  platformId: string | undefined,
  deps: RunLineDeps | undefined,
  repo: Pick<WebChatRepository, "assignConversationMessageTurn"> | undefined,
) {
  const model = openCodeCandidate(setup?.model);
  if (!chat || !platformId) return;
  const line = await deps?.lines.recorded(chat, platformId);
  const prompt = platformPrompt(
    { romeSessionId: chat, promptPersisted: true },
    platformId,
    line?.id,
    deps?.links,
    repo,
  );
  await prompt?.reserve(model?.modelId);
  return prompt;
}

/** A route may be refused before there is a turn to link, even before
 * acquisition has looked up the platform message. A null turn still
 * excludes it from the replacement model's catch-up. */
export async function cancelRefusedPrompt(
  error: unknown,
  setup: TurnSetup | null,
  chat: string | undefined,
  platformId: string | undefined,
  deps: RunLineDeps | undefined,
  repo: Pick<WebChatRepository, "assignConversationMessageTurn"> | undefined,
) {
  if (!chat || !platformId) return;
  // The live opener can adopt a different pick after its first check.
  // A failed replacement then throws the provider error, not the pick error.
  const openCode =
    openCodeCandidate(setup?.model) ||
    (error instanceof ModelResolutionError &&
      error.model &&
      openCodeCandidate("opencode/" + error.model));
  let cancelled =
    error instanceof ChatRouteChanged || error instanceof OpenCodeInputRefused || !!openCode;
  if (!cancelled) {
    try {
      await setup?.verifySelection?.();
    } catch {
      // A different or unreadable selection cannot safely inherit this input.
      cancelled = true;
    }
  }
  const line = await deps?.lines.recorded(chat, platformId);
  const prompt = platformPrompt(
    { romeSessionId: chat, promptPersisted: true },
    platformId,
    line?.id,
    deps?.links,
    repo,
  );
  if (cancelled) await prompt?.cancel();
  else await prompt?.fail();
}

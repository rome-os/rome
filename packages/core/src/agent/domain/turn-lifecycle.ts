// What the agent context tells Rome about each turn: it started, it ended, or
// it could not start. Apps hear the first two as their lifecycle hooks
// (docs/concepts/apps.md); each listener decides what it does with them.

import type {
  AgentTurnFinishedEvent,
  AgentTurnOutput,
  AgentTurnRef,
  AgentTurnStartedEvent,
} from "@rome-os/app-runtime";
import type { TurnActor } from "./turn-facts.js";
import { turnStatus, turnStop, type TurnEnding } from "./turn-end.js";
import type { TurnTier } from "./turn-tier.js";

/** Who or what started a turn. Rome's own: apps never hear it. */
export interface TurnOrigin {
  /** Absent for a turn that acts for no one person. */
  readonly actor?: TurnActor;
  readonly tier: TurnTier;
}

/** A turn that could not start, such as on a model that cannot be resolved. */
export interface AgentTurnFailedBeforeStart {
  turn: AgentTurnRef;
  error: string;
  /** Why, as the error event said it: a model resolution's code, provider and reason. */
  failure?: {
    code?: string;
    provider?: string;
    reason?: string;
    usageLimitUntil?: string;
  };
}

/**
 * An ended turn as Rome hears it: the event apps hear, whether a newer input
 * cut the turn short and took its work on into the next turn, as opposed to
 * its owner's Stop, and how many times the provider compacted its context.
 */
export type EndedAgentTurn = AgentTurnFinishedEvent & {
  handedOn?: boolean;
  /** Absent when the turn's context was never compacted. */
  contextCompactions?: number;
};

/**
 * Port. What the agent context tells Rome about each turn. A call never waits
 * on a listener and never fails the turn.
 */
export interface TurnLifecycle {
  started(event: AgentTurnStartedEvent, origin: TurnOrigin): void;
  ended(event: EndedAgentTurn, origin: TurnOrigin): void;
  /** No ended call follows, and app hooks never hear of it. */
  couldNotStart(event: AgentTurnFailedBeforeStart): void;
}

/** One listener hears the calls it has. */
export type TurnLifecycleListener = Partial<TurnLifecycle>;

/**
 * What an ended turn reports: its status and output, from how it ended. A
 * result is `partial` when the turn was interrupted and `final` otherwise, and
 * an error carries its failure with the provider that ran it.
 */
export function endedTurn(
  ending: TurnEnding,
  provider: string,
): Pick<AgentTurnFinishedEvent, "status" | "output"> {
  const terminal = ending.terminal;
  const status = turnStatus(ending);
  const stop = turnStop(ending);
  const stopField = stop ? { stop } : {};
  // The deprecated reason: the provider's own, else `interrupted` when Rome stopped the turn.
  const stopReason =
    terminal?.accounting?.stopReason ?? (ending.stoppedByRome ? "interrupted" : undefined);
  let output: AgentTurnOutput;
  if (terminal?.type === "result") {
    output = {
      text: terminal.content,
      structuredOutput: terminal.structuredOutput,
      state: status === "interrupted" ? "partial" : "final",
      terminalKind: "result",
      ...stopField,
      stopReason,
      accounting: terminal.accounting,
    };
  } else if (terminal?.type === "error") {
    output = {
      text: "",
      state: "none",
      terminalKind: "error",
      ...stopField,
      stopReason,
      error: terminal.error,
      accounting: terminal.accounting,
      failure: {
        message: terminal.error,
        // A refusal by the model resolver names the provider it refused,
        // which may not be the one the session ran on before.
        provider:
          "provider" in terminal && typeof terminal.provider === "string"
            ? terminal.provider
            : provider,
        ...(terminal.code ? { code: terminal.code } : {}),
        ...(terminal.reason ? { reason: terminal.reason } : {}),
        ...(terminal.httpStatus ? { httpStatus: terminal.httpStatus } : {}),
        ...(terminal.providerError ? { providerError: terminal.providerError } : {}),
      },
    };
  } else {
    output = { text: "", state: "none", ...stopField, stopReason };
  }
  return { status, output };
}

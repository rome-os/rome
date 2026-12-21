// The tier of a turn an app starts. Contract: docs/design/access.md.

import type { AgentRunnerInterface } from "@rome-os/app-runtime";
import type { TierSource } from "../agent/index.js";
import type { RunParams } from "../core/types.js";
import { isConciergeAgent } from "../webchat/privacy.js";

/**
 * Where the tier of a turn an app starts comes from: the person behind it
 * asked. An anonymous caller is an outside event's. With no caller at all, a
 * prompt to the Concierge is information from outside, such as mail the app
 * read, with limited tools, and one to another agent is the app's own work.
 */
export function appTurnTierSource(
  actor: { kind: string } | undefined,
  agentName: string,
): TierSource {
  if (actor?.kind === "anonymous") return "event";
  if (actor !== undefined) return "actor";
  return isConciergeAgent(agentName) ? "event" : "rome";
}

/** `runner` as an app gets it: each turn it starts takes its tier from {@link appTurnTierSource}. */
export function appTurnRunner(runner: AgentRunnerInterface): AgentRunnerInterface {
  const tierSource = (params: { agentName: string }) =>
    appTurnTierSource((params as { actor?: { kind: string } }).actor, params.agentName);
  return {
    run: (params) => runner.run({ ...params, tierSource: tierSource(params) } as RunParams),
    ...(runner.runForked && {
      runForked: (params) =>
        runner.runForked!({ ...params, tierSource: tierSource(params) } as typeof params),
    }),
    ...(runner.hasAgent && { hasAgent: runner.hasAgent.bind(runner) }),
    ...(runner.hasAction && { hasAction: runner.hasAction.bind(runner) }),
  };
}

import type { AgentName } from "./session.js";

/**
 * How a chat treats one agent's turns. The agent YAML declares it in an
 * optional `policy:` block; each omitted field keeps the default, which is
 * the behavior every chat had before the policy existed.
 */
export interface AgentPolicy {
  /**
   * `deliver` sends the model's text to the chat: in-turn narration as it
   * completes, then the final reply. `private` keeps all of it in the trace,
   * so the agent reaches the guardian only through its tools.
   */
  finalText: "deliver" | "private";
  /** Whether the chat's first message names the chat. */
  autoTitle: boolean;
  /** Whether the system prompt carries the memory index, project summaries, and runtime paths. */
  loadMemory: boolean;
  /**
   * Whether a session opened by continuity key is replaced by a fresh one in
   * the same chat when the agent's setup changed since it opened: its
   * instructions, its identity, or its tools. A session resumed by id is
   * never replaced. docs/concepts/sessions.md#setup
   */
  freshSessionOnSetupChange: boolean;
  /**
   * Whether a renewal starts the fresh session from a handoff: a note the
   * retired session writes, at send time, of what was in progress, agreed and
   * still open, with the chat's open tasks and its recent messages beside it.
   * docs/concepts/sessions.md#handoff
   */
  handoffOnRenewal: boolean;
  /**
   * Whether the agent's `defer` checks on tasks, as the Concierge's does: it
   * may name the task a check is for, and an event wait needs a label saying
   * what it waits for and a deadline when it wakes anyway. Off, `defer` takes
   * neither, as for every other agent.
   */
  taskChecks: boolean;
  /**
   * Whether the agent hands its work to other chats rather than doing it, as
   * the Concierge does. Its prompt then leaves out what only an agent doing
   * the work reads: the installed apps, and the runtime context beyond where
   * memory and the docs are. It keeps the command line tools, to check live
   * facts itself. It gets no `propose_routine`, and on Codex, unless it is
   * `appOnly`, none of ChatGPT's apps.
   */
  delegatesWork: boolean;
  /**
   * Whether the agent serves one app's visitors (docs/domains/chats.md#visitor-chat):
   * in a chat with an app it calls only that app's actions, less those that
   * need an approval, and reads only that app's skills. Of the session tools
   * it gets `say`, `react` and `show_card`, and no `defer`. An action's own
   * card shows as its text. Its prompt leaves out the guardian's profile, the
   * command line tools and the other installed apps. In a chat with no app it
   * calls no action and reads no skill.
   */
  appOnly: boolean;
}

export function resolveAgentPolicy(agent: {
  name: AgentName;
  policy?: Partial<AgentPolicy>;
}): AgentPolicy {
  return {
    finalText: agent.policy?.finalText ?? "deliver",
    autoTitle: agent.policy?.autoTitle ?? true,
    loadMemory: agent.policy?.loadMemory ?? agent.name === "main",
    freshSessionOnSetupChange: agent.policy?.freshSessionOnSetupChange ?? false,
    handoffOnRenewal: agent.policy?.handoffOnRenewal ?? false,
    taskChecks: agent.policy?.taskChecks ?? false,
    delegatesWork: agent.policy?.delegatesWork ?? false,
    appOnly: agent.policy?.appOnly ?? false,
  };
}

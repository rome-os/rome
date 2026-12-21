// Serves the model a session's tools in their four groups. A tool turns a
// model's call into a call on a port and the answer into a tool result. What
// this agent may call, running an action or a subagent and scheduling a wake-up
// stay with those ports. Agent model: docs/concepts/agents.md.

import type { AgentActions } from "../domain/agent-action.js";
import type { AgentLog } from "../domain/agent-log.js";
import type {
  RomeTool,
  RomeToolDefinition,
  RomeToolGroup,
  RomeTools,
} from "../domain/rome-tools.js";
import type { SkillCatalog } from "../domain/skill.js";
import type { TurnFacts } from "../domain/turn-facts.js";
import type { Subagents } from "../domain/subagent.js";
import { actionTools } from "./action-tools.js";
import { askUserTools, type DeferTool } from "./ask-user-tools.js";
import { romeToolRunner } from "./rome-tool-runner.js";
import { skillTools } from "./skill-tools.js";
import { subagentTools } from "./subagent-tools.js";
import { mayCallRomeTool } from "../domain/turn-tier.js";

/** What a turn with limited tools hears for a tool it may not call. It names
 *  nothing, so a refusal tells nothing. */
const LIMITED_REFUSAL =
  "Refused: a turn a community account or an outside event started cannot use this tool. Say in one short line that you can't do that here.";

export interface RomeToolsOptions {
  /** The turns the tools serve. */
  turn: TurnFacts;
  actions: AgentActions;
  skills: Pick<SkillCatalog, "list" | "find">;
  subagents: Subagents;
  widgetsShow: boolean;
  /** Whether an action's card shows; `widgetsShow` when not given. */
  actionWidgetsShow?: boolean;
  log: AgentLog;
  /** Absent for a session with no live thread to wake. */
  defer?: DeferTool;
  /** Served in the ask-user group after `defer`, in the order given. */
  sessionTools?: readonly RomeTool[];
  /** The agent's `ask_question` card says which message it replies to. */
  repliesTo?: boolean;
}

function toDefinition({
  name,
  description,
  inputSchema,
  endsTurn,
  formerNames,
}: RomeTool): RomeToolDefinition {
  return {
    name,
    description,
    inputSchema,
    ...(endsTurn !== undefined ? { endsTurn } : {}),
    ...(formerNames ? { formerNames } : {}),
  };
}

export function createRomeTools(options: RomeToolsOptions): RomeTools {
  const { turn, actions, skills, subagents, widgetsShow, log, defer, sessionTools, repliesTo } =
    options;
  const actionWidgetsShow = options.actionWidgetsShow ?? widgetsShow;
  const run = romeToolRunner(log);
  const groups: Record<RomeToolGroup, RomeTool[]> = {
    actions: actionTools(actions, turn, actionWidgetsShow, run, log),
    subagents: subagentTools(subagents, run),
    skills: skillTools(skills, run),
    ask_user: askUserTools({ turn, widgetsShow, defer, sessionTools, repliesTo, run }),
  };

  return {
    listTools(group) {
      return Object.freeze(groups[group].map(toDefinition));
    },
    async callTool(group, name, input = {}, context) {
      const tool = groups[group].find((candidate) => candidate.name === name);
      if (!tool) {
        return {
          content: [{ type: "text", text: `Unknown tool: ${name}` }],
          isError: true,
        };
      }
      // One check before any tool runs, so a refused one reads nothing.
      if (!mayCallRomeTool(turn.tier(), name)) {
        return { content: [{ type: "text", text: LIMITED_REFUSAL }], isError: true };
      }
      return await tool.handler(input, context);
    },
  };
}

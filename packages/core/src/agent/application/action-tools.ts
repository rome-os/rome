// The tools an agent finds and runs actions with.

import {
  actionToolOutput,
  describeAction,
  listActions,
  searchActions,
  type AgentAction,
  type AgentActions,
} from "../domain/agent-action.js";
import type { AgentLog } from "../domain/agent-log.js";
import type { TurnFacts } from "../domain/turn-facts.js";
import {
  MAX_SEARCH_LIMIT,
  SEARCH_LIMIT_DESCRIPTION,
  SEARCH_QUERY_FORM,
} from "../domain/catalog-search.js";
import type { RomeTool } from "../domain/rome-tools.js";
import type { RomeToolRunner } from "./rome-tool-runner.js";

async function requireAction(
  actions: AgentActions,
  turn: TurnFacts,
  actionName: string,
): Promise<AgentAction> {
  const action = await actions.find(turn, actionName);
  if (!action) {
    throw new Error(`Unknown action: ${actionName}`);
  }
  return action;
}

function assertJsonArgs(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("execute_action.json_args must be an object");
  }
  return value as Record<string, unknown>;
}

/** `list_actions`, `read_action`, `search_actions` and `execute_action`. */
export function actionTools(
  actions: AgentActions,
  turn: TurnFacts,
  widgetsShow: boolean,
  run: RomeToolRunner,
  log: AgentLog,
): RomeTool[] {
  return [
    {
      name: "list_actions",
      description: "List the actions available to this agent.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      handler: (input) =>
        run("list_actions", input, async () => listActions(await actions.list(turn))),
    },
    {
      name: "read_action",
      description:
        "Read one available action with each argument's full description. Search results already show the arguments as a signature; read an action when that is not enough, such as an argument shown as object or unknown, or one that depends on another argument.",
      inputSchema: {
        type: "object",
        properties: {
          action_name: { type: "string", description: "The action name to inspect." },
        },
        required: ["action_name"],
        additionalProperties: false,
      },
      handler: (input) =>
        run("read_action", input, async (args) =>
          describeAction(await requireAction(actions, turn, String(args.action_name))),
        ),
    },
    {
      name: "search_actions",
      description:
        `Search available actions by name, description, or argument text. ${SEARCH_QUERY_FORM} ` +
        "Write /pattern/flags to set flags yourself.",
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description:
              "A JavaScript regular expression such as disconnect|unlink, or /pattern/flags.",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: MAX_SEARCH_LIMIT,
            description: SEARCH_LIMIT_DESCRIPTION,
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
      handler: (input) =>
        run("search_actions", input, async (args) =>
          searchActions(
            await actions.list(turn),
            String(args.query ?? ""),
            typeof args.limit === "number" ? args.limit : undefined,
          ),
        ),
    },
    {
      name: "execute_action",
      description:
        "Execute one available action with object arguments in json_args. For the action of a connected service or a device, account says which account or device it runs on.",
      inputSchema: {
        type: "object",
        properties: {
          action_name: { type: "string", description: "The action name to execute." },
          json_args: {
            type: "object",
            description: "Object arguments to pass to the action.",
            additionalProperties: true,
          },
          account: {
            type: "string",
            description:
              "Only for the action of a connected service or a device: the account to run it on, as the action's description lists it, or the device's id for a `device:` action. May be left out while a service has one account, never for a device. Never put it in json_args, which go to the service or device as they are, unless the action lists account among its own arguments.",
          },
        },
        required: ["action_name", "json_args"],
        additionalProperties: false,
      },
      handler: (input) =>
        run("execute_action", input, async (args) => {
          const actionName = String(args.action_name);
          const parsedArgs = assertJsonArgs(args.json_args);
          log.info("executing action", {
            tool: "execute_action",
            action: actionName,
          });
          return actionToolOutput(
            await actions.run(
              turn,
              actionName,
              parsedArgs,
              typeof args.account === "string" && args.account ? args.account : undefined,
            ),
            widgetsShow,
            actions.appOf(actionName),
          );
        }),
    },
  ];
}

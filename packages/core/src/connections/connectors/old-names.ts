// The action names from before a tool belonged to an account. Each stands for
// one tool of the connected account it means.

import { hashArgs } from "../../apps/actions/replay.js";
import type { ActionRegistry, ActionResult } from "../../apps/actions/types.js";
import { connectionRequiredError } from "../connection-required.js";
import type { Connector, Connectors } from "./connectors.js";
import type { ConnectorTool } from "./tool.js";

export interface OldTool {
  /** The name routines, apps and pending approvals still call it by. */
  name: string;
  kind: string;
  /** The service's name as Settings shows it. */
  label: string;
  /** The account's tool it stands for. */
  tool: string;
  /** Arguments that said which account, which the tool itself no longer takes. */
  dropped: readonly string[];
}

/** An old call as its account's tool takes it, or why it cannot be. */
function resolve(
  { name, kind, label, tool: toolName, dropped }: OldTool,
  connectors: Connectors,
  args: Record<string, unknown>,
): { connector: Connector; tool: ConnectorTool; args: Record<string, unknown> } | string {
  const held = connectors.list().filter((connector) => connector.kind === kind);
  if (held.length === 0)
    return connectionRequiredError(`${label.toLowerCase()}_not_connected`, {
      kind,
      service: label,
      state: "not_connected",
      connect: "connect_service",
    });
  const { connectionId, from } = args;
  const named =
    connectionId === undefined
      ? held.length === 1
        ? held[0]
        : undefined
      : held.find((each) => each.connectionId === connectionId);
  // A sender that is not the account's own address would send as someone else.
  if (!named || (from !== undefined && from !== named.account))
    return `${name} does not say which connected ${label} account it means. Use the tool of one account: ${held
      .map(({ prefix, account }) => `${prefix}:${toolName} (${account})`)
      .join(", ")}.`;
  const tool = named.tools.find((each) => each.name === toolName);
  if (!tool) return `${named.service} has no tool ${toolName}.`;
  return {
    connector: named,
    tool,
    args: Object.fromEntries(Object.entries(args).filter(([key]) => !dropped.includes(key))),
  };
}

export function registerOldNames(
  actions: Pick<ActionRegistry, "register">,
  connectors: Connectors,
  olds: readonly (OldTool & { tools: readonly ConnectorTool[] })[],
): void {
  for (const old of olds) {
    const tool = old.tools.find((each) => each.name === old.tool);
    if (!tool) throw new Error(`${old.name} stands for no tool.`);
    connectors.actionNames.add(old.name);
    actions.register({
      config: {
        name: old.name,
        type: "system",
        description: `The older name of the ${old.tool} tool of the one connected ${old.label} account. ${tool.description}`,
        complexity: "simple",
        speed: "moderate",
        reliability: "high",
        sideEffects: tool.annotations?.readOnlyHint ? "read-only" : "write",
        ...(tool.approval ? { requiresApproval: true } : {}),
      },
      ...(tool.approval
        ? {
            preview(args: Record<string, unknown>) {
              const call = resolve(old, connectors, args);
              return typeof call === "string"
                ? { kind: "generic" as const, title: old.label, summary: call }
                : connectors.card(call.connector, call.tool, call.args);
            },
          }
        : {}),
      async execute(args): Promise<ActionResult> {
        const call = resolve(old, connectors, args);
        if (typeof call === "string")
          return {
            status: "error",
            error: [call, tool.approval?.untouched].filter(Boolean).join(" "),
          };
        const { connector } = call;
        // The approval names what was asked for: this name and these arguments.
        const result = await connectors.call(connector, call.tool, call.args, {
          action: old.name,
          argsHash: hashArgs(args),
        });
        return result.status === "ok" && typeof result.data === "object" && result.data !== null
          ? { ...result, data: { ...result.data, connectionId: connector.connectionId } }
          : result;
      },
    });
  }
}

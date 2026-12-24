// The tools of the connection layer as actions, for agents, routines and apps.
// An action is named `service:tool`, whatever accounts the service has, and the
// account goes beside its arguments. Nothing is decided here: each answer comes
// from the connection layer.

import { Effect, Result } from "effect";
import type { SecretArgsConfig } from "../apps/actions/engine.js";
import {
  type AccountAction,
  type Action,
  type ActionConfig,
  type ActionResult,
  type ActionSource,
  type PreviewPayload,
  withAccounts,
  withApprovalPerCall,
  withMissingTool,
} from "../apps/actions/types.js";
import { createLogger } from "../logger.js";
import { hostOfAddedServiceId } from "./added-service-id.js";
import { approvedSendId } from "./approved-send.js";
import { type Connections, NotRun, type Tool } from "./connection-layer/connections.js";
import type { ToolResult } from "./service-adapter.js";

const log = createLogger("connections");

/** How long a call may take when its tool does not say. A tool may read before
 *  it writes: two 30-second requests. */
export const CALL_TIMEOUT_MS = 65_000;

/** A service's tool as an agent, a routine and an app write it. */
const actionNameOf = ({ service, name }: Pick<Tool, "service" | "name">) => `${service}:${name}`;

/** The service of an action's name, and its tool, which may have a colon itself. */
function partsOf(actionName: string): { service: string; tool: string } {
  const at = actionName.indexOf(":");
  return { service: actionName.slice(0, Math.max(at, 0)), tool: actionName.slice(at + 1) };
}

/** The service whose tool an action is, connected or not. */
export function serviceOfAction(
  connections: Pick<Connections, "services">,
  actionName: string,
): string | undefined {
  const { service } = partsOf(actionName);
  return connections.services().some(({ id }) => id === service) ? service : undefined;
}

const failure = (error: string): ActionResult => ({ status: "error", error });

/** An MCP result as an action answers it. */
export function actionResultOf({ content, structuredContent, isError }: ToolResult): ActionResult {
  const text = content
    .flatMap((block) => (block.type === "text" ? [String(block.text)] : []))
    .join("\n");
  if (isError) return failure(text || "The tool failed and gave no reason.");
  if (structuredContent !== undefined) return { status: "ok", data: structuredContent };
  return { status: "ok", data: content.every(({ type }) => type === "text") ? text : content };
}

/** A call's own arguments, without the payload a routine adds to every fire. */
export function ownArgs(args: Record<string, unknown>): Record<string, unknown> {
  const { __triggerPayload: _payload, ...own } = args;
  return own;
}

export class ConnectionActions implements ActionSource {
  constructor(private readonly connections: Connections) {}

  list(): Action[] {
    return this.connections.tools().map((tool) => this.#actionOf(tool));
  }

  /** Also stands for the tools of a service with no account connected, which a
   *  saved call may still name: a call says what to connect. So it does for a
   *  tool that an added service does not list, or whose service was removed. No
   *  agent is offered such an action, as it has no `inputSchema`. */
  get(name: string): Action | undefined {
    const tool = this.connections.tools().find((each) => actionNameOf(each) === name);
    if (tool) return this.#actionOf(tool);
    const { service } = partsOf(name);
    const label = this.#labelOf(service);
    const connected = this.connections.list().some((each) => each.service === service);
    const host = hostOfAddedServiceId(service);
    if (host === undefined && (!label || connected)) return undefined;
    const config: ActionConfig & SecretArgsConfig = {
      name,
      type: "system",
      description: connected
        ? `A tool that ${label} does not have.`
        : `A tool of ${label ?? host}, which is not connected.`,
      complexity: "simple",
      speed: "fast",
      reliability: "high",
      sideEffects: "write",
      // Which arguments of the tool are secret went with the account.
      secretArgs: "all",
    };
    const action = this.#withAccounts(config);
    return host === undefined ? action : withMissingTool(action);
  }

  /** The service whose tool action `name` is, with the accounts that have it. */
  connectedServiceOf(name: string) {
    const tool = this.connections.tools().find((each) => actionNameOf(each) === name);
    if (!tool) return undefined;
    const { service, accounts } = tool;
    return { service, label: this.#labelOf(service) ?? service, accounts };
  }

  accountsOf(service: string): string[] {
    return this.connections
      .list()
      .flatMap((each) => (each.service === service ? each.account : []));
  }

  /** How long a caller waits for action `name`. */
  callMs(name: string): number {
    const tool = this.connections.tools().find((each) => actionNameOf(each) === name);
    return tool?.timeoutMs ?? CALL_TIMEOUT_MS;
  }

  #labelOf(service: string): string | undefined {
    return this.connections.services().find(({ id }) => id === service)?.label;
  }

  #actionOf(tool: Tool): Action {
    const names = tool.accounts.map(({ account }) => account).join(" | ");
    const label = this.#labelOf(tool.service) ?? tool.service;
    const config: ActionConfig & SecretArgsConfig = {
      name: actionNameOf(tool),
      type: "system",
      description: `[${label}, account: ${names}] ${tool.description ?? ""}`.trim(),
      complexity: "simple",
      speed: "moderate",
      reliability: "high",
      sideEffects: tool.annotations?.readOnlyHint ? "read-only" : "write",
      ...(tool.needsApproval ? { requiresApproval: true } : {}),
      ...(tool.secretArgs ? { secretArgs: tool.secretArgs } : {}),
    };
    return { ...this.#withAccounts(config, tool), inputSchema: tool.accounts[0]?.inputSchema };
  }

  #withAccounts(config: ActionConfig, tool?: Tool): Action {
    const on = (account?: string) => this.#on(config, tool, account);
    return withAccounts({ config, execute: (args) => on().execute(args) }, on);
  }

  /** The action on the account a call means. */
  #on(config: ActionConfig, tool: Tool | undefined, asked: string | undefined): AccountAction {
    const { service, tool: name } = partsOf(config.name);
    const meant = Effect.runSync(
      Effect.result(this.connections.accountFor({ service, account: asked, tool: name })),
    );
    if (Result.isFailure(meant)) {
      const { message, reason, accounts } = meant.failure;
      return {
        // Nothing is approved that cannot run.
        config: { ...config, requiresApproval: false },
        account: asked,
        refused: message,
        ...(asked === undefined && reason === "which_account" ? { unnamed: true, accounts } : {}),
        execute: async () => failure(message),
      };
    }
    const account = meant.success;
    const call = (args: Record<string, unknown>, approval?: string) =>
      this.connections.callTool({ service, account, tool: name, args: ownArgs(args), approval });
    const action: AccountAction = {
      config,
      account,
      inputSchema: tool?.accounts.find((each) => each.account === account)?.inputSchema,
      execute: (args) =>
        this.#answer(
          config.name,
          tool,
          call(args, config.requiresApproval ? approvedSendId() : undefined),
        ),
    };
    if (!config.requiresApproval) return action;
    return withApprovalPerCall({
      ...action,
      // A call without its approval never runs: it answers with the card, or
      // with why it could not run even when approved.
      preview: async (args): Promise<PreviewPayload | undefined> => {
        const answer = await Effect.runPromise(Effect.result(call(args)));
        const card =
          Result.isFailure(answer) && answer.failure instanceof NotRun && answer.failure.card;
        return card ? { kind: "generic", ...card } : undefined;
      },
    });
  }

  /** How a call ended, as an agent reads it. */
  async #answer(
    name: string,
    tool: Tool | undefined,
    call: ReturnType<Connections["callTool"]>,
  ): Promise<ActionResult> {
    try {
      const answer = await Effect.runPromise(Effect.result(call));
      if (Result.isSuccess(answer)) return actionResultOf(answer.success);
      if (answer.failure instanceof NotRun) return failure(answer.failure.message);
      throw answer.failure;
    } catch (error) {
      // `NoAnswer`, or a fault in Rome while the call was out.
      log.warn("tool call failed", { action: name, error });
      const { service } = partsOf(name);
      return failure(
        `${this.#labelOf(service) ?? service} did not answer ${name}. ${
          tool?.annotations?.readOnlyHint
            ? "Call it again. If it keeps failing, check the connection in Settings → Connections."
            : "Its outcome is unknown: check before retrying."
        }`,
      );
    }
  }
}

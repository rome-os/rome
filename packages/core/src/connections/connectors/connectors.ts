// Connectors: each account Rome is signed in to, with tools of its own. An
// account's tools are actions named `<prefix>:<tool>`, so a name says which
// account it reaches and no argument has to. Every call takes the one path
// here: find the connection, check its state and permission, claim the
// approval, call.

import { z } from "zod";
import { hashArgs } from "../../apps/actions/replay.js";
import type { ActionRegistry, ActionResult, PreviewPayload } from "../../apps/actions/types.js";
import { validateActionArgs } from "../../apps/actions/validate-action-args.js";
import { createLogger } from "../../logger.js";
import { approvedSendId } from "../approved-send.js";
import { connectionRequiredError } from "../connection-required.js";
import { CredentialRejected } from "../errors.js";
import type { ConnectionRegistry } from "../registry.js";
import type { Connection } from "../types.js";
import type { ConnectorNames } from "./names.js";
import {
  CALL_TIMEOUT_MS,
  type ConnectorTool,
  type ToolResult,
} from "./tool.js";

const log = createLogger("connectors");

export const ACCOUNT_TOOL_ACTION = "system:call_account_tool";

/** One account Rome is signed in to, as those above it know it. */
export interface Connector {
  connectionId: string;
  kind: string;
  /** Leads the name of each of its tools. */
  prefix: string;
  /** The service's name as Settings shows it. */
  service: string;
  /** The account as a person reads it. */
  account: string;
  tools: readonly ConnectorTool[];
}

/** A call that names a service in place of an account. */
export const accountToolCallSchema = z.strictObject({
  /** The connection kind, such as `shopify`. */
  service: z.string().min(1),
  tool: z.string().min(1),
  args: z.record(z.string(), z.unknown()),
});
type AccountToolCall = z.infer<typeof accountToolCallSchema>;

export interface ConnectorsDeps {
  registry: Pick<ConnectionRegistry, "all" | "get" | "getDescriptor" | "grantOf">;
  actions: Pick<ActionRegistry, "register" | "get"> & { unregister(name: string): boolean };
  names: Pick<ConnectorNames, "claim" | "releaseExcept">;
  /** Spends an approval on one exact call. False when it covers no such call or is spent. */
  claimApproval(approvalId: string, action: string, argsHash: string): Promise<boolean>;
}

/** The account with its service, said once when the service names no account. */
const named = (
  { service, account }: Connector,
  join: (service: string, account: string) => string,
) => (account.startsWith(service) ? account : join(service, account));

/** The action of one tool. A server may put a colon in a tool's name, which
 *  an action's name keeps for its prefix. */
const actionOf = ({ prefix }: Connector, { name }: ConnectorTool) =>
  `${prefix}:${name.replaceAll(":", "_")}`;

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

export class Connectors {
  /** By prefix. */
  readonly #connectors = new Map<string, Connector>();
  /** The names of the actions registered here. Only main holds the credentials,
   *  so the engine runs each of them in main. */
  readonly actionNames = new Set<string>();
  readonly #toolNames = new Set<string>();
  #syncing: Promise<void> = Promise.resolve();

  constructor(private readonly deps: ConnectorsDeps) {}

  list(): Connector[] {
    return [...this.#connectors.values()];
  }

  of(connectionId: string): Connector | undefined {
    return this.list().find((connector) => connector.connectionId === connectionId);
  }

  /** The connector whose tool action `name` is. */
  ofAction(name: string): Connector | undefined {
    return this.#toolNames.has(name)
      ? this.#connectors.get(name.slice(0, name.indexOf(":")))
      : undefined;
  }

  /** Runs a tool of the one connected account of `service`, for code that knows
   *  the service it needs and no account. */
  async callOf({ service, tool: name, args }: AccountToolCall): Promise<ActionResult> {
    const found = this.list().filter(({ kind }) => kind === service);
    const label = this.deps.registry.getDescriptor(service)?.label ?? service;
    if (found.length === 0)
      return failure(
        connectionRequiredError(`${service}_not_connected`, {
          kind: service,
          service: label,
          state: "not_connected",
          connect: "connect_service",
        }),
      );
    const [connector] = found;
    if (found.length > 1)
      return failure(
        `More than one ${label} account is connected. Call the tool of the one you mean: ${found
          .map(({ prefix, account }) => `${prefix}:${name} (${account})`)
          .join(", ")}.`,
      );
    const tool = connector.tools.find((each) => each.name === name);
    if (!tool) return failure(`${label} has no tool "${name}".`);
    // Its approval names the action the guardian saw, which is the account's own.
    if (tool.approval)
      return failure(`${name} needs the guardian's approval. Call ${actionOf(connector, tool)}.`);
    return this.call(connector, tool, args);
  }

  /** How long a caller waits for action `name`. */
  callMs(name: string): number {
    const connector = this.ofAction(name);
    const tool = connector?.tools.find((each) => actionOf(connector, each) === name);
    return tool?.timeoutMs ?? CALL_TIMEOUT_MS;
  }

  /** Brings the tools in step with the connections. Call it at boot, and after
   *  a connection or its tools change. */
  sync(): Promise<void> {
    this.#syncing = this.#syncing
      .then(() => this.#sync())
      .catch((error: unknown) => {
        log.error("connectors not brought in step", { error });
      });
    return this.#syncing;
  }

  async #sync(): Promise<void> {
    const { registry, names, actions } = this.deps;
    const held = await Promise.all(
      registry.all().map(async (connection) => {
        // A broken account keeps its tools, and each says how to fix it.
        const descriptor = registry.getDescriptor(connection.connectionKind);
        const tools = descriptor?.capabilities.actor?.tools;
        if (!descriptor || !tools || connection.state() === null) return null;
        const profile = (await registry.grantOf(connection.id))?.profile ?? {};
        const service = descriptor.label ?? connection.connectionKind;
        const shown = descriptor.reviveProfile?.(profile);
        const account = shown?.email ?? shown?.handle ?? shown?.displayName ?? service;
        const prefix = names.claim(connection.id, {
          kind: connection.connectionKind,
          accountId: descriptor.accountIdOf?.(profile) ?? null,
          service,
          account,
        });
        return {
          connectionId: connection.id,
          kind: connection.connectionKind,
          prefix,
          service,
          account,
          tools,
        } satisfies Connector;
      }),
    );
    const now = held.filter((connector) => connector !== null);
    for (const name of this.#toolNames) {
      actions.unregister(name);
      this.actionNames.delete(name);
    }
    this.#toolNames.clear();
    this.#connectors.clear();
    names.releaseExcept(now.map(({ connectionId }) => connectionId));
    for (const connector of now) {
      this.#connectors.set(connector.prefix, connector);
      for (const tool of connector.tools) this.#register(connector, tool);
    }
  }

  #register(connector: Connector, tool: ConnectorTool): void {
    const name = actionOf(connector, tool);
    const { approval } = tool;
    this.#toolNames.add(name);
    this.actionNames.add(name);
    this.deps.actions.register({
      config: {
        name,
        type: "system",
        description:
          `[${named(connector, (service, account) => `${service}, ${account}`)}] ${tool.description ?? ""}`.trim(),
        complexity: "simple",
        speed: "moderate",
        reliability: "high",
        sideEffects: tool.annotations?.readOnlyHint ? "read-only" : "write",
        ...(approval ? { requiresApproval: true } : {}),
        ...(tool.secretArgs ? { secretArgs: tool.secretArgs } : {}),
      },
      inputSchema: tool.inputSchema,
      ...(approval
        ? {
            preview: (args: Record<string, unknown>) => this.card(connector, tool, args),
          }
        : {}),
      execute: (args) => this.call(connector, tool, args),
    });
  }

  /** The approval card of a call. */
  card(connector: Connector, tool: ConnectorTool, args: Record<string, unknown>): PreviewPayload {
    const valid = !validateActionArgs(tool.name, args, tool.inputSchema);
    return {
      kind: "generic",
      ...(valid && tool.approval
        ? tool.approval.card(args, connector.account)
        : {
            title: `${connector.service}: ${tool.name}`,
            summary: "Invalid; nothing will happen.",
          }),
    };
  }

  async call(
    connector: Connector,
    tool: ConnectorTool,
    args: Record<string, unknown>,
  ): Promise<ActionResult> {
    const name = actionOf(connector, tool);
    const untouched = tool.approval?.untouched;
    const refuse = (error: string) => failure([error, untouched].filter(Boolean).join(" "));
    const needs = (state: "broken" | "missing_scope", detail?: string) =>
      failure(
        connectionRequiredError(
          state === "broken" ? "connection_broken" : "permission_missing",
          {
            kind: connector.kind,
            service: named(connector, (service, account) => `${service} (${account})`),
            state,
            connect: "settings",
          },
          [detail, untouched].filter(Boolean).join(" "),
        ),
      );
    const connection = (): Connection | undefined =>
      this.deps.registry.all().find(({ id }) => id === connector.connectionId);

    // The service words what is wrong with a call. One that waits for approval
    // is checked here, as its card shows the arguments.
    const invalid = tool.approval && validateActionArgs(name, args, tool.inputSchema);
    if (invalid) return refuse(invalid);
    const { permission } = tool;
    const profile = (await this.deps.registry.grantOf(connector.connectionId))?.profile ?? {};
    if (permission && !(Array.isArray(profile.scopes) && permission.granted(profile.scopes)))
      return needs("missing_scope", permission.detail);
    if (!connection()?.act?.callTool) return needs("broken");
    if (tool.approval) {
      const approvalId = approvedSendId();
      if (!approvalId || !(await this.deps.claimApproval(approvalId, name, hashArgs(args))))
        return refuse("This exact call has no unused guardian approval.");
    }
    // Read here again: a renewal while the approval was claimed replaces the handle.
    const callTool = connection()?.act?.callTool;
    if (!callTool) return needs("broken");
    try {
      return actionResultOf(await callTool(tool.name, args, profile));
    } catch (error) {
      log.warn("tool call failed", { action: name, error });
      // Refused before it ran. The connection renews its sign-in now, or breaks.
      if (error instanceof CredentialRejected)
        return refuse(
          `${connector.service} refused its sign-in, so ${name} did not run. Rome is renewing it: call it once more.`,
        );
      // It may have acted before it failed, so nothing here says to retry.
      return failure(
        `${connector.service} did not answer ${name}.${
          tool.annotations?.readOnlyHint ? "" : " Its outcome is unknown: check before retrying."
        }`,
      );
    }
  }
}

/** Offers `callOf` as an action. A worker's `run` hands the call to main. */
export function registerAccountToolCall(
  actions: Pick<ActionRegistry, "register">,
  run: (call: AccountToolCall) => Promise<ActionResult>,
): void {
  actions.register({
    config: {
      name: ACCOUNT_TOOL_ACTION,
      type: "system",
      description:
        "Call a tool of the one connected account of a service, for code that knows the service and not the account. service is its connection kind. A tool that needs approval is refused: call the account's own action.",
      complexity: "simple",
      speed: "moderate",
      reliability: "high",
      sideEffects: "write",
      // Agents call the account's own tools.
      visibility: "explicit",
      // A tool's own arguments may carry a secret, which this action can't tell.
      secretArgs: ["args"],
    },
    inputSchema: z.toJSONSchema(accountToolCallSchema),
    async execute(args) {
      const parsed = accountToolCallSchema.safeParse(args);
      return parsed.success ? run(parsed.data) : failure("Invalid account tool call.");
    },
  });
}

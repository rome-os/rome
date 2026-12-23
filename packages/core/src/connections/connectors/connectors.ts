// Connectors: each account Rome is signed in to, with tools of its own. An
// account's tools are actions named `<prefix>:<tool>`, so a name says which
// account it reaches and no argument has to. Every call takes the one path
// here: find the connection, check its state and permission, claim the
// approval, call.
//
// Nothing here is kept: which accounts are connected, and how each stands, is
// read from the connection registry each time.

import { z } from "zod";
import type { SecretArgsConfig } from "../../apps/actions/engine.js";
import { hashArgs } from "../../apps/actions/replay.js";
import type {
  Action,
  ActionConfig,
  ActionRegistry,
  ActionResult,
  ActionSource,
  PreviewPayload,
} from "../../apps/actions/types.js";
import { validateActionArgs } from "../../apps/actions/validate-action-args.js";
import type { DrizzleTx } from "../../db/index.js";
import { createLogger } from "../../logger.js";
import { approvedSendId } from "../approved-send.js";
import { connectionRequiredError } from "../connection-required.js";
import { CredentialRejected } from "../errors.js";
import type { ConnectionRegistry } from "../registry.js";
import type { ServiceTool, ToolResult } from "../service.js";
import type { Connection, ConnectionDescriptor, ProfileRecord } from "../types.js";
import type { ConnectorNames } from "./names.js";

const log = createLogger("connectors");

/** How long a call may take when its tool does not say. A tool may read before
 *  it writes: two 30-second requests. */
export const CALL_TIMEOUT_MS = 65_000;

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
  /** The platform's own id for the account, or null when the service does not say. */
  accountId: string | null;
  tools: readonly ServiceTool[];
}

/** A call that names a service in place of an account's own tool. */
export const accountToolCallSchema = z.strictObject({
  /** The connection kind. */
  service: z.string().min(1),
  /** The platform's own id for the account the caller means. Absent, the one
   *  account that is connected. */
  account: z.string().min(1).optional(),
  tool: z.string().min(1),
  args: z.record(z.string(), z.unknown()),
});
type AccountToolCall = z.infer<typeof accountToolCallSchema>;

export interface ConnectorsDeps {
  registry: Pick<ConnectionRegistry, "all" | "getDescriptor">;
  names: Pick<ConnectorNames, "all">;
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
const actionNameOf = ({ prefix }: Connector, { name }: ServiceTool) =>
  `${prefix}:${name.replaceAll(":", "_")}`;

/** What the service and the account of a connection are called. */
function identityOf(descriptor: ConnectionDescriptor, profile: ProfileRecord) {
  const service = descriptor.label ?? descriptor.connectionKind;
  let account = service;
  try {
    const shown = descriptor.reviveProfile?.(profile);
    account = shown?.handle ?? shown?.email ?? shown?.displayName ?? service;
  } catch (error) {
    // One account's record must not cost the others their tools.
    log.warn("an account's profile does not read", { kind: descriptor.connectionKind, error });
  }
  return { service, account, accountId: descriptor.accountIdOf?.(profile) ?? null };
}

/** Gives a connection whose kind has a service the prefix of its account, in the
 *  transaction that saves the connection. */
export function nameConnector(
  names: Pick<ConnectorNames, "claim">,
  registry: Pick<ConnectionRegistry, "getDescriptor">,
  tx: DrizzleTx,
  { id, connectionKind }: Pick<Connection, "id" | "connectionKind">,
  profile: ProfileRecord = {},
): void {
  const descriptor = registry.getDescriptor(connectionKind);
  if (!descriptor?.service) return;
  names.claim(tx, id, { kind: connectionKind, ...identityOf(descriptor, profile) });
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
function ownArgs(args: Record<string, unknown>): Record<string, unknown> {
  const { __triggerPayload: _payload, ...own } = args;
  return own;
}

/** The approval card of a call. */
function cardOf(
  connector: Connector,
  tool: ServiceTool,
  given: Record<string, unknown>,
): PreviewPayload {
  const args = ownArgs(given);
  const valid = !validateActionArgs(tool.name, args, tool.inputSchema);
  return {
    kind: "generic",
    ...(valid && tool.rome?.approval
      ? tool.rome.approval.card(args, connector.account)
      : {
          title: `${connector.service}: ${tool.name}`,
          summary: "Invalid; nothing will happen.",
        }),
  };
}

export class Connectors implements ActionSource {
  constructor(private readonly deps: ConnectorsDeps) {}

  /** Each connected account that has tools. A broken one keeps them, and each
   *  says how to fix it. */
  accounts(): Connector[] {
    const { registry, names } = this.deps;
    const prefixes = names.all();
    return registry.all().flatMap((connection) => {
      const descriptor = registry.getDescriptor(connection.connectionKind);
      const prefix = prefixes.get(connection.id);
      if (!descriptor?.service || !prefix || connection.state() === null) return [];
      return [
        {
          connectionId: connection.id,
          kind: connection.connectionKind,
          prefix,
          ...identityOf(descriptor, connection.account.profile),
          tools: descriptor.service.tools(connection.account),
        },
      ];
    });
  }

  of(connectionId: string): Connector | undefined {
    return this.accounts().find((connector) => connector.connectionId === connectionId);
  }

  list(): Action[] {
    return this.accounts().flatMap((connector) =>
      connector.tools.map((tool) => this.#actionOf(connector, tool)),
    );
  }

  get(name: string): Action | undefined {
    const found = this.#find(name);
    return found && this.#actionOf(found.connector, found.tool);
  }

  /** The connector whose tool action `name` is. */
  ofAction(name: string): Connector | undefined {
    return this.#find(name)?.connector;
  }

  /** How long a caller waits for action `name`. */
  callMs(name: string): number {
    return this.#find(name)?.tool.rome?.timeoutMs ?? CALL_TIMEOUT_MS;
  }

  #find(name: string) {
    for (const connector of this.accounts()) {
      const tool = connector.tools.find((each) => actionNameOf(connector, each) === name);
      if (tool) return { connector, tool };
    }
    return undefined;
  }

  /** Runs a tool of a connected account of `service`, for code that knows the
   *  service it needs and not the account's prefix. */
  async callOf({ service, account, tool: name, args }: AccountToolCall): Promise<ActionResult> {
    const connected = this.accounts().filter(({ kind }) => kind === service);
    const label = this.deps.registry.getDescriptor(service)?.label ?? service;
    if (connected.length === 0)
      return failure(
        connectionRequiredError(`${service}_not_connected`, {
          kind: service,
          service: label,
          state: "not_connected",
          connect: "connect_service",
        }),
      );
    const meant = account ? connected.filter(({ accountId }) => accountId === account) : connected;
    if (meant.length === 0)
      return failure(
        `${label} is connected to ${connected.map((each) => each.account).join(", ")}, not ${account}.`,
      );
    if (meant.length > 1)
      return failure(
        `More than one ${label} account is connected. Call the tool of the one you mean: ${meant
          .map((each) => `${each.prefix}:${name} (${each.account})`)
          .join(", ")}.`,
      );
    const [connector] = meant;
    const tool = connector.tools.find((each) => each.name === name);
    if (!tool) return failure(`${label} has no tool "${name}".`);
    // Its approval names the action the guardian saw, which is the account's own.
    if (tool.rome?.approval)
      return failure(
        `${name} needs the guardian's approval. Call ${actionNameOf(connector, tool)}.`,
      );
    return this.#call(connector, tool, args);
  }

  /** Runs a tool of one connection for Rome's own code that reads the outcome
   *  itself. Fails with `CredentialRejected` or `NoAnswer`. */
  async callTool(
    connectionId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const callTool = this.deps.registry.all().find(({ id }) => id === connectionId)?.act?.callTool;
    if (!callTool) throw new Error(`Connection ${connectionId} can't be called now.`);
    return callTool(name, args);
  }

  #actionOf(connector: Connector, tool: ServiceTool): Action {
    const { approval, secretArgs } = tool.rome ?? {};
    const config: ActionConfig & SecretArgsConfig = {
      name: actionNameOf(connector, tool),
      type: "system",
      description:
        `[${named(connector, (service, account) => `${service}, ${account}`)}] ${tool.description ?? ""}`.trim(),
      complexity: "simple",
      speed: "moderate",
      reliability: "high",
      sideEffects: tool.annotations?.readOnlyHint ? "read-only" : "write",
      ...(approval ? { requiresApproval: true } : {}),
      ...(secretArgs ? { secretArgs } : {}),
    };
    return {
      config,
      inputSchema: tool.inputSchema,
      ...(approval
        ? { preview: (args: Record<string, unknown>) => cardOf(connector, tool, args) }
        : {}),
      execute: (args) => this.#call(connector, tool, args),
    };
  }

  async #call(
    connector: Connector,
    tool: ServiceTool,
    given: Record<string, unknown>,
  ): Promise<ActionResult> {
    const { kind, service, connectionId } = connector;
    const args = ownArgs(given);
    const name = actionNameOf(connector, tool);
    const { permission, approval } = tool.rome ?? {};
    const untouched = approval?.untouched;
    const refuse = (error: string) => failure([error, untouched].filter(Boolean).join(" "));
    const required = (
      code: string,
      state: "not_connected" | "broken" | "missing_scope",
      detail?: string,
    ) =>
      failure(
        connectionRequiredError(
          `${kind}_${code}`,
          {
            kind,
            service: named(connector, (what, account) => `${what} (${account})`),
            state,
            connect: state === "not_connected" ? "connect_service" : "settings",
          },
          [detail, untouched].filter(Boolean).join(" "),
        ),
      );
    /** The account's live handle, or why there is none. */
    const reach = () => {
      const connection = this.deps.registry.all().find(({ id }) => id === connectionId);
      if (!connection || connection.state() === null)
        return { refusal: required("not_connected", "not_connected") };
      const callTool = connection.act?.callTool;
      return callTool
        ? { connection, callTool }
        : { refusal: required("connection_broken", "broken") };
    };

    const found = reach();
    if (found.refusal) return found.refusal;
    const { scopes } = found.connection.account.profile;
    if (permission && !(Array.isArray(scopes) && permission.granted(scopes)))
      return required("permission_missing", "missing_scope", permission.detail);
    if (approval) {
      // The service words what is wrong with a call. One that waits for approval
      // is checked here, before the approval is spent.
      const invalid = validateActionArgs(name, args, tool.inputSchema);
      if (invalid) return refuse(invalid);
      const approvalId = approvedSendId();
      // The approval keeps a routine's payload with the arguments it covers.
      if (!approvalId || !(await this.deps.claimApproval(approvalId, name, hashArgs(given))))
        return refuse("This exact call has no unused guardian approval.");
    }
    // Read again: a renewal while the approval was claimed replaces the handle.
    const live = reach();
    if (live.refusal) return live.refusal;
    try {
      return actionResultOf(await live.callTool(tool.name, args));
    } catch (error) {
      log.warn("tool call failed", { action: name, error });
      // Refused before it ran. The connection renews its sign-in now, or breaks.
      if (error instanceof CredentialRejected)
        return refuse(
          `${service} refused its sign-in, so ${name} did not run. Rome is renewing it: call it once more.`,
        );
      // `NoAnswer`, or a fault in Rome while the call was out.
      return failure(
        `${service} did not answer ${name}.${
          tool.annotations?.readOnlyHint ? "" : " Its outcome is unknown: check before retrying."
        }`,
      );
    }
  }
}

/** Offers `callOf` as an action. The one entry beside an account's own tools:
 *  the connector proxy and apps know a service and not an account, and it
 *  joins the same path. It goes when they call the account's tools
 *  themselves, in milestone 5 of rome-os/rome#4034. A worker's `run` hands the
 *  call to main. */
export function registerAccountToolCall(
  actions: Pick<ActionRegistry, "register">,
  run: (call: AccountToolCall) => Promise<ActionResult>,
): void {
  const config: ActionConfig & SecretArgsConfig = {
    name: ACCOUNT_TOOL_ACTION,
    type: "system",
    description:
      "Call a tool of the one connected account of a service, for code that knows the service and not the account. service is its connection kind, and account the platform's own id for the account, when you know it. A tool that needs approval is refused: call the account's own action.",
    complexity: "simple",
    speed: "moderate",
    reliability: "high",
    sideEffects: "write",
    // Agents call the account's own tools.
    visibility: "explicit",
    // A tool's own arguments may carry a secret, which this action can't tell.
    secretArgs: ["args"],
  };
  actions.register({
    config,
    inputSchema: z.toJSONSchema(accountToolCallSchema),
    async execute(args) {
      const parsed = accountToolCallSchema.safeParse(args);
      return parsed.success ? run(parsed.data) : failure("Invalid account tool call.");
    },
  });
}

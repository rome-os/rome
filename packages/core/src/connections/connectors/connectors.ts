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
import { accountOf } from "../connection.js";
import { connectionRequiredError } from "../connection-required.js";
import { CredentialRejected } from "../errors.js";
import { domainOf, platformOf } from "../platform.js";
import type { ConnectionRegistry } from "../registry.js";
import type { ServiceTool, ToolResult } from "../service.js";
import type { Connection, ConnectionDescriptor, ProfileRecord } from "../types.js";
import { type ConnectorNames, serviceSlug } from "./names.js";

const log = createLogger("connectors");

/** How long a call may take when its tool does not say. A tool may read before
 *  it writes: two 30-second requests. */
export const CALL_TIMEOUT_MS = 65_000;
/** The most a tool that needs no approval may ask for: how long a worker waits
 *  for a call by service, before it knows which tool that reaches. */
export const LONGEST_CALL_MS = 120_000;

export const ACCOUNT_TOOL_ACTION = "system:call_account_tool";

/** One account Rome is signed in to, as those above it know it. */
export interface Connector {
  connectionId: string;
  kind: string;
  /** Where the account lives. Several kinds may reach accounts of one platform. */
  platform: string;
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
  /** The platform, such as `github`, whichever kind of connection reaches it. */
  service: z.string().min(1),
  /** The account the caller means: the platform's own id for it, or the address
   *  it is shown by. Absent, the one account that is connected. */
  account: z.string().optional(),
  /** Only for calls saved before tools had their account's name, and goes with
   *  them: Rome's id for the connection. A connection made later has another. */
  connection: z.string().optional(),
  tool: z.string().min(1),
  args: z.record(z.string(), z.unknown()),
});
type AccountToolCall = z.infer<typeof accountToolCallSchema>;

export interface ConnectorsDeps {
  registry: Pick<ConnectionRegistry, "all" | "getDescriptor" | "registeredKinds">;
  names: Pick<ConnectorNames, "all" | "platformOf">;
  /** Spends an approval on one exact call. False when it covers no such call or is spent. */
  claimApproval(approvalId: string, action: string, argsHash: string): Promise<boolean>;
  /** Whether the agent tool `connect_service` connects accounts of the kind. */
  offersCard(kind: string): boolean;
}

/** A call Rome refused before it asked the service. `message` says why and what
 *  to do about it. */
export class CallRefused extends Error {
  constructor(
    readonly reason:
      | "not_connected"
      | "broken"
      | "missing_scope"
      | "unknown_tool"
      | "needs_approval"
      | "invalid_input",
    message: string,
  ) {
    super(message);
    this.name = "CallRefused";
  }
}

/** The code an error starts with, such as `gmail_not_connected`. */
const codeOf = (label: string, what: string) =>
  `${serviceSlug(label).replaceAll("-", "_")}_${what}`;

/** The account with its service, said once when the service names no account. */
const named = (
  { service, account }: Connector,
  join: (service: string, account: string) => string,
) => (account.startsWith(service) ? account : join(service, account));

/** The action of one tool. A server may put a colon in a tool's name, which
 *  an action's name keeps for its prefix. */
const actionNameOf = ({ prefix }: Connector, { name }: Pick<ServiceTool, "name">) =>
  `${prefix}:${name.replaceAll(":", "_")}`;

/** The tools that are actions. One that only apps call is no action: agents and
 *  routines never see it, and the App SDK reaches it through `callTool`. */
const actedOn = ({ tools }: Connector) => tools.filter((tool) => !tool.rome?.appAccess);

/** What the service and the account of a connection are called. */
function identityOf(descriptor: ConnectionDescriptor, profile: ProfileRecord) {
  const service = descriptor.label ?? descriptor.connectionKind;
  let account = service;
  try {
    const shown = descriptor.reviveProfile?.(profile);
    account =
      shown?.[descriptor.mentionedBy ?? "handle"] ??
      shown?.handle ??
      shown?.email ??
      shown?.displayName ??
      service;
  } catch (error) {
    // One account's record must not cost the others their tools.
    log.warn("an account's profile does not read", { kind: descriptor.connectionKind, error });
  }
  const reached = accountOf(descriptor, profile);
  return {
    service,
    account,
    platform: reached?.platform ?? platformOf(descriptor.connectionKind, domainOf(profile)),
    accountId: reached?.accountId ?? null,
  };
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
  names.claim(tx, id, identityOf(descriptor, profile));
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

  /** The connector of a connection with tools an agent may call. */
  ofAgents(connectionId: string): Connector | undefined {
    const connector = this.of(connectionId);
    return connector && actedOn(connector).length > 0 ? connector : undefined;
  }

  /** The accounts of a platform a caller may mean: the one that `account` names by
   *  its id or its address, the one that `connection` reaches, or every one. */
  meant({
    service,
    account,
    connection,
  }: Pick<AccountToolCall, "service" | "account" | "connection">): Connector[] {
    return this.accounts().filter(
      (each) =>
        each.platform === service &&
        (connection === undefined || each.connectionId === connection) &&
        (account === undefined ||
          each.accountId === account ||
          each.account.toLowerCase() === account.toLowerCase()),
    );
  }

  actionName(connector: Connector, tool: string): string {
    return actionNameOf(connector, { name: tool });
  }

  list(): Action[] {
    return this.accounts().flatMap((connector) =>
      actedOn(connector).map((tool) => this.#actionOf(connector, tool)),
    );
  }

  get(name: string): Action | undefined {
    const found = this.#find(name);
    return found ? this.#actionOf(found.connector, found.tool) : this.#disconnected(name);
  }

  /** What stands for the tools of an account that is no longer connected, for a
   *  routine or an app that still names one. No agent is offered it: it has no
   *  `inputSchema`. */
  #disconnected(name: string): Action | undefined {
    const [prefix] = name.split(":");
    if (this.accounts().some((each) => each.prefix === prefix)) return undefined;
    const platform = this.deps.names.platformOf(prefix);
    if (!platform) return undefined;
    return {
      config: {
        name,
        type: "system",
        description: "A tool of an account that is not connected.",
        complexity: "simple",
        speed: "fast",
        reliability: "high",
        sideEffects: "write",
      },
      execute: async () =>
        failure(
          this.#notConnected(platform, `The account that ${prefix} stands for was disconnected.`),
        ),
    };
  }

  /** Says that no account of `platform` is connected, and what connects one. */
  #notConnected(platform: string, detail?: string): string {
    const kind = this.#kindOf(platform);
    const service = this.#labelOf(kind) ?? platform;
    return connectionRequiredError(
      codeOf(service, "not_connected"),
      { kind, service, state: "not_connected", connect: this.#connects(kind) },
      detail,
    );
  }

  #labelOf(kind: string): string | undefined {
    return this.deps.registry.getDescriptor(kind)?.label;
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
      const tool = actedOn(connector).find((each) => actionNameOf(connector, each) === name);
      if (tool) return { connector, tool };
    }
    return undefined;
  }

  /** Runs a tool of a connected account of `service`, for code that knows the
   *  service it needs and not the account's prefix. */
  async callOf(call: AccountToolCall): Promise<ActionResult> {
    const { service, account, connection, tool: name, args } = call;
    const connected = this.meant({ service });
    if (connected.length === 0) return failure(this.#notConnected(service));
    const label = this.#labelOf(this.#kindOf(service)) ?? service;
    const meant = this.meant(call);
    if (meant.length === 0 && connection !== undefined)
      return failure(
        `The ${label} account this call was saved for is no longer connected. Save it again with the tool of the account it should use: ${connected
          .map((each) => `${each.prefix}:${name} (${each.account})`)
          .join(", ")}.`,
      );
    if (meant.length === 0)
      return failure(
        `${label} is connected to ${connected.map((each) => each.account).join(", ")}, not "${account}". Leave that out to call the one that is connected.`,
      );
    if (meant.length > 1)
      return failure(
        `More than one ${label} account is connected. Call the tool of the one you mean: ${meant
          .map((each) => `${each.prefix}:${name} (${each.account})`)
          .join(", ")}.`,
      );
    const [connector] = meant;
    const tool = actedOn(connector).find((each) => each.name === name);
    if (!tool) return failure(`${label} has no tool "${name}".`);
    // Its approval names the action the guardian saw, which is the account's own.
    if (tool.rome?.approval)
      return failure(
        `${name} needs the guardian's approval. Call ${actionNameOf(connector, tool)}.`,
      );
    return this.#call(connector, tool, args);
  }

  /** The kind to connect for tools on `platform`. */
  #kindOf(platform: string): string {
    const { registry } = this.deps;
    const kinds = registry.registeredKinds();
    return (
      kinds.find(
        (kind) => platformOf(kind) === platform && registry.getDescriptor(kind)?.service,
      ) ?? platform
    );
  }

  /** What connects a kind that is not connected. */
  #connects(kind: string) {
    return this.deps.offersCard(kind) ? "connect_service" : "settings";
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

  /** Runs a tool of one account for Rome's own code, which reads the outcome
   *  itself. Rejects with {@link CallRefused}, `CredentialRejected` or `NoAnswer`,
   *  or with the reason of the `signal` that stopped it. A sent write goes on. */
  async callTool(
    connectionId: string,
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    const connector = this.of(connectionId);
    if (!connector) throw new CallRefused("not_connected", "This account is not connected.");
    const tool = connector.tools.find((each) => each.name === name);
    if (!tool) throw new CallRefused("unknown_tool", `${connector.service} has no tool "${name}".`);
    if (tool.rome?.approval)
      throw new CallRefused("needs_approval", `${name} needs the guardian's approval.`);
    return this.#run(connector, tool, args, signal);
  }

  /** {@link #run}, with its outcome as an agent reads it. */
  async #call(
    connector: Connector,
    tool: ServiceTool,
    given: Record<string, unknown>,
  ): Promise<ActionResult> {
    const { service } = connector;
    const name = actionNameOf(connector, tool);
    const untouched = tool.rome?.approval?.untouched;
    try {
      return actionResultOf(await this.#run(connector, tool, given));
    } catch (error) {
      if (error instanceof CallRefused) return failure(error.message);
      log.warn("tool call failed", { action: name, error });
      // Refused before it ran. The connection renews its sign-in now, or breaks.
      if (error instanceof CredentialRejected)
        return failure(
          [
            `${service} refused its sign-in, so ${name} did not run. Call it once more: Rome renews the sign-in when it can, and otherwise the next error says how to reconnect.`,
            untouched,
          ]
            .filter(Boolean)
            .join(" "),
        );
      // `NoAnswer`, or a fault in Rome while the call was out.
      return failure(
        `${service} did not answer ${name}.${
          tool.annotations?.readOnlyHint ? "" : " Its outcome is unknown: check before retrying."
        }`,
      );
    }
  }

  /** The one way to a service: finds the live account, checks its state, the
   *  permission and the approval, then calls. */
  async #run(
    connector: Connector,
    tool: ServiceTool,
    given: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    const { kind, service, connectionId } = connector;
    const args = ownArgs(given);
    const name = actionNameOf(connector, tool);
    const { permission, approval } = tool.rome ?? {};
    const refused = (reason: CallRefused["reason"], ...why: (string | undefined)[]) =>
      new CallRefused(reason, [...why, approval?.untouched].filter(Boolean).join(" "));
    const required = (
      code: string,
      state: "not_connected" | "broken" | "missing_scope",
      detail?: string,
    ) =>
      refused(
        state,
        connectionRequiredError(codeOf(service, code), {
          kind,
          service: named(connector, (what, account) => `${what} (${account})`),
          state,
          connect: state === "not_connected" ? this.#connects(kind) : "settings",
        }),
        detail,
      );
    /** The account's live handle. */
    const reach = () => {
      const connection = this.deps.registry.all().find(({ id }) => id === connectionId);
      if (!connection || connection.state() === null)
        throw required("not_connected", "not_connected");
      const callTool = connection.act?.callTool;
      if (!callTool) throw required("connection_broken", "broken");
      return { callTool, scopes: connection.account.profile.scopes };
    };

    const { scopes } = reach();
    if (permission && !(Array.isArray(scopes) && permission.granted(scopes)))
      throw required("permission_missing", "missing_scope", permission.detail);
    if (approval) {
      // The service words what is wrong with a call. One that waits for approval
      // is checked here, before the approval is spent.
      const invalid = validateActionArgs(name, args, tool.inputSchema);
      if (invalid) throw refused("invalid_input", invalid);
      const approvalId = approvedSendId();
      // The approval keeps a routine's payload with the arguments it covers.
      if (!approvalId || !(await this.deps.claimApproval(approvalId, name, hashArgs(given))))
        throw refused("needs_approval", "This exact call has no unused guardian approval.");
    }
    // Read again: a renewal while the approval was claimed replaces the handle.
    return reach().callTool(tool.name, args, signal);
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
      "Call a tool of the one connected account of a service, for code that knows the service and not the account. service is its platform, such as github, and account the platform's own id or the address of the account, when you know it. A tool that needs approval is refused: call the account's own action.",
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
      const parsed = accountToolCallSchema.safeParse(ownArgs(args));
      return parsed.success ? run(parsed.data) : failure("Invalid account tool call.");
    },
  });
}

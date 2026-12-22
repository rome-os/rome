// How Rome calls a service's tools. Each service declares its tools in its own
// folder, and every call takes the one path here: find the connection, check
// its state and permission, check the arguments, claim the approval, call, and
// word the failure. Vocabulary: docs/design/connections.md.

import type { z } from "zod";
import { hashArgs } from "../apps/actions/replay.js";
import type { ActionRegistry, ActionResult, PreviewPayload } from "../apps/actions/types.js";
import { approvedSendId } from "./approved-send.js";
import { connectionRequiredError } from "./connection-required.js";
import type { ConnectionRegistry } from "./registry.js";
import type { Connection } from "./types.js";

/** A service as its tools' errors name it. */
export interface ToolService {
  kind: string;
  /** Another kind that reaches the same account, as GitHub by repository does. */
  alsoKind?: string;
  /** Its name as Settings shows it. */
  label: string;
  /** Leads its error codes, such as `gmail` in `gmail_not_connected`. */
  code: string;
  /** The error when it is not connected. */
  notConnected: string;
  /** The error when more than one account is connected. */
  ambiguous: string;
}

export type Parsed<Input> = { ok: true; input: Input } | { ok: false; error: string };

/**
 * One tool of a service. `name`, `description`, `inputSchema` and `annotations`
 * mean what they mean in an MCP tool. The rest is Rome's own.
 */
export interface ConnectionTool<Input = unknown> {
  service: ToolService;
  /** The action it is called as, such as `core:gmail_read`. */
  name: string;
  description: string;
  /** May accept more than `parse` does, so that a call without a connection
   *  hears about the connection first. */
  inputSchema: Record<string, unknown>;
  annotations: { readOnlyHint: boolean };
  /** `explicit` keeps it out of what agents are offered by default. */
  visibility?: "explicit";
  /** Arguments that may carry a secret: no execution record keeps them. */
  secretArgs?: readonly string[];
  /** What the connection's Act handle calls it. */
  operation: string;
  parse(args: unknown): Parsed<Input>;
  /** Fits a parsed call to the connected account, such as the store its token opens, or refuses it. */
  forAccount?(input: Input, profile: Record<string, unknown> | undefined): Parsed<Input>;
  /** The permission it needs. Absent, a working connection is enough. */
  permission?: {
    granted(scopes: readonly unknown[]): boolean;
    /** The error code when it is missing. */
    code: string;
    detail?: string;
  };
  /** Present, every call needs the guardian's approval of its exact arguments. */
  approval?: ToolApproval<Input>;
  /** For a tool without approval that takes the `connectionId` it read from: the
   *  error when that is not the one connected. */
  connectionChanged?: string;
  reply(result: unknown, input: Input): ActionResult;
  /** The error when the call threw, which may be after the service acted on it. */
  failed(error: unknown, input: Input): string;
}

export interface ToolApproval<Input> {
  /** What one approval covers, such as `Gmail message`. */
  subject: string;
  /** The error when no connection has the `connectionId` the arguments name. */
  connectionChanged: string;
  /** Ends every error given before the service was called, such as `Nothing was sent.` */
  untouched: string;
  card(input: Input): {
    title: string;
    summary: string;
    fields: { label: string; value: string }[];
  };
  invalidCard: { title: string; summary: string };
}

export interface ConnectionToolOptions {
  /** In a worker: hands the call to main, which alone holds the connections. */
  forward?: (
    action: string,
    args: Record<string, unknown>,
    approvalId?: string,
  ) => Promise<ActionResult>;
  /** In main: spends an approval on one exact call. False when it covers no such call or is spent. */
  claimApproval?: (approvalId: string, action: string, argsHash: string) => Promise<boolean>;
}

type Connections = Pick<ConnectionRegistry, "find" | "grantOf">;
type Target = { status: "ok"; connection: Connection } | { status: "error"; error: string };

/** A parse whose refusal is one fixed sentence. */
export function parseWith<Input>(schema: z.ZodType<Input>, error: string) {
  return (args: unknown): Parsed<Input> => {
    const parsed = schema.safeParse(args);
    return parsed.success ? { ok: true, input: parsed.data } : { ok: false, error };
  };
}

const failure = (error: string) => ({ status: "error" as const, error });

function broken({ service, approval }: ConnectionTool): string {
  return connectionRequiredError(
    `${service.code}_connection_broken`,
    { kind: service.kind, service: service.label, state: "broken", connect: "settings" },
    approval?.untouched,
  );
}

async function missingPermission(
  { service, permission, approval }: ConnectionTool,
  connections: Connections,
  connectionId: string,
): Promise<string | null> {
  if (!permission) return null;
  const scopes = (await connections.grantOf(connectionId))?.profile?.scopes;
  if (Array.isArray(scopes) && permission.granted(scopes)) return null;
  // A connect card would find the connection working and connect nothing.
  return connectionRequiredError(
    permission.code,
    { kind: service.kind, service: service.label, state: "missing_scope", connect: "settings" },
    [permission.detail, approval?.untouched].filter(Boolean).join(" "),
  );
}

function connectionsOf(service: ToolService, connections: Connections): Connection[] {
  const kinds = service.alsoKind ? [service.kind, service.alsoKind] : [service.kind];
  return kinds.flatMap((kind) => [...connections.find(kind)]);
}

/** The one connected account of the tool's service. */
async function connected(tool: ConnectionTool, connections: Connections): Promise<Target> {
  const { service } = tool;
  const found = connectionsOf(service, connections).filter((entry) => entry.state() !== null);
  if (found.length === 0) return failure(service.notConnected);
  if (found.length !== 1) return failure(service.ambiguous);
  // A grant that never had the permission reads as such, even when broken.
  const missing = await missingPermission(tool, connections, found[0].id);
  if (missing) return failure(missing);
  if (!found[0].act) return failure(broken(tool));
  return { status: "ok", connection: found[0] };
}

/** The connection an approved call names, whatever else is connected by now. */
async function approvedFor(
  tool: ConnectionTool,
  approval: ToolApproval<unknown>,
  connections: Connections,
  connectionId: string | undefined,
): Promise<Target> {
  const found = connectionsOf(tool.service, connections).find((entry) => entry.id === connectionId);
  if (!found) return failure(`${approval.connectionChanged} ${approval.untouched}`);
  if (!found.act) return failure(broken(tool));
  const missing = await missingPermission(tool, connections, found.id);
  if (missing) return failure(missing);
  return { status: "ok", connection: found };
}

/** The connection a call names in its arguments, when the tool takes one. */
function namedConnection(input: unknown): string | undefined {
  return (input as { connectionId?: string }).connectionId;
}

/** A call's own arguments, without the payload a routine adds to every fire. */
function ownArgs(args: unknown): Record<string, unknown> {
  const { __triggerPayload: _payload, ...own } = (args ?? {}) as Record<string, unknown>;
  return own;
}

async function call(
  tool: ConnectionTool,
  connections: Connections | undefined,
  { forward, claimApproval }: ConnectionToolOptions,
  args: Record<string, unknown>,
): Promise<ActionResult> {
  const { service, approval } = tool;
  const approvalId = approval ? approvedSendId() : undefined;
  if (forward) return forward(tool.name, args, approvalId);
  if (!connections) return failure(`${service.label} service unavailable.`);

  let target: Target;
  let parsed: Parsed<unknown>;
  if (approval) {
    parsed = tool.parse(ownArgs(args));
    if (!parsed.ok) return failure(`${parsed.error} ${approval.untouched}`);
    target = await approvedFor(tool, approval, connections, namedConnection(parsed.input));
    if (target.status === "error") return target;
    if (
      !approvalId ||
      !(await claimApproval?.(
        approvalId,
        tool.name,
        // The approval keeps a routine's payload with the arguments it covers.
        hashArgs({
          ...(parsed.input as Record<string, unknown>),
          ...("__triggerPayload" in args ? { __triggerPayload: args.__triggerPayload } : {}),
        }),
      ))
    )
      return failure(
        `This exact ${approval.subject} has no unused guardian approval. ${approval.untouched}`,
      );
  } else {
    target = await connected(tool, connections);
    if (target.status === "error") return target;
    parsed = tool.parse(ownArgs(args));
    if (!parsed.ok) return failure(parsed.error);
    if (tool.connectionChanged && namedConnection(parsed.input) !== target.connection.id)
      return failure(tool.connectionChanged);
    if (tool.forAccount) {
      const profile = (await connections.grantOf(target.connection.id))?.profile;
      parsed = tool.forAccount(parsed.input, profile);
      if (!parsed.ok) return failure(parsed.error);
    }
  }

  const { connection } = target;
  try {
    // Read here, not when the connection was checked: a credential renewal while
    // the approval was claimed replaces the handle, and the old one is dead.
    const { act } = connection;
    if (!act) throw new Error(`${service.label} stopped working before the call.`);
    const reply = tool.reply(
      await act.invoke({ operation: tool.operation, input: parsed.input }),
      parsed.input,
    );
    if (reply.status !== "ok") return reply;
    return { status: "ok", data: { ...(reply.data as object), connectionId: connection.id } };
  } catch (error) {
    return failure(tool.failed(error, parsed.input));
  }
}

/** Calls a tool that needs no approval from inside Connections, in main. */
export const callConnectionTool = (
  tool: ConnectionTool,
  connections: Connections,
  args: Record<string, unknown>,
): Promise<ActionResult> => call(tool, connections, {}, args);

/** Offer each tool as a core action, its approval card included. */
export function registerConnectionTools(
  actions: Pick<ActionRegistry, "register">,
  tools: readonly ConnectionTool[],
  connections: Connections | undefined,
  options: ConnectionToolOptions = {},
): void {
  for (const tool of tools) {
    const { approval } = tool;
    actions.register({
      config: {
        name: tool.name,
        type: "system",
        description: tool.description,
        complexity: "simple",
        speed: "moderate",
        reliability: "high",
        sideEffects: tool.annotations.readOnlyHint ? "read-only" : "write",
        ...(approval ? { requiresApproval: true } : {}),
        ...(tool.visibility ? { visibility: tool.visibility } : {}),
        ...(tool.secretArgs ? { secretArgs: tool.secretArgs } : {}),
      },
      inputSchema: tool.inputSchema,
      ...(approval
        ? {
            preview(args: unknown): PreviewPayload {
              const parsed = tool.parse(ownArgs(args));
              return {
                kind: "generic",
                ...(parsed.ok ? approval.card(parsed.input) : approval.invalidCard),
              };
            },
          }
        : {}),
      execute: (args) => call(tool, connections, options, args as Record<string, unknown>),
    });
  }
}

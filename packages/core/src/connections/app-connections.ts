import { randomUUID } from "node:crypto";
import { ProviderOperationError } from "./errors.js";
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import type {
  AppConnectionDescription,
  AppConnectionErrorBody,
  AppConnectionInvokeResult,
  AppConnectionOperation,
  AppConnectionOperationsPage,
  AppConnectionPage,
  AppConnectionsCapability,
} from "@rome-os/app-runtime";
import { AppConnectionError } from "@rome-os/app-runtime";
import { createLogger } from "../logger.js";
import type { ApprovalsRepository } from "../apps/repositories/approvals.js";
import type { AppConnectionsContextFactory } from "../apps/app-connections-port.js";
import type { GrantValue } from "./grant.js";
import type { ToolFailure } from "./built-in-tool.js";
import { NotRun, type RomeConnectors } from "./connectors/connectors.js";
import { serviceIdOf } from "./signed-in-accounts.js";
import type { ConnectionRegistry } from "./registry.js";
import { NoAnswer, type ToolResult } from "./service.js";
import type { Connection, OperationDescriptor, ProfileDisplay } from "./types.js";

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 50;
const MAX_INPUT_BYTES = 64 * 1024;
const MAX_OUTPUT_BYTES = 1024 * 1024;

export type AppConnectionBrokerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: AppConnectionErrorBody };

export interface AppConnectionBrokerPort {
  list(
    appId: string,
    input?: { cursor?: string; limit?: number },
  ): Promise<AppConnectionBrokerResult<AppConnectionPage>>;
  describe(
    appId: string,
    input: { connectionId: string; identity: string },
  ): Promise<AppConnectionBrokerResult<AppConnectionDescription>>;
  operations(
    appId: string,
    input: { connectionId: string; identity: string; cursor?: string; limit?: number },
  ): Promise<AppConnectionBrokerResult<AppConnectionOperationsPage>>;
  invoke(
    appId: string,
    input: {
      connectionId: string;
      identity: string;
      operation: string;
      input?: unknown;
      requestId?: string;
    },
  ): Promise<AppConnectionBrokerResult<AppConnectionInvokeResult>>;
}

function failure(
  code: AppConnectionErrorBody["code"],
  message: string,
  retryable = false,
  reason?: string,
): AppConnectionBrokerResult<never> {
  return { ok: false, error: { code, message, retryable, ...(reason ? { reason } : {}) } };
}

/** The connection actions that asked for approval before every App could use
 *  every connection. Neither is registered any more. */
const LEGACY_APPROVAL_ACTIONS = new Set([
  "core:app_connection_write",
  "core:app_connection_read_with_approval",
]);

/**
 * Turns down connection approvals still pending from before calls ran without
 * approval: their actions no longer exist. Answers how many it turned down.
 */
export async function retireConnectionApprovals(
  approvals: Pick<ApprovalsRepository, "findPending" | "resolvePending">,
): Promise<number> {
  let retired = 0;
  for (const approval of await approvals.findPending()) {
    const actionName = (approval.payload as { actionName?: unknown } | null)?.actionName;
    if (approval.type !== "action_execution" || !LEGACY_APPROVAL_ACTIONS.has(actionName as string))
      continue;
    const resolved = await approvals.resolvePending(approval.id, "reject", "system");
    if (resolved.outcome === "resolved") retired += 1;
  }
  return retired;
}

function appInactive(): AppConnectionBrokerResult<never> {
  return failure("capability_unavailable", "The App is not installed and enabled.");
}

function expose<T>(result: AppConnectionBrokerResult<T>): T {
  if (!result.ok) throw new AppConnectionError(result.error);
  return result.value;
}

export class BoundAppConnections implements AppConnectionsCapability {
  constructor(
    private readonly appId: string,
    private readonly broker: AppConnectionBrokerPort,
  ) {}

  async list(input?: { cursor?: string; limit?: number }): Promise<AppConnectionPage> {
    return expose(await this.broker.list(this.appId, input));
  }

  async describe(input: {
    connectionId: string;
    identity: string;
  }): Promise<AppConnectionDescription> {
    return expose(await this.broker.describe(this.appId, input));
  }

  async operations(input: {
    connectionId: string;
    identity: string;
    cursor?: string;
    limit?: number;
  }): Promise<AppConnectionOperationsPage> {
    return expose(await this.broker.operations(this.appId, input));
  }

  async invoke<T = unknown>(input: {
    connectionId: string;
    identity: string;
    operation: string;
    input?: unknown;
    requestId?: string;
  }): Promise<AppConnectionInvokeResult<T>> {
    return expose(await this.broker.invoke(this.appId, input)) as AppConnectionInvokeResult<T>;
  }
}

/** Every installed App may use every connection, through the operations each
 *  connection kind opens to Apps (`appAccess`). */
export class AppConnectionBroker implements AppConnectionBrokerPort, AppConnectionsContextFactory {
  private readonly ajv = new Ajv2020({ allErrors: true, strict: false });
  private readonly validators = new WeakMap<Record<string, unknown>, ValidateFunction>();
  private readonly isAppActive: (appId: string) => boolean;
  private readonly connectors: Pick<RomeConnectors, "callToolOn"> | undefined;
  private readonly log = createLogger("app-connections");

  constructor(
    private readonly registry: ConnectionRegistry,
    options: {
      /** Whether the App is still installed and enabled. A context an App kept
       *  after it was disabled or removed must not reach a connection. */
      isAppActive?: (appId: string) => boolean;
      /** Runs the tools of a kind that has a service. */
      connectors?: Pick<RomeConnectors, "callToolOn">;
    } = {},
  ) {
    this.connectors = options.connectors;
    this.isAppActive = options.isAppActive ?? (() => true);
  }

  private refusal(appId: string): AppConnectionBrokerResult<never> | undefined {
    if (!this.isAppActive(appId)) return appInactive();
    return undefined;
  }

  forApp(appId: string): AppConnectionsCapability {
    return new BoundAppConnections(appId, this);
  }

  async list(
    appId: string,
    input: { cursor?: string; limit?: number } = {},
  ): Promise<AppConnectionBrokerResult<AppConnectionPage>> {
    const refused = this.refusal(appId);
    if (refused) return refused;
    const page = parsePage(input);
    if (!page.ok) return page;
    const usable = this.registry
      .all()
      .filter((connection) => connection.id > page.value.after)
      .flatMap((connection) => {
        const identity = this.registry.getDescriptor(connection.connectionKind)?.grant;
        return identity && this.supportedOperations(connection, identity).ok
          ? [summary(connection, identity)]
          : [];
      })
      .sort((a, b) => compareStrings(a.connectionId, b.connectionId));
    const selected = usable.slice(0, page.value.limit);
    return {
      ok: true,
      value: {
        connections: selected,
        ...(usable.length > selected.length
          ? { nextCursor: Buffer.from(selected.at(-1)!.connectionId).toString("base64url") }
          : {}),
      },
    };
  }

  async describe(
    appId: string,
    input: { connectionId: string; identity: string },
  ): Promise<AppConnectionBrokerResult<AppConnectionDescription>> {
    const refused = this.refusal(appId);
    if (refused) return refused;
    const connection = this.findConnection(input.connectionId);
    const grant = connection ? await this.registry.grantOf(connection.id) : null;
    if (!connection || !grant) {
      return failure("connection_not_found", "The connection is unavailable.");
    }
    const supported = this.supportedOperations(connection, input.identity);
    if (!supported.ok) return supported;
    const identity = this.describeIdentity(connection, input.identity, grant);
    if (!identity.ok) return identity;
    return {
      ok: true,
      value: {
        connection: summary(connection, input.identity),
        identity: identity.value,
        act: describeAct(connection),
      },
    };
  }

  async operations(
    appId: string,
    input: { connectionId: string; identity: string; cursor?: string; limit?: number },
  ): Promise<AppConnectionBrokerResult<AppConnectionOperationsPage>> {
    const refused = this.refusal(appId);
    if (refused) return refused;
    const page = parsePage(input);
    if (!page.ok) return page;
    const described = await this.describe(appId, input);
    if (!described.ok) return described;
    const connection = this.findConnection(input.connectionId)!;
    const supported = this.supportedOperations(connection, input.identity);
    if (!supported.ok) return supported;
    const operations = supported.value
      .map(
        (operation): AppConnectionOperation => ({
          name: operation.name,
          description: operation.description,
          inputSchema: structuredClone(operation.inputSchema),
          ...(operation.outputSchema
            ? { outputSchema: structuredClone(operation.outputSchema) }
            : {}),
          sideEffects: operation.appAccess!.sideEffects,
        }),
      )
      .sort((a, b) => compareStrings(a.name, b.name));
    return { ok: true, value: paginateOperations(operations, page.value) };
  }

  async invoke(
    appId: string,
    input: {
      connectionId: string;
      identity: string;
      operation: string;
      input?: unknown;
      requestId?: string;
    },
  ): Promise<AppConnectionBrokerResult<AppConnectionInvokeResult>> {
    const refused = this.refusal(appId);
    if (refused) return refused;
    if (![input.connectionId, input.identity, input.operation].every(validKey)) {
      return failure("invalid_input", "Connection identifiers are invalid.");
    }
    const connection = this.findConnection(input.connectionId);
    if (!connection) return failure("connection_not_found", "The connection is unavailable.");
    const grant = await this.registry.grantOf(connection.id);
    if (!grant || grant.state === "unauthorized") {
      return failure("authorization_required", "The connection needs authorization.");
    }
    if (grant.state === "degraded") {
      return failure("connection_unhealthy", "The connection is not healthy.");
    }
    const supported = this.supportedOperations(connection, input.identity);
    if (!supported.ok) return supported;
    const operation = supported.value.find((candidate) => candidate.name === input.operation);
    if (!operation) {
      return failure("operation_not_found", "The operation is not App-accessible.");
    }
    const write = operation.appAccess!.sideEffects === "write";
    if (write && input.requestId === undefined) {
      return failure("request_id_required", "Write operations require a stable requestId.");
    }
    if (write && !validRequestId(input.requestId)) {
      return failure("invalid_input", "The requestId is invalid.");
    }
    const normalized = normalizeJsonInput(input.input ?? null, MAX_INPUT_BYTES);
    if (!normalized.ok) return normalized;
    const validation = this.validateInput(operation, normalized.value);
    if (!validation.ok) return validation;
    const actStatus = describeAct(connection);
    if (actStatus.state !== "available") {
      return failure(
        actStatus.state === "needs_authorization"
          ? "authorization_required"
          : actStatus.state === "unhealthy"
            ? "connection_unhealthy"
            : "capability_unavailable",
        "The connection cannot act right now.",
      );
    }
    const act = connection.act;
    if (!act) return failure("capability_unavailable", messageFor("capability_unavailable"));
    // The App may have been disabled or removed while the grant was read.
    const refusedNow = this.refusal(appId);
    if (refusedNow) return refusedNow;

    const executionId = randomUUID();
    const { connectors } = this;
    const tools =
      this.registry.getDescriptor(connection.connectionKind)?.service && connectors
        ? (name: string, args: Record<string, unknown>) =>
            connectors.callToolOn(connection.id, name.slice(name.indexOf(".") + 1), args)
        : undefined;
    const outcome = await this.run(tools ?? act, appId, {
      operation: input.operation,
      input: normalized.value,
      write,
      requestId: input.requestId,
      executionId,
    });
    this.log.info("App connection call", {
      appId,
      connectionId: connection.id,
      operation: input.operation,
      executionId,
      outcome: outcome.ok ? outcome.value.status : outcome.error.code,
    });
    return outcome;
  }

  private async run(
    does: NonNullable<Connection["act"]> | ((...call: ToolCall) => Promise<ToolResult>),
    appId: string,
    call: {
      operation: string;
      input: unknown;
      write: boolean;
      requestId: string | undefined;
      executionId: string;
    },
  ): Promise<AppConnectionBrokerResult<AppConnectionInvokeResult>> {
    try {
      const data =
        typeof does === "function"
          ? dataOf(await does(call.operation, (call.input ?? {}) as Record<string, unknown>))
          : await does.invoke({
              operation: call.operation,
              input: call.input,
              ...(call.write ? { requestId: call.requestId } : {}),
            });
      // The App may have been disabled or removed while the provider answered.
      // A read result must not reach it then; a write already happened.
      if (!call.write && !this.isAppActive(appId)) return appInactive();
      const output = serializeBounded(data ?? null, MAX_OUTPUT_BYTES);
      if (!output.ok && !call.write) {
        return failure("provider_error", messageFor("provider_error"));
      }
      return {
        ok: true,
        value: {
          status: "ok",
          executionId: call.executionId,
          ...(data === undefined || !output.ok ? {} : { data: JSON.parse(output.value) }),
        },
      };
    } catch (error) {
      if (error instanceof NotRun)
        return error.reason === "bad_arguments"
          ? failure("invalid_input", "The input does not satisfy the operation schema.")
          : failure("capability_unavailable", "The connection cannot act right now.");
      // A write the provider may have applied is never reported as failed.
      if (call.write)
        return { ok: true, value: { status: "outcome_unknown", executionId: call.executionId } };
      if (error instanceof ProviderOperationError) {
        return failure(
          "provider_error",
          messageFor("provider_error"),
          error.retryable,
          error.reason,
        );
      }
      if (error instanceof NoAnswer) {
        return failure(
          "provider_error",
          messageFor("provider_error"),
          true,
          "provider_unavailable",
        );
      }
      return failure("provider_error", messageFor("provider_error"), true);
    }
  }

  private supportedOperations(
    connection: Connection,
    identity: string,
  ): AppConnectionBrokerResult<readonly OperationDescriptor[]> {
    return appAccessibleOperations(this.registry, connection, identity);
  }

  private validateInput(
    operation: OperationDescriptor,
    input: unknown,
  ): AppConnectionBrokerResult<true> {
    let validator = this.validators.get(operation.inputSchema);
    if (!validator) {
      try {
        validator = this.ajv.compile(operation.inputSchema);
        this.validators.set(operation.inputSchema, validator);
      } catch {
        return failure("invalid_input", "The operation has an invalid input schema.");
      }
    }
    if (!validator(input) || (operation.validateInput && !operation.validateInput(input))) {
      return failure("invalid_input", "The input does not satisfy the operation schema.");
    }
    return { ok: true, value: true };
  }

  private describeIdentity(connection: Connection, identity: string, grant: GrantValue) {
    let profile: ProfileDisplay | undefined;
    if (grant.profile) {
      const revive = this.registry.getDescriptor(connection.connectionKind)?.reviveProfile;
      if (!revive) return failure("identity_not_found", "The identity has no safe profile.");
      try {
        profile = revive(grant.profile);
      } catch {
        return failure("identity_not_found", "The identity profile is invalid.");
      }
    }
    return {
      ok: true as const,
      value: {
        name: identity,
        state:
          grant.state === "authorized"
            ? ("authorized" as const)
            : grant.state === "degraded"
              ? ("unhealthy" as const)
              : ("needs_authorization" as const),
        ...(profile ? { profile: compactProfile(profile) } : {}),
      },
    };
  }

  private findConnection(id: string): Connection | null {
    return this.registry.all().find((connection) => connection.id === id) ?? null;
  }
}

type ToolCall = [name: string, args: Record<string, unknown>];

/** What a tool answered, as an App reads it. A failure is thrown, by the reason
 *  its result carries. */
function dataOf({ structuredContent, isError }: ToolResult): unknown {
  if (!isError) return structuredContent;
  const { reason, retryable } = (structuredContent ?? {}) as Partial<ToolFailure>;
  if (reason === "invalid_input")
    throw new NotRun({ reason: "bad_arguments", message: "Invalid arguments." });
  throw reason
    ? new ProviderOperationError(reason as ProviderOperationError["reason"], retryable)
    : new Error("The tool failed.");
}

export function appAccessibleOperations(
  registry: Pick<ConnectionRegistry, "getDescriptor">,
  connection: Pick<Connection, "connectionKind">,
  identity: string,
): AppConnectionBrokerResult<readonly OperationDescriptor[]> {
  const descriptor = registry.getDescriptor(connection.connectionKind);
  if (!descriptor?.service && !descriptor?.capabilities.actor) {
    return failure("capability_unavailable", "This connection cannot act.");
  }
  if (descriptor.grant !== identity) {
    return failure("identity_not_found", "The identity cannot be isolated for App access.");
  }
  const declared: readonly OperationDescriptor[] =
    descriptor.service?.tools().map(({ rome, description = "", ...tool }) => ({
      ...tool,
      // On this path an app names a tool with its service, as `feishu.document.read`.
      // It goes with the path, in milestone 5 of rome-os/rome#4034.
      name: `${serviceIdOf(descriptor)}.${tool.name}`,
      description,
      appAccess: rome?.appAccess,
    })) ??
    descriptor.capabilities.actor?.operations ??
    [];
  const operations = declared.filter((operation) => operation.appAccess !== undefined);
  if (operations.length === 0) {
    return failure("capability_unavailable", "This connection offers Apps no operations.");
  }
  return { ok: true, value: operations };
}

function summary(connection: Connection, identity: string) {
  return {
    connectionId: connection.id,
    connectionKind: connection.connectionKind,
    label: connection.label,
    identity,
    health:
      connection.state() === "working"
        ? ("working" as const)
        : connection.state() === "broken"
          ? ("broken" as const)
          : ("not_connected" as const),
  };
}

export function describeAct(connection: Connection): AppConnectionDescription["act"] {
  const status = connection.status().act;
  if (status.state === "unsupported") return { state: "unsupported" };
  if (status.state === "needs-auth") {
    return { state: "needs_authorization", reason: "The required grant is not authorized." };
  }
  if (!connection.act) return { state: "unhealthy", reason: "The capability is not live." };
  return { state: "available" };
}

function compactProfile(profile: ProfileDisplay) {
  return {
    ...(profile.displayName ? { displayName: profile.displayName } : {}),
    ...(profile.handle ? { handle: profile.handle } : {}),
    ...(profile.email ? { email: profile.email } : {}),
    ...(profile.avatarUrl ? { avatarUrl: profile.avatarUrl } : {}),
  };
}

function validRequestId(value: string | undefined): value is string {
  return typeof value === "string" && value.length >= 8 && value.length <= 200;
}

function validKey(value: string): boolean {
  return value.length >= 1 && value.length <= 200;
}

function normalizeJsonInput(value: unknown, limit: number): AppConnectionBrokerResult<unknown> {
  const serialized = serializeBounded(value, limit);
  if (!serialized.ok) return serialized;
  return { ok: true, value: JSON.parse(serialized.value) as unknown };
}

function serializeBounded(value: unknown, limit: number): AppConnectionBrokerResult<string> {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined || Buffer.byteLength(serialized) > limit) {
      return failure("invalid_input", "The value is too large or not JSON serializable.");
    }
    return { ok: true, value: serialized };
  } catch {
    return failure("invalid_input", "The value is not JSON serializable.");
  }
}

function parsePage(input: {
  cursor?: string;
  limit?: number;
}): AppConnectionBrokerResult<{ after: string; limit: number }> {
  const limit = input.limit ?? DEFAULT_PAGE_SIZE;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
    return failure("invalid_input", `limit must be between 1 and ${MAX_PAGE_SIZE}.`);
  }
  if (!input.cursor) return { ok: true, value: { after: "", limit } };
  if (input.cursor.length > 1024) return failure("invalid_input", "The cursor is invalid.");
  try {
    const decoded = Buffer.from(input.cursor, "base64url").toString("utf8");
    if (!decoded) throw new Error("empty");
    return { ok: true, value: { after: decoded, limit } };
  } catch {
    return failure("invalid_input", "The cursor is invalid.");
  }
}

function paginateOperations(
  values: AppConnectionOperation[],
  page: { after: string; limit: number },
): AppConnectionOperationsPage {
  const filtered = values.filter((value) => value.name > page.after);
  const operations = filtered.slice(0, page.limit);
  return {
    operations,
    ...(filtered.length > operations.length
      ? { nextCursor: Buffer.from(operations.at(-1)!.name).toString("base64url") }
      : {}),
  };
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

const ERROR_MESSAGES: Record<AppConnectionErrorBody["code"], string> = {
  connection_not_found: "The connection is unavailable.",
  identity_not_found: "The identity is unavailable.",
  operation_not_found: "The operation is unavailable.",
  capability_unavailable: "The connection cannot run operations.",
  authorization_required: "The connection needs authorization.",
  connection_unhealthy: "The connection is unhealthy.",
  invalid_input: "The operation input is invalid.",
  request_id_required: "The write operation requires a request id.",
  request_id_conflict: "The request id belongs to another request.",
  request_in_progress: "The original request is still in progress.",
  rate_limited: "The App connection rate limit was reached.",
  outcome_unknown: "The write outcome is unknown and will not be retried.",
  provider_error: "The connection provider rejected the operation.",
};

function messageFor(code: AppConnectionErrorBody["code"]): string {
  return ERROR_MESSAGES[code];
}

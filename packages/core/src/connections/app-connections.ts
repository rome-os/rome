import { createHash, randomUUID } from "node:crypto";
import { ProviderOperationError } from "./errors.js";
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import type {
  Action,
  AppConnectionDescription,
  AppConnectionErrorBody,
  AppConnectionInvokeResult,
  AppConnectionOperation,
  AppConnectionOperationsPage,
  AppConnectionPage,
  AppConnectionsCapability,
} from "@rome-os/app-runtime";
import { AppConnectionError } from "@rome-os/app-runtime";
import type { ActionEngine, ActionRunContext } from "../apps/actions/engine.js";
import type { ActionRegistryImpl } from "../apps/actions/registry.js";
import type { ApprovalsRepository } from "../apps/repositories/approvals.js";
import { actionExecutionContext } from "../apps/actions/context.js";
import type { CatalogEvent } from "../apps/state.js";
import type { AppConnectionsContextFactory } from "../apps/app-connections-port.js";
import type {
  AppConnectionAccessRepository,
  AppConnectionInvocationRecord,
} from "./app-connection-access.js";
import type { GrantValue } from "./grant.js";
import type { ConnectionRegistry } from "./registry.js";
import type { Connection, OperationDescriptor, ProfileDisplay } from "./types.js";
const READ_ACTION = "core:app_connection_read";
const WRITE_ACTION = "core:app_connection_write";
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 50;
const MAX_INPUT_BYTES = 64 * 1024;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const DEFAULT_INVOKE_LIMIT = 120;
const DEFAULT_RATE_WINDOW_MS = 60_000;
export const APP_CONNECTION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export type AppConnectionBrokerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: AppConnectionErrorBody };

export type AppConnectionInvocationContext = Pick<
  ActionRunContext,
  | "actor"
  | "channelContext"
  | "sharedContext"
  | "sessionId"
  | "turnId"
  | "agentName"
  | "channelThreadKey"
>;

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
    context?: AppConnectionInvocationContext,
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

function brokerUnavailable(): AppConnectionBrokerResult<never> {
  return failure(
    "capability_unavailable",
    "App connection access is unavailable until App startup reconciliation succeeds.",
  );
}

/** The connection actions that asked for approval before every App could use
 *  every connection. The read one is no longer registered. */
const LEGACY_APPROVAL_ACTIONS = new Set([WRITE_ACTION, "core:app_connection_read_with_approval"]);

/**
 * Turns down connection approvals still pending from before calls ran without
 * approval. Approving a write now would replay a call that recovery already
 * ended, and the card would show it as done; the read action no longer exists.
 * Answers how many it turned down.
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

export function createAppConnectionAccessLifecycle(
  access: Pick<AppConnectionAccessRepository, "revokeApp">,
): (event: CatalogEvent) => Promise<void> {
  return async (event) => {
    if (event.change === "removed" || (event.current !== null && !event.current.enabled)) {
      await access.revokeApp(event.appId);
    }
  };
}

export async function reconcileAppConnectionAccess(
  catalog: { get(appId: string): { enabled: boolean } | null },
  access: Pick<AppConnectionAccessRepository, "listUnrevokedAppIds" | "revokeApp">,
): Promise<void> {
  for (const appId of await access.listUnrevokedAppIds()) {
    const current = catalog.get(appId);
    if (!current || !current.enabled) await access.revokeApp(appId);
  }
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
  private readonly invokeWindows = new Map<string, { startedAt: number; count: number }>();
  private readonly invokeLimit: number;
  private readonly rateWindowMs: number;
  private readonly now: () => number;
  private readonly isReady: () => boolean;
  private readonly isAppActive: (appId: string) => boolean;

  constructor(
    private readonly registry: ConnectionRegistry,
    private readonly access: AppConnectionAccessRepository,
    private readonly actionEngine: ActionEngine,
    options: {
      invokeLimit?: number;
      rateWindowMs?: number;
      now?: () => number;
      isReady?: () => boolean;
      /** Whether the App is still installed and enabled. A context an App kept
       *  after it was disabled or removed must not reach a connection. */
      isAppActive?: (appId: string) => boolean;
    } = {},
  ) {
    this.invokeLimit = options.invokeLimit ?? DEFAULT_INVOKE_LIMIT;
    this.rateWindowMs = options.rateWindowMs ?? DEFAULT_RATE_WINDOW_MS;
    this.now = options.now ?? Date.now;
    this.isReady = options.isReady ?? (() => true);
    this.isAppActive = options.isAppActive ?? (() => true);
  }

  private refusal(appId: string): AppConnectionBrokerResult<never> | undefined {
    if (!this.isReady()) return brokerUnavailable();
    if (!this.isAppActive(appId)) return appInactive();
    return undefined;
  }

  forApp(appId: string): AppConnectionsCapability {
    return new BoundAppConnections(appId, this);
  }

  registerActions(registry: ActionRegistryImpl): void {
    registry.register(this.action(READ_ACTION, "read-only"));
    registry.register(this.action(WRITE_ACTION, "write"));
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
    context?: AppConnectionInvocationContext,
  ): Promise<AppConnectionBrokerResult<AppConnectionInvokeResult>> {
    const refused = this.refusal(appId);
    if (refused) return refused;
    if (!this.takeInvokeSlot(appId)) {
      return failure("rate_limited", "The App connection rate limit was reached.", true);
    }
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
    const sideEffects = operation.appAccess!.sideEffects;
    if (sideEffects === "write" && input.requestId === undefined) {
      return failure("request_id_required", "Write operations require a stable requestId.");
    }
    if (sideEffects === "write" && !validRequestId(input.requestId)) {
      return failure("invalid_input", "The requestId is invalid.");
    }
    const normalized = normalizeJsonInput(input.input ?? null, MAX_INPUT_BYTES);
    if (!normalized.ok) return normalized;
    const validation = this.validateInput(operation, normalized.value.input);
    if (!validation.ok) return validation;

    const invocationId = randomUUID();
    const stored = this.access.createOrGetInvocation({
      id: invocationId,
      appId,
      connectionId: input.connectionId,
      identity: input.identity,
      operation: input.operation,
      requestIdHash: sideEffects === "write" ? digest(input.requestId!) : null,
      inputHash: digest(normalized.value.canonical),
      input: normalized.value.input,
      sideEffects,
      accessRevision: 0,
    });
    if (!stored.created)
      return this.duplicate(stored.invocation, normalized.value.canonical, input);

    let result;
    try {
      result = await this.actionEngine.run(
        sideEffects === "write" ? WRITE_ACTION : READ_ACTION,
        { invocationId },
        {
          executionId: invocationId,
          actor: context?.actor,
          channelContext: context?.channelContext,
          sharedContext: context?.sharedContext,
          sessionId: context?.sessionId,
          turnId: context?.turnId,
          agentName: context?.agentName,
          channelThreadKey: context?.channelThreadKey,
          initiator: `app:${appId}`,
          callerAppId: appId,
        },
      );
    } catch {
      return await this.finishEngineFailure(stored.invocation);
    }
    if (result.status !== "ok" || !isBrokerResult(result.data)) {
      return await this.finishEngineFailure(stored.invocation);
    }
    return result.data;
  }

  private action(name: string, sideEffects: "read-only" | "write"): Action {
    return {
      config: {
        name,
        type: "system",
        description: "Run one App connection operation through the Core broker.",
        visibility: "explicit",
        complexity: "simple",
        speed: "moderate",
        reliability: "high",
        sideEffects,
        requiresApproval: false,
      },
      execute: async (args) => {
        if (typeof args.invocationId !== "string") {
          return { status: "error", error: "Missing connection invocation id." };
        }
        const result = await this.execute(args.invocationId, sideEffects);
        // An approval card left from before approvals were removed can replay this
        // action for an invocation that recovery already ended. Report it as a
        // failure so the card is not marked as a successful write.
        if (result === "not_runnable") {
          return { status: "error", error: "The connection invocation is no longer runnable." };
        }
        return { status: "ok", data: result };
      },
    };
  }

  private async execute(
    invocationId: string,
    expectedEffect: "read-only" | "write",
  ): Promise<AppConnectionBrokerResult<AppConnectionInvokeResult> | "not_runnable"> {
    if (!this.isReady()) return brokerUnavailable();
    const invocation = await this.access.getInvocation(invocationId);
    // Cleanup may already have removed the row of an old approval's invocation.
    if (!invocation) return "not_runnable";
    if (invocation.sideEffects !== expectedEffect) {
      return failure("invalid_input", "The connection invocation is invalid.");
    }
    const callerAppId = actionExecutionContext.getStore()?.callerAppId;
    if (callerAppId && callerAppId !== invocation.appId) {
      return failure("invalid_input", "The connection invocation belongs to another App.");
    }
    if (!this.isAppActive(invocation.appId)) {
      await this.access.transitionInvocation(
        invocation.id,
        ["ready"],
        "failed",
        "capability_unavailable",
        true,
      );
      return appInactive();
    }
    if (!(await this.access.transitionInvocation(invocation.id, ["ready"], "running"))) {
      return "not_runnable";
    }
    const fail = (code: AppConnectionErrorBody["code"], retryable = false) =>
      this.failInvocation(invocation, code, retryable);
    const connection = this.findConnection(invocation.connectionId);
    if (!connection) return await fail("connection_not_found");
    const actStatus = describeAct(connection);
    if (actStatus.state !== "available") {
      const code =
        actStatus.state === "needs_authorization"
          ? "authorization_required"
          : actStatus.state === "unhealthy"
            ? "connection_unhealthy"
            : "capability_unavailable";
      return await fail(code);
    }
    const act = connection.act;
    if (!act) return await fail("capability_unavailable");
    const live = act.operations().find((entry) => entry.name === invocation.operation);
    if (!live?.appAccess || live.appAccess.sideEffects !== expectedEffect) {
      return await fail("operation_not_found");
    }
    try {
      const data = await act.invoke({
        operation: invocation.operation,
        input: invocation.input,
        ...(expectedEffect === "write" ? { requestId: invocation.id } : {}),
      });
      // The App may have been disabled or removed while the provider answered.
      // A read result must not reach it then; a write already happened.
      if (expectedEffect === "read-only" && !this.isAppActive(invocation.appId)) {
        return await fail("capability_unavailable");
      }
      const output = serializeBounded(data ?? null, MAX_OUTPUT_BYTES);
      if (!output.ok && expectedEffect === "read-only") return await fail("provider_error");
      await this.access.updateInvocation(invocation.id, "succeeded", null, true);
      return {
        ok: true,
        value: {
          status: "ok",
          executionId: invocation.id,
          ...(data === undefined || !output.ok ? {} : { data: JSON.parse(output.value) }),
        },
      };
    } catch (error) {
      if (expectedEffect === "write") {
        await this.access.updateInvocation(
          invocation.id,
          "outcome_unknown",
          "outcome_unknown",
          true,
        );
        return { ok: true, value: { status: "outcome_unknown", executionId: invocation.id } };
      }
      if (error instanceof ProviderOperationError) {
        return await this.failInvocation(
          invocation,
          "provider_error",
          error.retryable,
          messageFor("provider_error"),
          error.reason,
        );
      }
      return await fail("provider_error", true);
    }
  }

  private async failInvocation(
    invocation: AppConnectionInvocationRecord,
    code: AppConnectionErrorBody["code"],
    retryable = false,
    message = messageFor(code),
    reason?: string,
  ): Promise<AppConnectionBrokerResult<never>> {
    await this.access.updateInvocation(invocation.id, "failed", code, true);
    return failure(code, message, retryable, reason);
  }

  private duplicate(
    invocation: AppConnectionInvocationRecord,
    serializedInput: string,
    input: { connectionId: string; identity: string; operation: string },
  ): AppConnectionBrokerResult<AppConnectionInvokeResult> {
    if (
      invocation.connectionId !== input.connectionId ||
      invocation.identity !== input.identity ||
      invocation.operation !== input.operation ||
      invocation.inputHash !== digest(serializedInput)
    ) {
      return failure("request_id_conflict", "The requestId is bound to another request.");
    }
    if (invocation.status === "outcome_unknown") {
      return { ok: true, value: { status: "outcome_unknown", executionId: invocation.id } };
    }
    // Rows written before approvals were removed can still be rejected; they can
    // never run, so they count as failed.
    if (
      invocation.status === "succeeded" ||
      invocation.status === "failed" ||
      invocation.status === "rejected"
    ) {
      const errorCode = invocation.errorCode ? supportedErrorCode(invocation.errorCode) : undefined;
      return {
        ok: true,
        value: {
          status: "duplicate",
          executionId: invocation.id,
          outcome: invocation.status === "succeeded" ? "succeeded" : "failed",
          ...(errorCode ? { errorCode } : {}),
        },
      };
    }
    return failure("request_in_progress", "The original request is still in progress.", true);
  }

  private supportedOperations(
    connection: Connection,
    identity: string,
  ): AppConnectionBrokerResult<readonly OperationDescriptor[]> {
    return appAccessibleOperations(this.registry, connection, identity);
  }

  private async finishEngineFailure(
    invocation: AppConnectionInvocationRecord,
  ): Promise<AppConnectionBrokerResult<AppConnectionInvokeResult>> {
    const current = await this.access.getInvocation(invocation.id);
    if (invocation.sideEffects === "write") {
      if (current?.status === "running") {
        await this.access.transitionInvocation(
          invocation.id,
          ["running"],
          "outcome_unknown",
          "outcome_unknown",
          true,
        );
        return { ok: true, value: { status: "outcome_unknown", executionId: invocation.id } };
      }
      if (current?.status === "outcome_unknown") {
        return { ok: true, value: { status: "outcome_unknown", executionId: invocation.id } };
      }
      if (current?.status === "succeeded") {
        return { ok: true, value: { status: "ok", executionId: invocation.id } };
      }
    }
    const code = invocation.sideEffects === "write" ? "capability_unavailable" : "provider_error";
    await this.access.transitionInvocation(
      invocation.id,
      ["ready", "running"],
      "failed",
      code,
      true,
    );
    return failure(
      code,
      "The connection operation could not complete.",
      invocation.sideEffects === "read-only",
    );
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

  private takeInvokeSlot(appId: string): boolean {
    const now = this.now();
    const window = this.invokeWindows.get(appId);
    if (!window || now - window.startedAt >= this.rateWindowMs) {
      this.invokeWindows.set(appId, { startedAt: now, count: 1 });
      return true;
    }
    if (window.count >= this.invokeLimit) return false;
    window.count += 1;
    return true;
  }
}

export function appAccessibleOperations(
  registry: Pick<ConnectionRegistry, "getDescriptor">,
  connection: Pick<Connection, "connectionKind">,
  identity: string,
): AppConnectionBrokerResult<readonly OperationDescriptor[]> {
  const descriptor = registry.getDescriptor(connection.connectionKind);
  if (!descriptor?.capabilities.actor) {
    return failure("capability_unavailable", "This connection cannot act.");
  }
  if (descriptor.grant !== identity) {
    return failure("identity_not_found", "The identity cannot be isolated for App access.");
  }
  const operations = (descriptor.capabilities.actor.operations ?? []).filter(
    (operation) =>
      operation.appAccess &&
      (operation.appAccess.sideEffects === "read-only" ||
        operation.appAccess.approvalPreview !== undefined),
  );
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

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function normalizeJsonInput(
  value: unknown,
  limit: number,
): AppConnectionBrokerResult<{ input: unknown; canonical: string }> {
  const serialized = serializeBounded(value, limit);
  if (!serialized.ok) return serialized;
  try {
    const input: unknown = JSON.parse(serialized.value);
    const canonical = JSON.stringify(canonicalJson(input));
    if (canonical === undefined) {
      return failure("invalid_input", "The value is not JSON serializable.");
    }
    return { ok: true, value: { input, canonical } };
  } catch {
    return failure("invalid_input", "The value is not JSON serializable.");
  }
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

function canonicalJson(value: unknown, seen = new Set<object>()): unknown {
  if (typeof value !== "object" || value === null) return value;
  if (seen.has(value)) throw new TypeError("circular input");
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((entry) => canonicalJson(entry, seen));
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => compareStrings(left, right))
        .map(([key, entry]) => [key, canonicalJson(entry, seen)]),
    );
  } finally {
    seen.delete(value);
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

function isBrokerResult(
  value: unknown,
): value is AppConnectionBrokerResult<AppConnectionInvokeResult> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { ok?: unknown }).ok === "boolean"
  );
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

/** Maps a stored error code, which may predate the current SDK, to one the SDK knows. */
function supportedErrorCode(code: string): AppConnectionErrorBody["code"] {
  return Object.hasOwn(ERROR_MESSAGES, code)
    ? (code as AppConnectionErrorBody["code"])
    : "capability_unavailable";
}

import type { StoredDeviceFolder } from "@rome/api-types/devices";
import { knownModelName } from "@rome/api-types/models";
import { publicDeviceFolder } from "../webchat/device-folder.js";
import type { TraceEventDto } from "@rome/api-types/trace-segments";
import type { AgentEvent } from "../types.js";
import type { ActionResult } from "../apps/actions/types.js";
import type { ConnectionRegistry } from "../connections/index.js";
import type { WebhookInvocationRecord } from "../apps/repositories/webhook-invocations.js";
import type { ApiDeps } from "./deps.js";
import { isValidAppId } from "../apps/packaging/app-id.js";
import type { AccountedProviderId, TransientDeltaType } from "../agent/index.js";
import { pinnedModelOf } from "../webchat/chat-providers.js";
import { timestampToMillis } from "../lib/timestamp.js";
import { chatKindOf } from "../concierge/chat-kind.js";
import { isAppMainChat } from "../concierge/main-chat.js";

/** Connections and channels are owned by the ConnectionRegistry. The
 *  daemon always injects `connectionRegistry`; a missing one is a wiring bug,
 *  surfaced loudly rather than silently no-op'd. */
export function requireConnectionRegistry(deps: ApiDeps): ConnectionRegistry {
  if (!deps.connectionRegistry) {
    throw new Error("connectionRegistry is not wired");
  }
  return deps.connectionRegistry;
}

/** Grant setups. The daemon injects `setupManager` alongside
 *  the registry; a missing one on the generic setup routes is a wiring bug. */
export function requireSetupManager(deps: ApiDeps): import("../connections/index.js").SetupManager {
  if (!deps.setupManager) {
    throw new Error("setupManager is not wired");
  }
  return deps.setupManager;
}

export class InvalidAppApiPathError extends Error {}

export function decodeAppApiPathSegment(segment: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    throw new InvalidAppApiPathError(`Invalid app API route segment "${segment}"`);
  }

  if (decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\")) {
    throw new InvalidAppApiPathError(`Invalid app API route segment "${segment}"`);
  }

  return decoded;
}

/** Decode one route segment that must contain a complete canonical app id. */
export function decodeAppIdPathSegment(segment: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    throw new InvalidAppApiPathError(`Invalid app id route segment "${segment}"`);
  }

  if (!isValidAppId(decoded)) {
    throw new InvalidAppApiPathError(`Invalid app id route segment "${segment}"`);
  }
  return decoded;
}

export function decodeAppApiPath(path: string | undefined): string[] {
  if (!path) return [];
  return path
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => decodeAppApiPathSegment(segment));
}

export function toWebhookInvocationStatus(
  result: ActionResult,
): "pending_approval" | "success" | "error" {
  if (result.status === "pending_approval") return "pending_approval";
  return result.status === "error" ? "error" : "success";
}

export function toWebhookInvocationResponse(invocation: WebhookInvocationRecord) {
  return {
    executionId: invocation.executionId,
    actionName: invocation.actionName,
    status: invocation.status,
    result: invocation.result,
    error: invocation.error,
    pollUrl: `/webhooks/executions/${invocation.executionId}`,
    createdAt: invocation.createdAt.toISOString(),
    updatedAt: invocation.updatedAt.toISOString(),
    finishedAt: invocation.finishedAt?.toISOString() ?? null,
    callback: {
      requested: invocation.callbackStatus !== "not_requested",
      status: invocation.callbackStatus,
      attemptedAt: invocation.callbackAttemptedAt?.toISOString() ?? null,
      deliveredAt: invocation.callbackDeliveredAt?.toISOString() ?? null,
      responseStatus: invocation.callbackResponseStatus,
      error: invocation.callbackError,
    },
  };
}

export function toWebchatSessionResponse(
  session: {
    id: string;
    name: string;
    largeModelSelection?: string | null;
    largeModelSelectionBy?: string | null;
    reasoningEffort?: string | null;
    projectName: string;
    projectPath?: string | null;
    deviceFolder?: StoredDeviceFolder | null;
    agentName?: string | null;
    // Required, as `parentSessionId` is, so every caller hands what `kind`
    // needs: the owner for a member's main chat, the parent for a fork.
    ownerKey: string | null;
    // The session's kind as `sessionKindOf` reads it. A list row leaves it
    // out: every list holds dashboard chats only.
    type?: string;
    parentSessionId: string | null;
    triggerKind?: string | null;
    archivedAt?: Date | null;
    pinnedAt?: Date | null;
    appId?: string | null;
    createdAt: Date;
    activityAt: Date | number;
    lastSeenActivityAt?: Date | null;
    unread?: boolean;
  },
  messageCount: number,
  /** The provider the chat's conversation is held on, when it is. */
  held?: AccountedProviderId,
) {
  const activityAt = timestampToIso(session.activityAt);
  const pinnedModel = pinnedModelOf(session, held);
  // A chat on a connection is read on its platform: it has no read mark here,
  // and nothing in it is unread (docs/domains/chats.md#chat-on-a-connection).
  const onConnection = session.type === "channel";
  const lastSeenActivityAt =
    session.lastSeenActivityAt && !onConnection ? timestampToIso(session.lastSeenActivityAt) : null;
  return {
    id: session.id,
    name: session.name,
    largeModelSelection: session.largeModelSelection ?? null,
    // Whether the chat follows the default provider, and when it does not, the
    // model it is pinned to: its owner's pick, or one a card or a change of the
    // default kept. docs/domains/agents.md#pinned-chat
    followsDefault: pinnedModel === null,
    // Named here too, so an app older than the model shows its name, not its id.
    pinnedModel: pinnedModel && {
      ...pinnedModel,
      modelName: (pinnedModel.model && knownModelName(pinnedModel.model)) || null,
    },
    // The effort the chat stores, which every turn runs at whatever its message
    // names, as a task chat stores its depth's. Null: the message's, else the dashboard's.
    savedReasoningEffort: session.reasoningEffort ?? null,
    projectName: session.projectName,
    projectPath: session.projectPath ?? session.projectName,
    // The rules file read from the folder is the agent's, not the client's.
    deviceFolder: session.deviceFolder ? publicDeviceFolder(session.deviceFolder) : null,
    agentName: session.agentName ?? null,
    // The one answer to what kind the chat is: clients read it and never
    // work it out from the fields beside it.
    kind: chatKindOf(session),
    ...(isAppMainChat(session) ? { appMain: true as const } : {}),
    parentSessionId: session.parentSessionId ?? null,
    triggerKind: session.triggerKind ?? null,
    archivedAt: session.archivedAt ? session.archivedAt.toISOString() : null,
    pinnedAt: session.pinnedAt ? session.pinnedAt.toISOString() : null,
    // The app a Concierge topic chat is with; null for every other chat.
    appId: session.appId ?? null,
    createdAt: session.createdAt.toISOString(),
    activityAt,
    lastSeenActivityAt,
    unread:
      !onConnection &&
      (session.unread ??
        (session.lastSeenActivityAt != null &&
          timestampToMillis(session.activityAt) > timestampToMillis(session.lastSeenActivityAt))),
    messageCount,
  };
}

export function timestampToIso(value: Date | number): string {
  return new Date(timestampToMillis(value)).toISOString();
}

/**
 * Events that have a trace representation. Delta events and `input_status`
 * are excluded at the type level: a delta is transient and never persisted,
 * so callers must filter deltas out before reaching here — the compiler
 * enforces it instead of a runtime throw.
 */
export type TraceableEvent = Exclude<AgentEvent, { type: TransientDeltaType | "input_status" }>;

export function toTraceEvent(msg: TraceableEvent & { agent?: string }): TraceEventDto {
  switch (msg.type) {
    case "session_init":
      return {
        type: "session_init",
        sessionId: msg.sessionId,
        romeSession: msg.romeSession,
        systemPrompt: msg.systemPrompt,
        userPrompt: msg.userPrompt,
        projectPath: msg.projectPath,
        agent: msg.agent,
      };
    case "turn_start":
      return {
        type: "turn_start",
        turnId: msg.turnId,
        sessionId: msg.sessionId,
        userPrompt: msg.userPrompt,
        ...(msg.sessionRenewal ? { sessionRenewal: { ...msg.sessionRenewal } } : {}),
        agent: msg.agent,
      };
    case "turn_end":
      return {
        type: "turn_end",
        turnId: msg.turnId,
        status: msg.status,
        durationMs: msg.durationMs,
        agent: msg.agent,
      };
    case "text":
      return {
        type: "text",
        content: msg.content,
        agent: msg.agent,
        ...(msg.turnPhase ? { turnPhase: msg.turnPhase } : {}),
      };
    case "thinking":
      return { type: "thinking", content: msg.content, agent: msg.agent };
    case "tool_use":
      return {
        type: "tool_use",
        tool: msg.tool,
        input: msg.input,
        agent: msg.agent,
        ...(msg.id ? { id: msg.id } : {}),
        ...(msg.startedAt ? { startedAt: msg.startedAt } : {}),
      };
    case "tool_result":
      return {
        type: "tool_result",
        tool: msg.tool,
        output: msg.output,
        agent: msg.agent,
        ...(msg.toolUseId ? { toolUseId: msg.toolUseId } : {}),
        ...(msg.endedAt ? { endedAt: msg.endedAt } : {}),
        ...(msg.isError !== undefined ? { isError: msg.isError } : {}),
      };
    case "subagent_start":
      return {
        type: "subagent_start",
        toolUseId: msg.toolUseId,
        agentName: msg.agentName,
        input: msg.input,
        sessionId: msg.sessionId,
        turnId: msg.turnId,
        agent: msg.agent,
        ...(msg.startedAt ? { startedAt: msg.startedAt } : {}),
      };
    case "subagent_result":
      return msg.status === "completed"
        ? {
            type: "subagent_result",
            toolUseId: msg.toolUseId,
            agentName: msg.agentName,
            sessionId: msg.sessionId,
            turnId: msg.turnId,
            status: msg.status,
            output: msg.output,
            agent: msg.agent,
            ...(msg.endedAt ? { endedAt: msg.endedAt } : {}),
          }
        : {
            type: "subagent_result",
            toolUseId: msg.toolUseId,
            agentName: msg.agentName,
            sessionId: msg.sessionId,
            turnId: msg.turnId,
            status: msg.status,
            error: msg.error,
            agent: msg.agent,
            ...(msg.endedAt ? { endedAt: msg.endedAt } : {}),
          };
    case "result":
      return {
        type: "result",
        content: msg.content,
        structuredOutput: msg.structuredOutput,
        accounting: msg.accounting,
        agent: msg.agent,
      };
    case "error":
      return {
        type: "error",
        error: msg.error,
        accounting: msg.accounting,
        agent: msg.agent,
        code: msg.code,
        ...(msg.httpStatus !== undefined ? { httpStatus: msg.httpStatus } : {}),
        provider: msg.provider,
        reason: msg.reason,
      };
    case "structured_output":
      return {
        type: "structured_output",
        payload: msg.payload,
        agent: msg.agent,
      };
    case "plan_update":
      return {
        type: "plan_update",
        plan: msg.plan,
        agent: msg.agent,
      };
    default: {
      const exhaustiveCheck: never = msg;
      throw new Error(`Unsupported trace block: ${JSON.stringify(exhaustiveCheck)}`);
    }
  }
}

export function parseWebhookRequestBody(body: string): {
  args: Record<string, unknown>;
  callbackUrl?: string;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error("Invalid JSON body");
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Webhook body must be a JSON object");
  }

  const args = "args" in parsed ? (parsed as { args?: unknown }).args : undefined;
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new Error("args must be an object");
  }

  const rawCallbackUrl = (parsed as { callbackUrl?: unknown }).callbackUrl;
  if (rawCallbackUrl === undefined) {
    return { args: args as Record<string, unknown> };
  }
  if (typeof rawCallbackUrl !== "string") {
    throw new Error("callbackUrl must be a string");
  }

  const callbackUrl = rawCallbackUrl.trim();
  if (!callbackUrl) {
    throw new Error("callbackUrl must be a non-empty string");
  }

  let url: URL;
  try {
    url = new URL(callbackUrl);
  } catch {
    throw new Error("callbackUrl must be a valid absolute URL");
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("callbackUrl must use http or https");
  }

  return { args: args as Record<string, unknown>, callbackUrl };
}

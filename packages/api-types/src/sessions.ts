import type { RomeSessionType } from "@rome-os/app-runtime";

export type SessionsRange = "24h" | "7d" | "30d" | "all";
export type SessionsMetric = "runs" | "tokens" | "cost" | "errors";
export type SessionsSort = "activity" | SessionsMetric;
export type RunOutcome = "completed" | "interrupted" | "error" | "unknown";
export type SessionMetricsDimension = "app" | "type" | "source" | "agent" | "model" | "project";
export type SessionMetricsInterval = "none" | "hour" | "day" | "week" | "auto";

export type SessionTimeRange =
  | { kind: "preset"; value: Exclude<SessionsRange, "all"> }
  | { kind: "absolute"; from: string; to: string }
  | { kind: "all" };

export type SessionOwnerFilter =
  | { kind: "core" }
  | { kind: "app"; appId: string }
  | { kind: "uninstalled" };

/** Sessions that stand in no chat, or in a chat on one platform. */
export type SessionSourceFilter = { kind: "noChat" } | { kind: "platform"; platform: string };

export type SessionModelFilter =
  | { kind: "named"; provider?: string; name: string }
  | { kind: "unknown" };

export interface SessionQueryScope {
  time: SessionTimeRange;
  timeZone: string;
  sessions?: {
    ids?: string[];
    types?: RomeSessionType[];
    owners?: SessionOwnerFilter[];
    agentNames?: string[];
    sources?: SessionSourceFilter[];
    projectPathPrefix?: string;
  };
  runs?: {
    models?: SessionModelFilter[];
    outcomes?: RunOutcome[];
  };
}

export interface SessionQueryRequest {
  scope: SessionQueryScope;
  search?: string;
  sort?: { field: SessionsSort; direction?: "asc" | "desc" };
  page?: { offset?: number; limit?: number };
}

export interface SessionMetricsProjectionRequest {
  id: string;
  groupBy: SessionMetricsDimension;
  interval: SessionMetricsInterval;
  rankBy: SessionsMetric;
  limit?: number;
  includeOther?: boolean;
}

export interface SessionMetricsRequest {
  scope: SessionQueryScope;
  projections: SessionMetricsProjectionRequest[];
}

export interface RunUsageSummary {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number | null;
  costedRunCount: number;
}

export interface RunOutcomeSummary {
  completed: number;
  interrupted: number;
  error: number;
  unknown: number;
}

export interface RomeSessionOwner {
  type: "core" | "app" | "unknown";
  id: string | null;
  label: string;
  iconUrl: string | null;
}

export interface RomeSessionStats {
  runCount: number;
  usage: RunUsageSummary;
  outcomes: RunOutcomeSummary;
}

/** Add already summarized runs to the target, keeping cost unknown until a priced run contributes. */
export function mergeSessionStats(target: RomeSessionStats, source: RomeSessionStats): void {
  target.runCount += source.runCount;
  target.usage.inputTokens += source.usage.inputTokens;
  target.usage.outputTokens += source.usage.outputTokens;
  target.usage.cacheReadTokens += source.usage.cacheReadTokens;
  target.usage.cacheWriteTokens += source.usage.cacheWriteTokens;
  target.usage.totalTokens += source.usage.totalTokens;
  if (source.usage.costUsd !== null) {
    target.usage.costUsd = (target.usage.costUsd ?? 0) + source.usage.costUsd;
  }
  target.usage.costedRunCount += source.usage.costedRunCount;
  target.outcomes.completed += source.outcomes.completed;
  target.outcomes.interrupted += source.outcomes.interrupted;
  target.outcomes.error += source.outcomes.error;
  target.outcomes.unknown += source.outcomes.unknown;
}

export interface RomeSessionExplorerRecord {
  id: string;
  name: string;
  displayTitle: string;
  largeModelSelection: string | null;
  projectName: string;
  projectPath: string | null;
  agentName: string | null;
  type: RomeSessionType;
  /** The platform of the chat the session stands in, `webchat` for a
   *  dashboard chat, or null for a session that stands in no chat, such as
   *  a subagent, a fork or an action run. Vocabulary:
   *  docs/domains/participation.md#speaker. */
  platform: string | null;
  /** The one of Rome's accounts the session speaks as there, or null. */
  accountId: string | null;
  /** The chat the session stands in, and the thread in it, or null. */
  chatId: string | null;
  threadId: string | null;
  /** The name of the place the session stands in: its chat's, or a
   *  thread's own. */
  placeName: string | null;
  /** The kind of place the session stands in: a thread when its speaker
   *  stands in one, else its chat's kind; null in no chat. */
  placeKind: "directMessage" | "group" | "thread" | null;
  triggerKind: string | null;
  triggerName: string | null;
  triggerActionName: string | null;
  triggerExecutionId: string | null;
  rootActionExecutionId: string | null;
  parentActionExecutionId: string | null;
  parentSessionId: string | null;
  parentTurnId: string | null;
  createdAt: string;
  activityAt: string;
  messageCount: number;
  owner: RomeSessionOwner;
  stats: RomeSessionStats;
}

export interface RomeSessionsPageResult {
  sessions: RomeSessionExplorerRecord[];
  total: number;
  offset: number;
  limit: number;
  nextOffset: number | null;
  facets: {
    types: { value: string | null; count: number }[];
    platforms: { value: string | null; count: number }[];
  };
}

export type SessionMetricDimensionValue =
  | {
      dimension: "app";
      state: "core" | "installed";
      appId: string;
      label: string;
      iconUrl: string | null;
    }
  | {
      dimension: "app";
      state: "uninstalled";
      appId: null;
      label: string;
      iconUrl: null;
    }
  | {
      dimension: "model";
      state: "known";
      provider: string | null;
      name: string;
      label: string;
    }
  | { dimension: "model"; state: "unknown"; label: string }
  | { dimension: "source"; state: "noChat"; platform: null; label: string }
  | { dimension: "source"; state: "platform"; platform: string; label: string }
  | { dimension: "type"; value: string; label: string }
  | { dimension: "agent"; name: string; label: string }
  | { dimension: "project"; path: string | null; label: string }
  | { dimension: "other"; label: string };

export interface SessionMetricValue extends RomeSessionStats {
  key: string;
  sessionCount: number;
}

export interface SessionMetricGroup extends SessionMetricValue {
  dimension: SessionMetricDimensionValue;
  label: string;
  description: string | null;
  iconUrl: string | null;
  kind: "named" | "unknown" | "other";
  lastActivityAt: string;
}

export interface SessionMetricsBucket extends RomeSessionStats {
  bucket: string;
  sessionCount: number;
  values: SessionMetricValue[];
}

export interface SessionMetricsProjection {
  id: string;
  groupBy: SessionMetricsDimension;
  interval: SessionMetricsInterval;
  rankBy: SessionsMetric;
  groups: SessionMetricGroup[];
  buckets: SessionMetricsBucket[];
}

export interface SessionMetricsResponse {
  scope: { from: string | null; to: string; timeZone: string };
  totals: RomeSessionStats & { sessionCount: number };
  projections: SessionMetricsProjection[];
}

export interface RomeSessionLineageEntry {
  id: string;
  displayTitle: string;
  type: RomeSessionType;
  agentName: string | null;
  parentTurnId: string | null;
  activityAt: string;
}

export interface RomeSessionLineage {
  parent: RomeSessionLineageEntry | null;
  children: RomeSessionLineageEntry[];
}

export interface RomeSessionDetail extends RomeSessionExplorerRecord {
  lineage: RomeSessionLineage;
}

export type { RomeSessionType };

import { join } from "node:path";
import { monitorEventLoopDelay, type IntervalHistogram } from "node:perf_hooks";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { getNodeAutoInstrumentations } from "@opentelemetry/auto-instrumentations-node";
// OTLP/HTTP with protobuf body — more compact than JSON and universally
// understood by every OTEL collector, including HyperDX's bundle.
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-proto";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-proto";
import { PeriodicExportingMetricReader, type MetricReader } from "@opentelemetry/sdk-metrics";
import { BatchLogRecordProcessor, type LogRecordProcessor } from "@opentelemetry/sdk-logs";
import { BatchSpanProcessor, type SpanProcessor } from "@opentelemetry/sdk-trace-base";
import { suppressTracing } from "@opentelemetry/core";
import {
  type Attributes,
  type Counter,
  type Histogram,
  type Span,
  type Tracer,
  metrics as apiMetrics,
  context,
  diag,
  trace,
  DiagConsoleLogger,
  DiagLogLevel,
  SpanStatusCode,
} from "@opentelemetry/api";
import {
  setTelemetryBridge,
  type AgentAccounting,
  type ChannelInbound,
} from "@rome-os/app-runtime";
import { getBuildInfo } from "./build-info.js";
import { currentSessionId, runWithSession } from "./telemetry-context.js";
import { resolveInstanceSlug, runningInsideDocker } from "./instance/runtime.js";
import { createLogger } from "./logger.js";
import { loadLocalTelemetryConfig, type LocalTelemetryConfig } from "./local-telemetry/config.js";
import {
  createLocalTelemetry,
  LOCAL_TELEMETRY_FILE,
  type LocalTelemetry,
} from "./local-telemetry/index.js";
import { getProfileDir } from "./paths.js";

const SERVICE_NAME = "rome";
const METER_NAME = "rome";

// Default OTLP target inside the Rome dev container: the rome-obs singleton,
// reachable via the shared rome-edge network (see infra/observability/
// compose.yml). Prod overrides with a Rome-Cloud-injected endpoint.
const IN_CONTAINER_DEFAULT_ENDPOINT = "http://rome-obs:4318";

let sdk: NodeSDK | undefined;
let metricsExported = false;

export function resolveTelemetryEndpoint(
  env: NodeJS.ProcessEnv = process.env,
  insideDocker = runningInsideDocker(),
): string | undefined {
  const fromEnv = env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (fromEnv) return fromEnv;
  if (insideDocker && (env.NODE_ENV ?? "development") !== "production") {
    return IN_CONTAINER_DEFAULT_ENDPOINT;
  }
  return undefined;
}

function resolveInstanceId(): string {
  return resolveInstanceSlug() ?? "unknown";
}

function resolveEnvironment(): string {
  // deployment.environment mirrors NODE_ENV — "development" in dev,
  // "production" in prod. No separate env var needed.
  return process.env.NODE_ENV ?? "development";
}

/**
 * Build the resource attributes Rome injects at init. `initTelemetry()`
 * serializes these into `OTEL_RESOURCE_ATTRIBUTES` for NodeSDK's envDetector.
 */
export function buildResourceAttributes(
  version: string | null = getBuildInfo().version,
): Record<string, string> {
  return {
    "service.name": SERVICE_NAME,
    "service.instance.id": resolveInstanceId(),
    "deployment.environment": resolveEnvironment(),
    ...(version ? { "service.version": version } : {}),
  };
}

function serializeResourceAttributes(attrs: Record<string, string>): string {
  return Object.entries(attrs)
    .map(([k, v]) => `${k}=${v}`)
    .join(",");
}

/** Which Rome process emits a record. The local copy stores it on every row. */
export type TelemetryProcessRole = "main" | "worker" | "daemon";

export function initTelemetry(processRole: TelemetryProcessRole = "main"): void {
  // The action-worker bootstrap initializes telemetry before loading the worker
  // runtime, whose dependency graph includes pg. Keep this idempotent because
  // the runtime also calls initTelemetry() as a defensive fallback.
  if (sdk) return;

  diag.setLogger(new DiagConsoleLogger(), DiagLogLevel.WARN);

  const endpoint = resolveTelemetryEndpoint();
  const local = startLocalTelemetry(processRole);

  if (!endpoint && !local) {
    diag.info("OTEL endpoint unresolved and local telemetry off, telemetry disabled");
    return;
  }

  // Standard OTEL semantic attributes. `service.instance.id` is the shared
  // partition key across dev (worktree slug) and prod (tenant slug); the
  // coding agent and operators both scope queries against it. NodeSDK's
  // default envDetector picks these up from OTEL_RESOURCE_ATTRIBUTES.
  const serialized = serializeResourceAttributes(buildResourceAttributes());
  const existing = process.env.OTEL_RESOURCE_ATTRIBUTES;
  process.env.OTEL_RESOURCE_ATTRIBUTES = existing ? `${existing},${serialized}` : serialized;
  process.env.OTEL_SERVICE_NAME = SERVICE_NAME;

  const spanProcessors: SpanProcessor[] = [];
  const logRecordProcessors: LogRecordProcessor[] = [];
  // An empty list, not an absent one: NodeSDK reads exporters from the
  // environment when a list is absent.
  const metricReaders: MetricReader[] = [];
  if (endpoint) {
    spanProcessors.push(
      new BatchSpanProcessor(new OTLPTraceExporter({ url: `${endpoint}/v1/traces` })),
    );
    logRecordProcessors.push(
      new BatchLogRecordProcessor(new OTLPLogExporter({ url: `${endpoint}/v1/logs` })),
    );
    metricReaders.push(
      new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter({ url: `${endpoint}/v1/metrics` }),
        exportIntervalMillis: 15_000,
      }),
    );
    metricsExported = true;
  }
  if (local) {
    spanProcessors.push(local.spanProcessor);
    logRecordProcessors.push(local.logProcessor);
  }

  sdk = new NodeSDK({
    metricReaders,
    logRecordProcessors,
    spanProcessors,
    // Auto-instrumentation costs about a second of CPU in every process,
    // action workers included. Without an endpoint, the local copy keeps Rome's
    // own spans and logs only.
    instrumentations: endpoint
      ? [
          getNodeAutoInstrumentations({
            "@opentelemetry/instrumentation-http": {
              ignoreIncomingRequestHook: (req) => isMcpCallback(req.url),
            },
            // The runtime-node instrumentation is the sole source of the
            // `v8js.*` and `nodejs.eventloop.*` gauges. It samples on a fixed
            // timer regardless of activity, so it dominates metric ingestion
            // while nothing downstream queries it. Disable it; all other
            // auto-instrumentations (HTTP, etc.) and Rome's own metrics stay on.
            "@opentelemetry/instrumentation-runtime-node": { enabled: false },
          }),
        ]
      : [],
  });

  sdk.start();
}

function startLocalTelemetry(processRole: TelemetryProcessRole): LocalTelemetry | undefined {
  // diag, not createLogger: a record about the local copy would loop back into it.
  const report = (message: string) => diag.warn(message);
  let config: LocalTelemetryConfig;
  try {
    config = loadLocalTelemetryConfig();
  } catch (err) {
    report(`local telemetry disabled: ${String(err)}`);
    return undefined;
  }
  if (!config.enabled) return undefined;
  return createLocalTelemetry({
    path: join(getProfileDir(), LOCAL_TELEMETRY_FILE),
    processRole,
    retentionDays: config.retentionDays,
    maxMegabytes: config.maxMegabytes,
    slowSpanMs: config.slowSpanMs,
    // One process cleans up. Workers come and go, and the daemon does not run
    // on every install.
    prune: processRole === "main",
    report,
  });
}

let eventLoopDelay: IntervalHistogram | undefined;

/**
 * Export the main process's worst event-loop delay in each metric export
 * window as `rome.eventloop.delay.max`. A synchronous handler that holds the
 * loop for seconds shows up here even when no span or log names it (#2144).
 * One series, unlike the runtime-node instrumentation disabled above. Call
 * once from main after `initTelemetry()`; a no-op when no OTLP endpoint is set.
 */
export function startEventLoopDelayMetric(): void {
  if (!metricsExported || eventLoopDelay) return;
  const histogram = monitorEventLoopDelay();
  histogram.enable();
  eventLoopDelay = histogram;
  apiMetrics
    .getMeter(METER_NAME)
    .createObservableGauge("rome.eventloop.delay.max", {
      unit: "ms",
      description: "Longest main-process event-loop delay since the previous export.",
    })
    .addCallback((result) => {
      result.observe(histogram.max / 1e6);
      histogram.reset();
    });
}

export function getTracer(name: string): Tracer {
  return trace.getTracer(name);
}

/**
 * Start a Rome-convention span: the current session id (from
 * `telemetry-context`) is stamped automatically, any caller-provided
 * attributes are merged, and exceptions are recorded with `ERROR` status.
 * Use for call-and-return work. For generator bodies, create a span with
 * `getTracer("rome").startSpan(...)` directly so you can control the
 * lifetime across yields.
 */
export async function withRomeSpan<T>(
  name: string,
  attrs: Attributes,
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  const tracer = getTracer("rome");
  return tracer.startActiveSpan(name, { attributes: attrs }, async (span) => {
    const sessionId = currentSessionId();
    if (sessionId) span.setAttribute("session.id", sessionId);
    try {
      return await fn(span);
    } catch (err) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: String(err) });
      if (err instanceof Error) span.recordException(err);
      throw err;
    } finally {
      span.end();
    }
  });
}

/**
 * Create a detached span for long-lived work (e.g., an async generator
 * whose lifetime spans many yields). The caller must call
 * `span.end()` and `span.recordException()` / `setStatus(ERROR)` on failure.
 * Session id is stamped at creation time.
 */
export function startRomeSpan(name: string, attrs: Attributes = {}): Span {
  const tracer = getTracer("rome");
  const span = tracer.startSpan(name, { attributes: attrs });
  const sessionId = currentSessionId();
  if (sessionId) span.setAttribute("session.id", sessionId);
  return span;
}

/**
 * Run `fn` with tracing suppressed: no span starts inside it, including the
 * HTTP, undici and TCP spans auto-instrumentation records for outgoing calls,
 * and no trace context propagates from it.
 *
 * Use for credential-bearing remote MCP requests or a readiness poll whose refused attempts are the expected path
 * while its target starts, and whose caller logs or throws the real failure.
 * Anything `fn` creates that outlives it, such as a client, socket or timer,
 * keeps the suppressed context, so its later calls go untraced too.
 */
export function withTracingSuppressed<T>(fn: () => Promise<T>): Promise<T> {
  return context.with(suppressTracing(context.active()), fn);
}

/**
 * Thin wrapper over `withRomeSpan` for hook instrumentation. Emits a
 * `hook:{hookName}` span with `hook.name` already populated.
 */
export function wrapHookSpan<T>(
  hookName: string,
  attrs: Attributes,
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  return withRomeSpan(`hook:${hookName}`, { "hook.name": hookName, ...attrs }, fn);
}

const channelInboundLog = createLogger("channels");

/**
 * Emit the one log record for an inbound message, carrying its content. The
 * record keeps its stored text, "channel message received", so queries over
 * earlier logs still match. `createLogger` mirrors it to `otel_logs`,
 * and the OTEL logger stamps the active span context, so call this inside
 * whatever span covers the delivery. Two boundaries emit it: the webchat
 * accepted-turn boundary in `api/routes/webchat.ts`, and
 * `withInboundSpans` for every message the `channel-message` hook hears.
 */
export function logInboundMessage(msg: {
  channel: string;
  threadId: string;
  channelUserId: string;
  messageId: string;
  text: string;
}): void {
  channelInboundLog.info("channel message received", {
    channel: msg.channel,
    threadId: msg.threadId,
    channelUserId: msg.channelUserId,
    messageId: msg.messageId,
    text: msg.text,
  });
}

/**
 * `channels` with each inbound port instrumented for the hook named
 * `hookName`. Every event a subscriber handles runs in a
 * `channel:{name}.handle` → `hook:{hookName}` span pair, and emits one
 * inbound-message log record (see `logInboundMessage`) linked to the
 * channel span. A handler that throws marks both spans as errors and still
 * throws to the channel.
 *
 * Only the subscriptions taken through the returned channels are
 * instrumented, so hand them to the one subscriber whose handling the spans
 * describe. A second instrumented subscriber logs each message a second time.
 */
export function withInboundSpans<
  C extends { readonly name: string; readonly inbound: ChannelInbound | null },
>(channels: readonly C[], hookName: string): C[] {
  return channels.map((channel) => {
    const inbound = channel.inbound;
    if (!inbound) return channel;
    const name = channel.name;
    const instrumented: ChannelInbound = {
      subscribe: (handler) =>
        inbound.subscribe((event) => {
          const { message } = event;
          return withRomeSpan(
            `channel:${name}.handle`,
            {
              "channel.name": name,
              "channel.thread_id": message.chatId,
              "channel.user_id": message.senderId,
            },
            () => {
              logInboundMessage({
                channel: name,
                threadId: message.chatId,
                channelUserId: message.senderId,
                messageId: message.messageId,
                text: message.text,
              });
              return wrapHookSpan(hookName, { "channel.name": name }, () => handler(event));
            },
          );
        }),
      get media() {
        return inbound.media;
      },
    };
    return { ...channel, inbound: instrumented } as C;
  });
}

export async function shutdown(): Promise<void> {
  eventLoopDelay?.disable();
  if (sdk) {
    await sdk.shutdown();
  }
}

// Register telemetry impls with the SDK bridge so apps can call
// `withRomeSpan` / `startRomeSpan` / `runWithSession` / `currentSessionId`
// from `@rome-os/app-runtime` without depending on `@opentelemetry/api`.
// Registered at module load — no OTEL init is required for session
// propagation and no-op spans to work.
setTelemetryBridge({
  withRomeSpan: (name, attrs, fn) => withRomeSpan(name, attrs as Attributes, fn),
  startRomeSpan: (name, attrs = {}) => {
    startRomeSpan(name, attrs as Attributes).end();
  },
  currentSessionId,
  runWithSession,
});

// Metric instruments (lazy-init, cached).
//
// Instruments are created on first use rather than at module import time so
// tests (and other consumers that never call `initTelemetry()`) can safely
// import this module without triggering MeterProvider initialisation. The
// metrics API in `@opentelemetry/api` degrades to no-op recorders when no
// MeterProvider is installed, so the calls below are always safe.

function lazyDurationHistogram(name: string, description: string): () => Histogram {
  let cached: Histogram | undefined;
  return () => {
    if (!cached) {
      cached = apiMetrics.getMeter(METER_NAME).createHistogram(name, { unit: "ms", description });
    }
    return cached;
  };
}

function lazyCounter(name: string, description: string): () => Counter {
  let cached: Counter | undefined;
  return () => {
    if (!cached) {
      cached = apiMetrics.getMeter(METER_NAME).createCounter(name, { description });
    }
    return cached;
  };
}

export const modelTurnDurationMetric = lazyDurationHistogram(
  "rome.model.turn.duration",
  "Wall-clock duration of a single SDK query (one Rome turn).",
);

export const modelTokensMetric = lazyCounter(
  "rome.model.tokens",
  'Token count per model call, labelled by direction ("in"|"out"), model id, agent, and optional Rome Cloud App Store listing id.',
);

export interface ModelMetricAttribution {
  agentName?: string;
  /** Full logical Rome Cloud listing id, e.g. `@publisher/app`; absent for local apps. */
  appStoreListingId?: string;
}

export function modelTokenMetricAttributes(
  model: string,
  direction: "in" | "out",
  attribution: ModelMetricAttribution,
): Attributes {
  return {
    model,
    direction,
    ...(attribution.agentName ? { "agent.name": attribution.agentName } : {}),
    ...(attribution.appStoreListingId ? { "rome.app.id": attribution.appStoreListingId } : {}),
  };
}

/** Record a turn's duration and tokens from its accounting, attributed by the run. */
export function recordModelTurnMetrics(
  accounting: AgentAccounting | undefined,
  attribution: ModelMetricAttribution,
): void {
  if (!accounting) return;
  const { model, durationMs, usage } = accounting;
  if (typeof durationMs === "number" && Number.isFinite(durationMs)) {
    modelTurnDurationMetric().record(durationMs, { model });
  }
  const tokens = modelTokensMetric();
  // Cache reads and writes are billed on the input path, and the "in" series
  // shows the total input work sent.
  const inTokens = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  if (inTokens > 0) tokens.add(inTokens, modelTokenMetricAttributes(model, "in", attribution));
  if (usage.outputTokens > 0) {
    tokens.add(usage.outputTokens, modelTokenMetricAttributes(model, "out", attribution));
  }
}

export const actionDurationMetric = lazyDurationHistogram(
  "rome.action.duration",
  "Duration of a single action execution, labelled by action name.",
);

export const hookDurationMetric = lazyDurationHistogram(
  "rome.hook.duration",
  "Duration of a single hook invocation, labelled by hook name.",
);

export const sessionDurationMetric = lazyDurationHistogram(
  "rome.session.duration",
  "Total wall-clock duration of an agent run (session).",
);

// Summon / subagent latency instruments — root-cause the 20s+ summon.
//
// A blocking summon stacks cold starts in series: fork the action worker →
// acquire a fresh agent session → spawn the provider CLI subprocess → uncached
// first token. The four instruments below split that envelope so a trace/
// dashboard names the dominant phase instead of leaving it inside the gaps
// between the existing `action:* → summon:* → agent:* → model.turn` spans.

export const actionWorkerStartupMetric = lazyDurationHistogram(
  "rome.action.worker.startup",
  "Elapsed from the parent's fork() to the action worker running its body " +
    "(the Node/tsx cold-start cost), labelled by action.",
);

export const sessionAcquireMetric = lazyCounter(
  "rome.session.acquire",
  'Agent-session acquire outcomes, labelled by outcome ("reuse"|"cold"|' +
    '"reopen"|"coalesced"), agent, and is_subagent. A high cold rate for ' +
    "subagents means the keep-alive cache is being defeated by a fresh key.",
);

export const modelSessionOpenMetric = lazyDurationHistogram(
  "rome.model.session.open",
  "Duration of ModelProvider.openSession() — the provider CLI subprocess " +
    "spawn + tool-catalog/system-prompt assembly, labelled by provider and resumed.",
);

export const modelTurnTtftMetric = lazyDurationHistogram(
  "rome.model.turn.ttft",
  "Time from turn start to the first streamed event (time-to-first-token), " +
    "labelled by model id and is_subagent.",
);

export const conciergeTurnAckMetric = lazyDurationHistogram(
  "rome.concierge.turn.ack",
  "Concierge turn: from the owner's send (or Rome's start of the turn) to the " +
    "first sign the owner sees: 👀 working, a reaction or a message.",
);

export const conciergeTurnFirstSayMetric = lazyDurationHistogram(
  "rome.concierge.turn.first_say",
  "Concierge turn: from the owner's send (or Rome's start of the turn) to the " +
    "first message the turn said landing in the chat.",
);

export const conciergeTurnDurationMetric = lazyDurationHistogram(
  "rome.concierge.turn.duration",
  "Concierge turn: from the owner's send (or Rome's start of the turn) to its end.",
);

/** What a timed Concierge turn reports to the metrics (concierge/turn-timing.ts). */
export interface ConciergeTurnMetricFacts {
  trigger: string;
  model: string | null;
  effort: string | null;
  session: string | null;
  ackMs: number | null;
  firstSayMs: number | null;
  durationMs: number;
}

/**
 * Records a Concierge turn's timings, labelled by trigger (guardian or
 * system), model, effort and whether its session was warm or cold.
 */
export function recordConciergeTurnMetrics(facts: ConciergeTurnMetricFacts): void {
  const attributes: Attributes = {
    trigger: facts.trigger,
    "model.id": facts.model ?? "unknown",
    effort: facts.effort ?? "default",
    session: facts.session ?? "unknown",
  };
  if (facts.ackMs !== null) conciergeTurnAckMetric().record(facts.ackMs, attributes);
  if (facts.firstSayMs !== null) {
    conciergeTurnFirstSayMetric().record(facts.firstSayMs, attributes);
  }
  conciergeTurnDurationMetric().record(facts.durationMs, attributes);
}

export const appSdkDeprecatedUsesMetric = lazyCounter(
  "rome.app_sdk.deprecated_uses",
  "Uses of a symbol the app SDK keeps only as deprecated, labelled by symbol " +
    "(rome.app_sdk.symbol) and app (rome.app.id).",
);

export const modelPromptCacheMetric = lazyCounter(
  "rome.model.prompt.cache",
  'Prompt-cache outcome per turn ("hit" when cache_read_input_tokens > 0, ' +
    'else "miss"), labelled by model id and is_subagent.',
);

/**
 * Record the action-worker cold-start as both a `worker.startup` span (nested
 * under the parent action trace via the already-restored context) and the
 * `rome.action.worker.startup` histogram. Called from the worker process right
 * after telemetry init, before the action body runs. `forkStartedAt` is the
 * epoch-ms the parent stamped just before `child.send()`; when absent (older
 * payload) we no-op the timing but still open a zero-width span for continuity.
 */
export function recordActionWorkerStartup(
  forkStartedAt: number | undefined,
  actionName: string,
  nowMs: number,
): void {
  if (forkStartedAt === undefined) return;
  const durationMs = Math.max(0, nowMs - forkStartedAt);
  actionWorkerStartupMetric().record(durationMs, { "action.name": actionName });
  // Anchor the span to the true fork instant so the waterfall shows the gap
  // between the parent's `action:*` span and the first body work.
  const span = getTracer("rome").startSpan("worker.startup", {
    attributes: { "action.name": actionName, "worker.startup_ms": durationMs },
    startTime: forkStartedAt,
  });
  span.end(nowMs);
}

// HTTP instrumentation records query strings before the route can redact them.
export function isMcpCallback(url?: string) {
  if (!url) return false;
  try {
    const path = new URL(url, "http://localhost").pathname;
    return /^\/api\/remote-mcp\/callback(?:\/|$)/.test(path);
  } catch {
    return true;
  }
}

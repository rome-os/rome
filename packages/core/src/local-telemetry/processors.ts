// OTel processors that copy log records and slow or failed spans into the local
// telemetry file. Pipeline: docs/architecture/observability.md#local-copy.

import { SpanKind, SpanStatusCode, type HrTime } from "@opentelemetry/api";
import type { LogRecordProcessor, SdkLogRecord } from "@opentelemetry/sdk-logs";
import type { ReadableSpan, SpanProcessor } from "@opentelemetry/sdk-trace-base";
import type { LocalLogRow, LocalSpanRow, LocalTelemetryStore } from "./store.js";

const FLUSH_INTERVAL_MS = 2_000;
const MAX_BATCH_ROWS = 500;
const MAX_BUFFERED_ROWS = 10_000;
/** A longer string attribute is cut to this many characters. */
const MAX_ATTRIBUTE_CHARS = 4_000;

export interface WriterOptions {
  /** Called with a description of rows the writer dropped, at most once a minute. */
  report?: (message: string) => void;
  now?: () => number;
}

/**
 * Buffers rows and writes them in batches. Never throws to the code that
 * emitted the record: a busy file keeps its rows for the next flush, any other
 * write failure drops them, and a full buffer drops new rows.
 *
 * It must not log through `createLogger`: that record would come back here.
 */
export class LocalTelemetryWriter {
  private logs: LocalLogRow[] = [];
  private spans: LocalSpanRow[] = [];
  private timer: NodeJS.Timeout | undefined;
  private dropped = 0;
  private lastReport = 0;
  private closed = false;
  private flushQueued = false;

  constructor(
    private readonly store: Pick<LocalTelemetryStore, "insert" | "close">,
    private readonly options: WriterOptions = {},
  ) {}

  start(): void {
    this.timer ??= setInterval(() => this.flush(), FLUSH_INTERVAL_MS);
    this.timer.unref();
  }

  addLog(row: LocalLogRow): void {
    if (this.admit()) this.logs.push(row);
  }

  addSpan(row: LocalSpanRow): void {
    if (this.admit()) this.spans.push(row);
  }

  flush(): void {
    if (this.closed || (this.logs.length === 0 && this.spans.length === 0)) return;
    const logs = this.logs;
    const spans = this.spans;
    this.logs = [];
    this.spans = [];
    try {
      this.store.insert(logs, spans);
    } catch (err) {
      if (isBusy(err)) {
        // Another process holds the file. Keep the rows, oldest first, so the
        // next flush writes them.
        this.logs = logs.concat(this.logs);
        this.spans = spans.concat(this.spans);
      } else {
        this.drop(logs.length + spans.length, err);
      }
    }
  }

  /** Writes what is buffered and closes the file. Safe to call more than once. */
  shutdown(): void {
    if (this.closed) return;
    clearInterval(this.timer);
    this.flush();
    this.closed = true;
    try {
      this.store.close();
    } catch {
      // Closing a file that failed to write has nothing left to save.
    }
  }

  private admit(): boolean {
    if (this.closed) return false;
    const buffered = this.logs.length + this.spans.length;
    if (buffered >= MAX_BUFFERED_ROWS) {
      this.drop(1);
      return false;
    }
    if (buffered + 1 >= MAX_BATCH_ROWS && !this.flushQueued) {
      this.flushQueued = true;
      queueMicrotask(() => {
        this.flushQueued = false;
        this.flush();
      });
    }
    return true;
  }

  private drop(count: number, err?: unknown): void {
    this.dropped += count;
    const now = (this.options.now ?? Date.now)();
    if (!this.options.report || now - this.lastReport < 60_000) return;
    this.lastReport = now;
    const reason = err === undefined ? "the buffer is full" : String(err);
    this.options.report(`local telemetry dropped ${this.dropped} rows: ${reason}`);
    this.dropped = 0;
  }
}

function isBusy(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && code.startsWith("SQLITE_BUSY");
}

function hrTimeToMs([seconds, nanos]: HrTime): number {
  return seconds * 1_000 + nanos / 1e6;
}

function stringAttribute(attributes: Record<string, unknown>, key: string): string | null {
  const value = attributes[key];
  return typeof value === "string" ? value : null;
}

/** JSON of the attributes left after `omit`, with long strings cut. */
function attributesJson(attributes: Record<string, unknown>, omit: readonly string[]): string {
  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (omit.includes(key) || value === undefined) continue;
    kept[key] =
      typeof value === "string" && value.length > MAX_ATTRIBUTE_CHARS
        ? `${value.slice(0, MAX_ATTRIBUTE_CHARS)}…[truncated]`
        : value;
  }
  return JSON.stringify(kept);
}

const LOG_COLUMN_ATTRIBUTES = ["component", "rome.app.id", "session.id"] as const;

/** Copies every log record. */
export class LocalLogRecordProcessor implements LogRecordProcessor {
  constructor(
    private readonly writer: LocalTelemetryWriter,
    private readonly processRole: string,
  ) {}

  onEmit(record: SdkLogRecord): void {
    const attributes = (record.attributes ?? {}) as Record<string, unknown>;
    const body = record.body;
    this.writer.addLog({
      timestamp: Math.round(hrTimeToMs(record.hrTime)),
      severity: record.severityText ?? "info",
      body: typeof body === "string" ? body : JSON.stringify(body ?? ""),
      component: stringAttribute(attributes, "component"),
      appId: stringAttribute(attributes, "rome.app.id"),
      sessionId: stringAttribute(attributes, "session.id"),
      traceId: record.spanContext?.traceId ?? null,
      spanId: record.spanContext?.spanId ?? null,
      process: this.processRole,
      attributes: attributesJson(attributes, LOG_COLUMN_ATTRIBUTES),
    });
  }

  async forceFlush(): Promise<void> {
    this.writer.flush();
  }

  async shutdown(): Promise<void> {
    this.writer.shutdown();
  }
}

const SPAN_COLUMN_ATTRIBUTES = ["rome.app.id", "session.id"] as const;

/** Copies spans that failed or ran at least `slowSpanMs`. */
export class LocalSpanProcessor implements SpanProcessor {
  constructor(
    private readonly writer: LocalTelemetryWriter,
    private readonly processRole: string,
    private readonly slowSpanMs: number,
  ) {}

  onStart(): void {}

  onEnd(span: ReadableSpan): void {
    const durationMs = hrTimeToMs(span.duration);
    const failed = span.status.code === SpanStatusCode.ERROR;
    if (!failed && durationMs < this.slowSpanMs) return;

    const attributes = span.attributes as Record<string, unknown>;
    const exceptions = span.events
      .filter((event) => event.name === "exception")
      .map((event) => ({
        time: Math.round(hrTimeToMs(event.time)),
        attributes: JSON.parse(attributesJson(event.attributes ?? {}, [])) as unknown,
      }));
    const context = span.spanContext();
    this.writer.addSpan({
      startTime: Math.round(hrTimeToMs(span.startTime)),
      durationMs,
      name: span.name,
      kind: SpanKind[span.kind].toLowerCase(),
      status: failed ? "error" : span.status.code === SpanStatusCode.OK ? "ok" : "unset",
      statusMessage: span.status.message ?? null,
      traceId: context.traceId,
      spanId: context.spanId,
      parentSpanId: span.parentSpanContext?.spanId ?? null,
      appId: stringAttribute(attributes, "rome.app.id"),
      sessionId: stringAttribute(attributes, "session.id"),
      process: this.processRole,
      attributes: attributesJson(attributes, SPAN_COLUMN_ATTRIBUTES),
      events: exceptions.length > 0 ? JSON.stringify(exceptions) : null,
    });
  }

  async forceFlush(): Promise<void> {
    this.writer.flush();
  }

  async shutdown(): Promise<void> {
    this.writer.shutdown();
  }
}

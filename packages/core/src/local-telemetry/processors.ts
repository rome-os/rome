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
const REPORT_INTERVAL_MS = 60_000;

/**
 * Attributes that hold what a person wrote or a model was given, such as an
 * inbound message's `text`. The copy keeps their length, not their words.
 */
export const TEXT_ATTRIBUTES: readonly string[] = [
  "text",
  "promptPreview",
  "input",
  "output",
  "html",
  "subject",
];

export interface WriterOptions {
  /** Called with a description of rows the writer dropped, at most once a minute. */
  report?: (message: string) => void;
  now?: () => number;
}

/**
 * Buffers rows and writes them in batches of at most 500, each in its own
 * transaction. Never throws to the code that emitted the record:
 * - A busy file keeps its rows, and only the next timer tick tries again, so
 *   records that arrive meanwhile never wait on the file.
 * - Any other write failure drops its rows.
 * - A full buffer drops new rows.
 *
 * Drops are reported at most once a minute, and what is left at shutdown.
 * It must not log through `createLogger`: that record would come back here.
 */
export class LocalTelemetryWriter {
  private logs: LocalLogRow[] = [];
  private spans: LocalSpanRow[] = [];
  private timer: NodeJS.Timeout | undefined;
  private readonly dropped = new Map<string, number>();
  private lastReport = Number.NEGATIVE_INFINITY;
  private closed = false;
  private flushQueued = false;
  private waitingForTick = false;
  private owners = 0;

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

  /** Writes the buffer, the timer tick's path. Stops at the first busy write. */
  flush(): void {
    this.waitingForTick = false;
    this.writeBatches();
    this.reportDrops(false);
  }

  /** Records one more processor that writes here. Pair each call with `release`. */
  retain(): void {
    this.owners++;
  }

  /** Ends one processor's use. The last release shuts the writer down. */
  release(): void {
    this.owners--;
    if (this.owners <= 0) this.shutdown();
  }

  /** Writes what is buffered and closes the file. Safe to call more than once. */
  shutdown(): void {
    if (this.closed) return;
    clearInterval(this.timer);
    this.writeBatches();
    this.closed = true;
    const unwritten = this.logs.length + this.spans.length;
    if (unwritten > 0) this.count(unwritten, "the file was busy at shutdown");
    this.logs = [];
    this.spans = [];
    this.reportDrops(true);
    try {
      this.store.close();
    } catch {
      // Closing a file that failed to write has nothing left to save.
    }
  }

  private writeBatches(): void {
    while (!this.closed && this.logs.length + this.spans.length > 0) {
      const logs = this.logs.splice(0, MAX_BATCH_ROWS);
      const spans = this.spans.splice(0, MAX_BATCH_ROWS - logs.length);
      try {
        this.store.insert(logs, spans);
      } catch (err) {
        if (isBusy(err)) {
          // Another process holds the file. Keep the rows, oldest first.
          this.logs = logs.concat(this.logs);
          this.spans = spans.concat(this.spans);
          this.waitingForTick = true;
          return;
        }
        this.count(logs.length + spans.length, String(err));
      }
    }
  }

  private admit(): boolean {
    if (this.closed) return false;
    const buffered = this.logs.length + this.spans.length;
    if (buffered >= MAX_BUFFERED_ROWS) {
      this.count(1, "the buffer is full");
      this.reportDrops(false);
      return false;
    }
    if (buffered + 1 >= MAX_BATCH_ROWS && !this.flushQueued && !this.waitingForTick) {
      this.flushQueued = true;
      queueMicrotask(() => {
        this.flushQueued = false;
        if (!this.waitingForTick) this.writeBatches();
      });
    }
    return true;
  }

  private count(rows: number, reason: string): void {
    this.dropped.set(reason, (this.dropped.get(reason) ?? 0) + rows);
  }

  private reportDrops(force: boolean): void {
    if (this.dropped.size === 0 || !this.options.report) return;
    const now = (this.options.now ?? Date.now)();
    if (!force && now - this.lastReport < REPORT_INTERVAL_MS) return;
    this.lastReport = now;
    const total = [...this.dropped.values()].reduce((sum, n) => sum + n, 0);
    const reasons = [...this.dropped].map(([reason, n]) => `${n}: ${reason}`).join("; ");
    this.dropped.clear();
    try {
      this.options.report(`local telemetry dropped ${total} rows (${reasons})`);
    } catch {
      // A reporter that fails has nowhere left to report to.
    }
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

/**
 * JSON of the attributes left after `omit`, with each `TEXT_ATTRIBUTES` value
 * replaced by its length and long strings cut, also inside arrays and objects.
 */
function attributesJson(attributes: Record<string, unknown>, omit: readonly string[]): string {
  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (omit.includes(key) || value === undefined) continue;
    kept[key] =
      TEXT_ATTRIBUTES.includes(key) && typeof value === "string"
        ? `[hidden: ${value.length} characters]`
        : limitStrings(value, 0);
  }
  return JSON.stringify(kept);
}

const MAX_DEPTH = 5;

function limitStrings(value: unknown, depth: number): unknown {
  if (typeof value === "string") {
    return value.length > MAX_ATTRIBUTE_CHARS
      ? `${value.slice(0, MAX_ATTRIBUTE_CHARS)}…[truncated]`
      : value;
  }
  if (depth >= MAX_DEPTH || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => limitStrings(item, depth + 1));
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, limitStrings(item, depth + 1)]),
  );
}

const LOG_COLUMN_ATTRIBUTES = ["component", "rome.app.id", "session.id"] as const;

/** Copies every log record. */
export class LocalLogRecordProcessor implements LogRecordProcessor {
  private released = false;

  constructor(
    private readonly writer: LocalTelemetryWriter,
    private readonly processRole: string,
  ) {
    writer.retain();
  }

  onEmit(record: SdkLogRecord): void {
    const attributes = (record.attributes ?? {}) as Record<string, unknown>;
    const body = record.body;
    this.writer.addLog({
      timestamp: Math.round(hrTimeToMs(record.hrTime)),
      severity: record.severityText ?? "info",
      body: limitStrings(typeof body === "string" ? body : JSON.stringify(body ?? ""), 0) as string,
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

  /** Releases the shared writer, which closes when every processor has shut down. */
  async shutdown(): Promise<void> {
    if (this.released) return;
    this.released = true;
    this.writer.release();
  }
}

const SPAN_COLUMN_ATTRIBUTES = ["rome.app.id", "session.id"] as const;

/** Copies spans that failed or ran at least `slowSpanMs`. */
export class LocalSpanProcessor implements SpanProcessor {
  private released = false;

  constructor(
    private readonly writer: LocalTelemetryWriter,
    private readonly processRole: string,
    private readonly slowSpanMs: number,
  ) {
    writer.retain();
  }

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

  /** Releases the shared writer, which closes when every processor has shut down. */
  async shutdown(): Promise<void> {
    if (this.released) return;
    this.released = true;
    this.writer.release();
  }
}

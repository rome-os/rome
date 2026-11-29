import { describe, expect, it, rs } from "@rstest/core";
import { SpanKind, SpanStatusCode } from "@opentelemetry/api";
import type { SdkLogRecord } from "@opentelemetry/sdk-logs";
import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";
import { LocalLogRecordProcessor, LocalSpanProcessor, LocalTelemetryWriter } from "./processors.js";
import type { LocalLogRow, LocalSpanRow } from "./store.js";

function fakeStore() {
  const logs: LocalLogRow[] = [];
  const spans: LocalSpanRow[] = [];
  return {
    logs,
    spans,
    insert: rs.fn((l: readonly LocalLogRow[], s: readonly LocalSpanRow[]) => {
      logs.push(...l);
      spans.push(...s);
    }),
    close: rs.fn(),
  };
}

function busyError(): Error {
  return Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
}

function logRecord(overrides: Partial<SdkLogRecord> = {}): SdkLogRecord {
  return {
    hrTime: [1_700_000_000, 500_000_000],
    severityText: "error",
    body: "database is locked",
    attributes: {
      component: "usage-reporter",
      "rome.app.id": "example-app",
      "session.id": "sess-1",
      error: "database is locked",
    },
    spanContext: { traceId: "trace-1", spanId: "span-1", traceFlags: 1 },
    ...overrides,
  } as unknown as SdkLogRecord;
}

function span(durationMs: number, overrides: Partial<ReadableSpan> = {}): ReadableSpan {
  return {
    name: "action:example-app:execute_job",
    kind: SpanKind.INTERNAL,
    spanContext: () => ({ traceId: "trace-1", spanId: "span-2", traceFlags: 1 }),
    parentSpanContext: { traceId: "trace-1", spanId: "span-1", traceFlags: 1 },
    startTime: [1_700_000_000, 0],
    duration: [Math.floor(durationMs / 1_000), (durationMs % 1_000) * 1e6],
    status: { code: SpanStatusCode.UNSET },
    attributes: { "rome.app.id": "example-app", "action.name": "execute_job" },
    events: [],
    ...overrides,
  } as unknown as ReadableSpan;
}

describe("LocalTelemetryWriter", () => {
  it("keeps rows for the next flush when the file is busy", () => {
    const store = fakeStore();
    store.insert.mockImplementationOnce(() => {
      throw busyError();
    });
    const writer = new LocalTelemetryWriter(store);
    const processor = new LocalLogRecordProcessor(writer, "main");

    processor.onEmit(logRecord());
    writer.flush();
    expect(store.logs).toHaveLength(0);

    writer.flush();
    expect(store.logs).toHaveLength(1);
  });

  it("drops rows on other write failures, reports once, and never throws", () => {
    const store = fakeStore();
    store.insert.mockImplementation(() => {
      throw Object.assign(new Error("disk full"), { code: "SQLITE_FULL" });
    });
    const report = rs.fn();
    const writer = new LocalTelemetryWriter(store, { report, now: () => 120_000 });
    const processor = new LocalLogRecordProcessor(writer, "main");

    processor.onEmit(logRecord());
    expect(() => writer.flush()).not.toThrow();
    processor.onEmit(logRecord());
    writer.flush();

    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0][0]).toContain("dropped 1 rows");
  });

  it("writes what is buffered on shutdown, closes once, and ignores later records", () => {
    const store = fakeStore();
    const writer = new LocalTelemetryWriter(store);
    const processor = new LocalLogRecordProcessor(writer, "main");

    processor.onEmit(logRecord());
    writer.shutdown();
    writer.shutdown();
    processor.onEmit(logRecord());
    writer.flush();

    expect(store.logs).toHaveLength(1);
    expect(store.close).toHaveBeenCalledTimes(1);
  });
});

describe("LocalLogRecordProcessor", () => {
  it("maps a record to a row and keeps the other attributes as JSON", () => {
    const store = fakeStore();
    const writer = new LocalTelemetryWriter(store);
    new LocalLogRecordProcessor(writer, "worker").onEmit(logRecord());
    writer.flush();

    expect(store.logs).toEqual([
      {
        timestamp: 1_700_000_000_500,
        severity: "error",
        body: "database is locked",
        component: "usage-reporter",
        appId: "example-app",
        sessionId: "sess-1",
        traceId: "trace-1",
        spanId: "span-1",
        process: "worker",
        attributes: JSON.stringify({ error: "database is locked" }),
      },
    ]);
  });

  it("cuts a long string attribute", () => {
    const store = fakeStore();
    const writer = new LocalTelemetryWriter(store);
    new LocalLogRecordProcessor(writer, "main").onEmit(
      logRecord({ attributes: { text: "y".repeat(10_000) } }),
    );
    writer.flush();

    const attributes = JSON.parse(store.logs[0].attributes) as { text: string };
    expect(attributes.text.length).toBeLessThan(4_100);
    expect(attributes.text.endsWith("…[truncated]")).toBe(true);
  });
});

describe("LocalSpanProcessor", () => {
  it("copies a slow span and skips a fast one", () => {
    const store = fakeStore();
    const writer = new LocalTelemetryWriter(store);
    const processor = new LocalSpanProcessor(writer, "worker", 1_000);

    processor.onEnd(span(999));
    processor.onEnd(span(90_000));
    writer.flush();

    expect(store.spans).toHaveLength(1);
    expect(store.spans[0]).toMatchObject({
      durationMs: 90_000,
      name: "action:example-app:execute_job",
      kind: "internal",
      status: "unset",
      parentSpanId: "span-1",
      appId: "example-app",
      process: "worker",
      attributes: JSON.stringify({ "action.name": "execute_job" }),
      events: null,
    });
  });

  it("copies a fast span that failed, with its exception events", () => {
    const store = fakeStore();
    const writer = new LocalTelemetryWriter(store);
    const processor = new LocalSpanProcessor(writer, "main", 1_000);

    processor.onEnd(
      span(5, {
        status: { code: SpanStatusCode.ERROR, message: "database is locked" },
        events: [
          {
            name: "exception",
            time: [1_700_000_000, 5_000_000],
            attributes: { "exception.message": "database is locked" },
          },
        ],
      }),
    );
    writer.flush();

    expect(store.spans).toHaveLength(1);
    expect(store.spans[0].status).toBe("error");
    expect(store.spans[0].statusMessage).toBe("database is locked");
    expect(JSON.parse(store.spans[0].events ?? "null")).toEqual([
      { time: 1_700_000_000_005, attributes: { "exception.message": "database is locked" } },
    ]);
  });
});

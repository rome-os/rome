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

describe("LocalTelemetryWriter under contention", () => {
  const flushMicrotasks = () => new Promise<void>((resolve) => setImmediate(resolve));

  it("waits for the next timer tick after a busy write, however many records arrive", async () => {
    const store = fakeStore();
    store.insert.mockImplementation(() => {
      throw busyError();
    });
    const writer = new LocalTelemetryWriter(store);
    const processor = new LocalLogRecordProcessor(writer, "main");

    for (let i = 0; i < 600; i++) processor.onEmit(logRecord());
    await flushMicrotasks();
    for (let i = 0; i < 20; i++) {
      processor.onEmit(logRecord());
      await flushMicrotasks();
    }
    expect(store.insert).toHaveBeenCalledTimes(1);

    store.insert.mockImplementation((l: readonly LocalLogRow[], sp: readonly LocalSpanRow[]) => {
      store.logs.push(...l);
      store.spans.push(...sp);
    });
    writer.flush();
    expect(store.logs).toHaveLength(620);
  });

  it("writes at most 500 rows per transaction", () => {
    const store = fakeStore();
    const writer = new LocalTelemetryWriter(store);
    const processor = new LocalLogRecordProcessor(writer, "main");
    store.insert.mockClear();

    for (let i = 0; i < 1_200; i++) processor.onEmit(logRecord());
    writer.flush();

    const sizes = store.insert.mock.calls.map(([l, sp]) => l.length + sp.length);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(500);
    expect(store.logs).toHaveLength(1_200);
  });

  it("never throws when the reporter throws", () => {
    const store = fakeStore();
    store.insert.mockImplementation(() => {
      throw Object.assign(new Error("disk full"), { code: "SQLITE_FULL" });
    });
    const writer = new LocalTelemetryWriter(store, {
      report: () => {
        throw new Error("stderr closed");
      },
    });
    const processor = new LocalLogRecordProcessor(writer, "main");

    processor.onEmit(logRecord());
    expect(() => writer.flush()).not.toThrow();
    expect(() => {
      for (let i = 0; i < 10_001; i++) processor.onEmit(logRecord());
    }).not.toThrow();
  });

  it("reports drops held back by the one-a-minute limit on a later tick and at shutdown", () => {
    const store = fakeStore();
    let now = 120_000;
    store.insert.mockImplementation(() => {
      throw Object.assign(new Error("disk full"), { code: "SQLITE_FULL" });
    });
    const report = rs.fn();
    const writer = new LocalTelemetryWriter(store, { report, now: () => now });
    const processor = new LocalLogRecordProcessor(writer, "main");

    processor.onEmit(logRecord());
    writer.flush();
    processor.onEmit(logRecord());
    writer.flush();
    expect(report).toHaveBeenCalledTimes(1);

    now += 61_000;
    writer.flush();
    expect(report).toHaveBeenCalledTimes(2);
    expect(report.mock.calls[1][0]).toContain("dropped 1 rows");

    processor.onEmit(logRecord());
    writer.shutdown();
    expect(report).toHaveBeenCalledTimes(3);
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

  it("cuts long strings inside arrays and nested values", () => {
    const store = fakeStore();
    const writer = new LocalTelemetryWriter(store);
    new LocalLogRecordProcessor(writer, "main").onEmit(
      logRecord({
        attributes: { list: ["z".repeat(10_000)], nested: { deep: "w".repeat(10_000) } },
      }),
    );
    writer.flush();

    const attributes = JSON.parse(store.logs[0].attributes) as {
      list: string[];
      nested: { deep: string };
    };
    expect(attributes.list[0].length).toBeLessThan(4_100);
    expect(attributes.nested.deep.length).toBeLessThan(4_100);
  });

  it("keeps the length of what a person wrote but not the words", () => {
    const store = fakeStore();
    const writer = new LocalTelemetryWriter(store);
    new LocalLogRecordProcessor(writer, "main").onEmit(
      logRecord({ attributes: { channel: "telegram", text: "my code is 1234" } }),
    );
    writer.flush();

    expect(JSON.parse(store.logs[0].attributes)).toEqual({
      channel: "telegram",
      text: "[hidden: 15 characters]",
    });
  });

  it("cuts a long message body", () => {
    const store = fakeStore();
    const writer = new LocalTelemetryWriter(store);
    new LocalLogRecordProcessor(writer, "main").onEmit(logRecord({ body: "b".repeat(10_000) }));
    writer.flush();

    expect(store.logs[0].body.length).toBeLessThan(4_100);
  });

  it("cuts a long string attribute", () => {
    const store = fakeStore();
    const writer = new LocalTelemetryWriter(store);
    new LocalLogRecordProcessor(writer, "main").onEmit(
      logRecord({ attributes: { detail: "y".repeat(10_000) } }),
    );
    writer.flush();

    const attributes = JSON.parse(store.logs[0].attributes) as { detail: string };
    expect(attributes.detail.length).toBeLessThan(4_100);
    expect(attributes.detail.endsWith("…[truncated]")).toBe(true);
  });
});

describe("processors sharing one writer", () => {
  it("keeps writing spans after the log processor shuts down, and closes once both have", async () => {
    const store = fakeStore();
    const writer = new LocalTelemetryWriter(store);
    const logs = new LocalLogRecordProcessor(writer, "main");
    const spans = new LocalSpanProcessor(writer, "main", 1_000);

    await logs.shutdown();
    spans.onEnd(span(90_000));
    expect(store.close).not.toHaveBeenCalled();
    await spans.shutdown();

    expect(store.spans).toHaveLength(1);
    expect(store.close).toHaveBeenCalledTimes(1);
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

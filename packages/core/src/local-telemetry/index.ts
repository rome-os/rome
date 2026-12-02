// Local copy of this instance's telemetry. Pipeline and retention:
// docs/architecture/observability.md#local-copy.

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { LogRecordProcessor } from "@opentelemetry/sdk-logs";
import type { SpanProcessor } from "@opentelemetry/sdk-trace-base";
import { LocalLogRecordProcessor, LocalSpanProcessor, LocalTelemetryWriter } from "./processors.js";
import { LocalTelemetryStore } from "./store.js";

export { LocalTelemetryStore } from "./store.js";
export type { LocalLogRow, LocalSpanRow } from "./store.js";

/** The local telemetry file's name in the profile directory. */
export const LOCAL_TELEMETRY_FILE = "telemetry.db";

// The first check runs soon after start, so a process that restarts often
// still trims the file before the next interval comes round.
const FIRST_CHECK_DELAY_MS = 60_000;
// A check reads the file's size, three pragma reads, and cleans up only when
// it is over the cap or a full cleanup is due.
const CHECK_INTERVAL_MS = 10 * 60_000;
const CLEANUP_INTERVAL_MS = 6 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

export interface LocalTelemetryOptions {
  path: string;
  /** Recorded on every row, such as "main", "worker" or "daemon". */
  processRole: string;
  retentionDays: number;
  maxMegabytes: number;
  slowSpanMs: number;
  /** Whether this process deletes old rows. Only one process per instance should. */
  prune: boolean;
  /** Reports a failure. Must not log through `createLogger`, whose records come back here. */
  report: (message: string) => void;
}

export interface LocalTelemetry {
  logProcessor: LogRecordProcessor;
  spanProcessor: SpanProcessor;
}

/**
 * Opens the local telemetry file and returns processors that copy into it.
 * Returns undefined, after reporting why, when the file cannot be opened:
 * the process runs on without a local copy.
 */
export function createLocalTelemetry(options: LocalTelemetryOptions): LocalTelemetry | undefined {
  let store: LocalTelemetryStore;
  try {
    mkdirSync(dirname(options.path), { recursive: true });
    store = LocalTelemetryStore.open(options.path);
  } catch (err) {
    options.report(`local telemetry disabled: cannot open ${options.path}: ${String(err)}`);
    return undefined;
  }

  const cleanup = options.prune ? scheduleCleanup(store, options) : undefined;
  const writer = new LocalTelemetryWriter(
    {
      insert: (logs, spans) => store.insert(logs, spans),
      close: () => {
        cleanup?.stop();
        store.close();
      },
    },
    { report: options.report },
  );
  writer.start();

  return {
    logProcessor: new LocalLogRecordProcessor(writer, options.processRole),
    spanProcessor: new LocalSpanProcessor(writer, options.processRole, options.slowSpanMs),
  };
}

/**
 * Checks the file a minute after start and every 10 minutes after that. A
 * check runs a full cleanup every 6 hours, and in between only when the live
 * data is over the cap. A cleanup deletes one bounded step at a time and
 * yields to the event loop between steps.
 */
function scheduleCleanup(
  store: LocalTelemetryStore,
  options: LocalTelemetryOptions,
): { stop: () => void } {
  const maxBytes = options.maxMegabytes * 1024 * 1024;
  let lastFullCleanup = Number.NEGATIVE_INFINITY;
  let running = false;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let step: NodeJS.Immediate | undefined;

  const runSteps = (now: number) => {
    let deleted: number;
    try {
      deleted = store.pruneStep({ now, retentionMs: options.retentionDays * DAY_MS, maxBytes });
    } catch (err) {
      // A busy file or a full disk: the next check tries again.
      options.report(`local telemetry cleanup failed: ${String(err)}`);
      deleted = 0;
    }
    if (deleted === 0 || stopped) {
      running = false;
      return;
    }
    step = setImmediate(() => runSteps(now));
    step.unref();
  };

  const check = () => {
    if (!running && !stopped) {
      const now = Date.now();
      const due = now - lastFullCleanup >= CLEANUP_INTERVAL_MS;
      let overCap = false;
      try {
        overCap = !due && store.liveBytes() > maxBytes;
      } catch (err) {
        options.report(`local telemetry size check failed: ${String(err)}`);
      }
      if (due || overCap) {
        if (due) lastFullCleanup = now;
        running = true;
        runSteps(now);
      }
    }
    timer = setTimeout(check, CHECK_INTERVAL_MS);
    timer.unref();
  };

  timer = setTimeout(check, FIRST_CHECK_DELAY_MS);
  timer.unref();
  return {
    stop: () => {
      stopped = true;
      clearTimeout(timer);
      if (step) clearImmediate(step);
    },
  };
}

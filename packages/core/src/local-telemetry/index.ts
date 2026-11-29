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

// The first pass runs soon after start, so a process that restarts often
// still trims the file before the next interval comes round.
const FIRST_PRUNE_DELAY_MS = 60_000;
const PRUNE_INTERVAL_MS = 6 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

export interface LocalTelemetryOptions {
  path: string;
  /** Recorded on every row, such as "main", "worker" or "daemon". */
  processRole: string;
  retentionDays: number;
  maxMegabytes: number;
  slowSpanMs: number;
  /** Whether this process deletes old rows. One long-lived process per instance is enough. */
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

  let pruneTimer: NodeJS.Timeout | undefined;
  const writer = new LocalTelemetryWriter(
    {
      insert: (logs, spans) => store.insert(logs, spans),
      close: () => {
        clearTimeout(pruneTimer);
        store.close();
      },
    },
    { report: options.report },
  );
  writer.start();

  if (options.prune) {
    const prune = () => {
      try {
        store.prune({
          now: Date.now(),
          retentionMs: options.retentionDays * DAY_MS,
          maxBytes: options.maxMegabytes * 1024 * 1024,
        });
      } catch (err) {
        // A busy file or a full disk: the next pass tries again.
        options.report(`local telemetry prune failed: ${String(err)}`);
      }
      pruneTimer = setTimeout(prune, PRUNE_INTERVAL_MS);
      pruneTimer.unref();
    };
    pruneTimer = setTimeout(prune, FIRST_PRUNE_DELAY_MS);
    pruneTimer.unref();
  }

  return {
    logProcessor: new LocalLogRecordProcessor(writer, options.processRole),
    spanProcessor: new LocalSpanProcessor(writer, options.processRole, options.slowSpanMs),
  };
}

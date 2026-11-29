// What agents read from this instance's local telemetry copy. How a tool is
// declared: docs/concepts/actions.md#core-agent-tools. Tables:
// docs/observability/schema.md#local-copy.

import { z } from "zod";
import { agentToolsOf, toolError } from "../apps/actions/agent-tool.js";
import { queryLocalTelemetry, TelemetryFileMissingError, TelemetryQueryError } from "./query.js";

export interface TelemetryToolDeps {
  /** The local telemetry file, `telemetry.db` in the profile directory. */
  telemetryPath: string;
}

const agentTool = agentToolsOf<TelemetryToolDeps>();

const DEFAULT_ROWS = 100;
const MAX_ROWS = 500;
const QUERY_TIMEOUT_MS = 10_000;
const MAX_RESULT_CHARS = 100_000;

export const readTelemetry = agentTool({
  name: "system:read_telemetry",
  description:
    "Run one read-only SQL query (SQLite) on this Rome instance's own recent telemetry: every log line and every span that failed or ran at least a second, kept 14 days. Use it to find what failed or ran slowly, and which app or action did it, such as when someone asks why Rome or an app is slow, why something failed, or about \"database is locked\". Tables: logs(timestamp ms, severity, body, component, app_id, session_id, trace_id, span_id, process, attributes JSON) and spans(start_time ms, duration_ms, name, kind, status, status_message, trace_id, span_id, parent_span_id, app_id, session_id, process, attributes JSON, events JSON). A db.transaction span is a database transaction that waited for or held the write lock at least a second: its attributes hold db.lock.held_ms, db.lock.waited_ms and code.stacktrace. Read JSON with attributes ->> '$.key'. Load the system:instance-health skill for the queries to start with.",
  sideEffects: "read-only",
  input: z.object({
    sql: z
      .string()
      .min(1)
      .describe(
        "One SELECT or WITH query. Filter on time, for example timestamp > (unixepoch() - 86400) * 1000 for the last day.",
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_ROWS)
      .optional()
      .describe(`How many rows to return at most. Default ${DEFAULT_ROWS}.`),
    includeText: z
      .boolean()
      .optional()
      .describe(
        "Show what people wrote and what models were given, such as an inbound message's text attribute. Off by default, which shows those attributes as [hidden]. Turn it on only when the words themselves are needed.",
      ),
  }),
  run: async (input, { deps }) => {
    try {
      return {
        ...(await queryLocalTelemetry(deps.telemetryPath, {
          sql: input.sql,
          limit: input.limit ?? DEFAULT_ROWS,
          includeText: input.includeText ?? false,
          timeoutMs: QUERY_TIMEOUT_MS,
          maxChars: MAX_RESULT_CHARS,
        })),
      };
    } catch (err) {
      if (err instanceof TelemetryFileMissingError) {
        return toolError(
          "This instance keeps no local telemetry yet: the copy is turned off (LOCAL_TELEMETRY_ENABLED=false) or has written nothing so far.",
        );
      }
      if (err instanceof TelemetryQueryError) {
        return toolError(`${err.message} Fix the query and call again.`);
      }
      throw err;
    }
  },
});

export const telemetryTools = [readTelemetry];

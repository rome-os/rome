// Local telemetry settings. config.ts validates them with the rest of the
// config at boot. telemetry.ts reads them through this module alone: config.ts
// loads the database modules, and an action worker must start telemetry before
// it loads pg so the pg instrumentation can patch it.

import { z } from "zod";

export const localTelemetryConfigSchema = z
  .object({
    enabled: z
      .enum(["true", "false"])
      .default("true")
      .transform((value) => value === "true"),
    retentionDays: z.coerce.number().int().positive().default(14),
    maxMegabytes: z.coerce.number().int().positive().default(200),
    // A span that runs at least this long is copied even when it succeeds.
    slowSpanMs: z.coerce.number().int().positive().default(1_000),
  })
  .prefault({});

export type LocalTelemetryConfig = z.output<typeof localTelemetryConfigSchema>;

export function localTelemetryRawConfig(env: NodeJS.ProcessEnv): Record<string, unknown> {
  const raw: Record<string, unknown> = {};
  if (env.LOCAL_TELEMETRY_ENABLED !== undefined) raw.enabled = env.LOCAL_TELEMETRY_ENABLED;
  if (env.LOCAL_TELEMETRY_RETENTION_DAYS) raw.retentionDays = env.LOCAL_TELEMETRY_RETENTION_DAYS;
  if (env.LOCAL_TELEMETRY_MAX_MB) raw.maxMegabytes = env.LOCAL_TELEMETRY_MAX_MB;
  if (env.LOCAL_TELEMETRY_SLOW_SPAN_MS) raw.slowSpanMs = env.LOCAL_TELEMETRY_SLOW_SPAN_MS;
  return raw;
}

/**
 * The local telemetry settings alone, for processes that start telemetry
 * before or without the full config. Throws on an invalid value.
 */
export function loadLocalTelemetryConfig(
  env: NodeJS.ProcessEnv = process.env,
): LocalTelemetryConfig {
  const result = localTelemetryConfigSchema.safeParse(localTelemetryRawConfig(env));
  if (!result.success) {
    throw new Error(`Invalid local telemetry configuration:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}

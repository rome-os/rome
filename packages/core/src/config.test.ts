import { describe, it, expect, beforeEach, rs } from "@rstest/core";
import { loadConfig } from "./config.js";
import { loadLocalTelemetryConfig } from "./local-telemetry/config.js";
import { DEFAULT_SQLITE_PATH } from "./db/index.js";

/**
 * Wipe all config-relevant env vars before each test so that
 * `rs.stubEnv()` calls within each test are the only source of config.
 */
const CONFIG_ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "DATABASE_TYPE",
  "SQLITE_PATH",
  "SQLITE_ENCRYPTION_KEY",
  "POSTGRES_CONNECTION_STRING",
  "ROME_ACTION_MAX_WORKERS",
  "ROME_AUTO_COMPACT_WINDOW",
  "ROME_CODEX_API_AUTO_COMPACT_WINDOW",
  "ROME_HOST_EXECUTION_SOCKET",
  "ROME_HOST_EXECUTION_ENABLED",
  "ROME_ENABLE_CDP_AUTOMATION",
  "WEB_PORT",
  "WEB_HOST",
  "INTERNAL_API_PORT",
  "INTERNAL_API_WEBHOOK_API_KEY",
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  "RELAY_DRAIN_URL",
  "RELAY_DRAIN_KEY",
] as const;

beforeEach(() => {
  rs.unstubAllEnvs();
  for (const key of CONFIG_ENV_KEYS) {
    rs.stubEnv(key, undefined as unknown as string);
    delete process.env[key];
  }
});

describe("loadConfig()", () => {
  it("refuses to start without ROME_JWT_SECRET", () => {
    rs.stubEnv("ROME_JWT_SECRET", "");
    expect(() => loadConfig()).toThrow("ROME_JWT_SECRET is required");
  });

  it("disables CDP automation by default", () => {
    expect(loadConfig().cdpAutomationEnabled).toBe(false);
  });

  it.each([
    ["true", true],
    ["false", false],
  ] as const)("parses ROME_ENABLE_CDP_AUTOMATION=%s", (value, enabled) => {
    rs.stubEnv("ROME_ENABLE_CDP_AUTOMATION", value);
    expect(loadConfig().cdpAutomationEnabled).toBe(enabled);
  });

  it.each(["1", "yes", "", "invalid"])("rejects an invalid CDP automation flag: %s", (value) => {
    rs.stubEnv("ROME_ENABLE_CDP_AUTOMATION", value);
    expect(() => loadConfig()).toThrow("Invalid configuration");
  });

  it("disables host execution and leaves its socket unset by default", () => {
    expect(loadConfig()).toMatchObject({ hostExecutionEnabled: false });
    expect(loadConfig().hostExecutionSocket).toBeUndefined();
  });

  it("requires explicit host execution enablement and an absolute socket path", () => {
    rs.stubEnv("ROME_HOST_EXECUTION_ENABLED", "true");
    rs.stubEnv("ROME_HOST_EXECUTION_SOCKET", "/run/rome-host/control.sock");
    expect(loadConfig()).toMatchObject({
      hostExecutionEnabled: true,
      hostExecutionSocket: "/run/rome-host/control.sock",
    });
    rs.stubEnv("ROME_HOST_EXECUTION_ENABLED", "yes");
    expect(() => loadConfig()).toThrow("Invalid configuration");
    rs.stubEnv("ROME_HOST_EXECUTION_ENABLED", "false");
    rs.stubEnv("ROME_HOST_EXECUTION_SOCKET", "https://host.example");
    expect(() => loadConfig()).toThrow("Invalid configuration");
  });
  it("parses valid env and returns typed config", () => {
    rs.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test-key");

    const config = loadConfig();

    expect(config.anthropicApiKey).toBe("sk-ant-test-key");
    expect(config.database.type).toBe("sqlite");
    expect(config.webServer).toEqual({ port: 3000, host: "localhost" });
  });

  it("allows missing ANTHROPIC_API_KEY (optional)", () => {
    const config = loadConfig();
    expect(config.anthropicApiKey).toBeUndefined();
  });

  it("defaults DATABASE_TYPE to 'sqlite'", () => {
    const config = loadConfig();
    expect(config.database.type).toBe("sqlite");
  });

  it("defaults SQLITE_PATH when DATABASE_TYPE=sqlite", () => {
    const config = loadConfig();

    expect(config.database.type).toBe("sqlite");
    if (config.database.type === "sqlite") {
      expect(config.database.sqlitePath).toBe(DEFAULT_SQLITE_PATH);
    }
  });

  it("validates POSTGRES_CONNECTION_STRING is required when DATABASE_TYPE=postgresql", () => {
    rs.stubEnv("DATABASE_TYPE", "postgresql");

    expect(() => loadConfig()).toThrow(
      "POSTGRES_CONNECTION_STRING is required when DATABASE_TYPE=postgresql",
    );
  });

  it("accepts valid postgresql config", () => {
    rs.stubEnv("DATABASE_TYPE", "postgresql");
    rs.stubEnv("POSTGRES_CONNECTION_STRING", "postgresql://localhost:5432/rome");

    const config = loadConfig();

    expect(config.database.type).toBe("postgresql");
    if (config.database.type === "postgresql") {
      expect(config.database.postgresConnectionString).toBe("postgresql://localhost:5432/rome");
    }
  });

  it("accepts a valid ws/wss RELAY_DRAIN_URL with both relay vars set", () => {
    rs.stubEnv("RELAY_DRAIN_URL", "wss://relay.example/c/mb1");
    rs.stubEnv("RELAY_DRAIN_KEY", "secret-key");

    const config = loadConfig();
    expect(config.relay).toEqual({ drainUrl: "wss://relay.example/c/mb1", drainKey: "secret-key" });
  });

  it("rejects a RELAY_DRAIN_URL that is not a ws/wss /c/ drain URL", () => {
    rs.stubEnv("RELAY_DRAIN_URL", "https://relay.example/c/mb1");
    rs.stubEnv("RELAY_DRAIN_KEY", "secret-key");

    expect(() => loadConfig()).toThrow(/Invalid configuration/);
  });

  it("rejects a RELAY_DRAIN_URL without a /c/ mailbox path", () => {
    rs.stubEnv("RELAY_DRAIN_URL", "wss://relay.example/h/mb1");
    rs.stubEnv("RELAY_DRAIN_KEY", "secret-key");

    expect(() => loadConfig()).toThrow(/Invalid configuration/);
  });

  it("rejects a relay seed missing the drain key", () => {
    rs.stubEnv("RELAY_DRAIN_URL", "wss://relay.example/c/mb1");

    expect(() => loadConfig()).toThrow(/Invalid configuration/);
  });

  it("leaves the action-worker process cap to the host unless overridden", () => {
    expect(loadConfig().actionWorkerMaxProcesses).toBeUndefined();

    rs.stubEnv("ROME_ACTION_MAX_WORKERS", "5");
    expect(loadConfig().actionWorkerMaxProcesses).toBe(5);
  });

  it("compacts at 400K tokens unless ROME_AUTO_COMPACT_WINDOW says otherwise", () => {
    expect(loadConfig().autoCompactWindowTokens).toBe(400_000);

    rs.stubEnv("ROME_AUTO_COMPACT_WINDOW", "250000");
    expect(loadConfig().autoCompactWindowTokens).toBe(250_000);
  });

  it.each([
    "99999",
    "1000001",
    "400k",
    "0",
  ])("rejects a ROME_AUTO_COMPACT_WINDOW outside what Claude Code accepts: %s", (value) => {
    rs.stubEnv("ROME_AUTO_COMPACT_WINDOW", value);
    expect(() => loadConfig()).toThrow("Invalid configuration");
  });

  it("compacts Codex on per-token billing at 250K unless ROME_CODEX_API_AUTO_COMPACT_WINDOW says otherwise", () => {
    expect(loadConfig().codexApiAutoCompactWindowTokens).toBe(250_000);

    rs.stubEnv("ROME_CODEX_API_AUTO_COMPACT_WINDOW", "400000");
    expect(loadConfig().codexApiAutoCompactWindowTokens).toBe(400_000);

    rs.stubEnv("ROME_CODEX_API_AUTO_COMPACT_WINDOW", "99999");
    expect(() => loadConfig()).toThrow("Invalid configuration");
  });

  it("accepts custom SQLITE_PATH", () => {
    rs.stubEnv("SQLITE_PATH", "/tmp/test.db");

    expect(loadConfig().database).toMatchObject({ type: "sqlite", sqlitePath: "/tmp/test.db" });
  });

  it("passes through SQLITE_ENCRYPTION_KEY", () => {
    rs.stubEnv("SQLITE_ENCRYPTION_KEY", "secret123");

    expect(loadConfig().database).toMatchObject({ type: "sqlite", encryptionKey: "secret123" });
  });

  it("accepts INTERNAL_API_WEBHOOK_API_KEY", () => {
    rs.stubEnv("INTERNAL_API_WEBHOOK_API_KEY", "whk_test_123");

    const config = loadConfig();

    expect(config.internalApi.webhookApiKey).toBe("whk_test_123");
  });
});

describe("loadLocalTelemetryConfig()", () => {
  it("defaults to on, 14 days, 200 MB and 1 s spans", () => {
    expect(loadLocalTelemetryConfig({})).toEqual({
      enabled: true,
      retentionDays: 14,
      maxMegabytes: 200,
      slowSpanMs: 1_000,
    });
  });

  it("reads the LOCAL_TELEMETRY_* variables", () => {
    expect(
      loadLocalTelemetryConfig({
        LOCAL_TELEMETRY_ENABLED: "false",
        LOCAL_TELEMETRY_RETENTION_DAYS: "7",
        LOCAL_TELEMETRY_MAX_MB: "50",
        LOCAL_TELEMETRY_SLOW_SPAN_MS: "250",
      }),
    ).toEqual({ enabled: false, retentionDays: 7, maxMegabytes: 50, slowSpanMs: 250 });
  });

  it("rejects a value that is not a positive integer", () => {
    expect(() => loadLocalTelemetryConfig({ LOCAL_TELEMETRY_MAX_MB: "0" })).toThrow(
      /Invalid local telemetry configuration/,
    );
  });
});

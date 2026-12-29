import "dotenv/config";
import { z } from "zod";
import { DEFAULT_SQLITE_PATH } from "./db/index.js";
import { localTelemetryConfigSchema, localTelemetryRawConfig } from "./local-telemetry/config.js";

/**
 * A relay drain URL must be a parseable ws/wss URL pointing at a `/c/{mailboxId}`
 * mailbox face. Validated here so a typo in RELAY_DRAIN_URL fails boot loudly
 * rather than being persisted on first boot and wedging the drainer later (env
 * seeding only runs while the setting is absent, so a bad value would stick).
 */
function isWssDrainUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return (u.protocol === "ws:" || u.protocol === "wss:") && u.pathname.startsWith("/c/");
  } catch {
    return false;
  }
}

const configSchema = z.object({
  // Signs guardian and visitor sessions. Provisioning sets it before Rome
  // starts (docs/architecture/process.md), so Rome holds no default.
  jwtSecret: z
    .string({ error: "ROME_JWT_SECRET is required" })
    .min(1, "ROME_JWT_SECRET is required"),

  // Statsig server secret key. When present, feature gates are evaluated
  // against Statsig, keyed on the instance slug. Absent leaves every gate off
  // except those a `FEATURE_GATE_*` env override turns on.
  statsigServerSecretKey: z.string().optional(),

  // LinkedIn inbox poll cadence. Every tick draws a fresh uniform delay in
  // [min, max] so the sync traffic never looks like a metronome to LinkedIn.
  linkedinPollMinMinutes: z.coerce.number().int().positive().default(15),
  linkedinPollMaxMinutes: z.coerce.number().int().positive().default(30),

  // How long a renewed session's predecessor has to write its handoff before
  // a small model writes it from the chat's messages instead
  // (docs/concepts/sessions.md#handoff).
  sessionHandoffTimeoutSeconds: z.coerce.number().int().positive().default(30),
  // How long the small model then has to write it.
  sessionHandoffFallbackTimeoutSeconds: z.coerce.number().int().positive().default(30),
  // Past this many tokens of context, a Concierge session is renewed with a
  // handoff once its turn ends and nothing waits on it.
  // At least 50K: a new session starts near 30K, and a limit near that would
  // renew it after every turn.
  sessionHandoffContextTokens: z.coerce.number().int().min(50_000).default(150_000),
  // Past this many tokens, a message that comes while that renewal's handoff
  // is written waits for the renewal; under it, the retired session answers.
  // Read as at least the limit above.
  sessionHandoffHardContextTokens: z.coerce.number().int().min(50_000).default(180_000),
  // The context, in tokens, a model session compacts its thread at, whatever
  // the model's window (docs/concepts/sessions.md#context-compaction). Claude Code
  // reads it as its auto-compact window and accepts 100K to 1M. Keep it about
  // 35K above the hard limit above, or the provider compacts a Concierge
  // session before Rome renews it.
  autoCompactWindowTokens: z.coerce.number().int().min(100_000).max(1_000_000).default(400_000),
  // Codex on an API credential or Rome credits compacts at the lower of this
  // and the window above. Past 272K of input, OpenAI bills a whole request at
  // its long-context rate, about twice the price. A ChatGPT subscription is
  // billed no such rate and compacts at the window above.
  codexApiAutoCompactWindowTokens: z.coerce
    .number()
    .int()
    .min(100_000)
    .max(1_000_000)
    .default(250_000),

  // System upgrade — how long the consent countdown runs before proceeding on
  // silence. Fits inside the reserved 3:00–3:30am nightly window.
  systemUpgradeCountdownMinutes: z.coerce.number().int().positive().default(10),
  // Where runtime releases keep their release-notes.json, read as
  // `<url>/v<version>/release-notes.json`. The upgrade dialog shows them.
  releaseNotesUrl: z
    .string()
    .regex(/^https?:\/\//, "must be an http:// or https:// URL")
    .default("https://github.com/rome-os/rome/releases/download"),

  // How long a question card or an approval in a Concierge task chat keeps
  // the task waiting for its owner. After it the task ends for no response
  // and an approval is turned down. A day by default; shorter for live tests.
  conciergeTaskWaitExpiryMinutes: z.coerce
    .number()
    .int()
    .positive()
    .default(24 * 60),

  personalGemini: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  hostExecutionSocket: z.string().startsWith("/").optional(),
  hostExecutionEnabled: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  cdpAutomationEnabled: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),

  // Every root, delegated, and warm action worker counts against this bound.
  // Unset, the host sizes it to the instance's memory at startup (see
  // defaultWorkerCap); operators can pin it to measured worker RSS.
  actionWorkerMaxProcesses: z.coerce.number().int().positive().optional(),

  // Database
  database: z.discriminatedUnion("type", [
    z.object({
      type: z.literal("sqlite"),
      sqlitePath: z.string().default(DEFAULT_SQLITE_PATH),
      encryptionKey: z.string().optional(),
    }),
    z.object({
      type: z.literal("postgresql"),
      postgresConnectionString: z.string(),
    }),
  ]),

  // Web server
  webServer: z
    .object({
      port: z.coerce.number().int().positive().default(3000),
      host: z.string().default("localhost"),
    })
    .default(() => ({ port: 3000, host: "localhost" })),

  // Internal API (backend ↔ web dashboard communication).
  // Bind to the IPv4 loopback literal rather than "localhost" — on Linux
  // Node's listen() may bind only the IPv6 form of "localhost" (::1) while
  // in-container clients (Vite proxy, fetch-based MCP callers) connect via
  // 127.0.0.1, producing ECONNREFUSED.
  internalApi: z
    .object({
      port: z.coerce.number().int().positive().default(4141),
      host: z.string().default("127.0.0.1"),
      webhookApiKey: z.string().optional(),
      webRoot: z.string().optional(),
    })
    .default(() => ({ port: 4141, host: "127.0.0.1" })),

  // Anthropic
  anthropicApiKey: z.string().optional(),

  // Observability
  otelExporterEndpoint: z.string().optional(),
  // The copy of this instance's logs and slow or failed spans kept beside its
  // database (docs/architecture/observability.md#local-copy).
  localTelemetry: localTelemetryConfigSchema,

  // The Slack gateway Worker for Rome's own Slack app connection (`slack_app`):
  // it holds the app and its tokens, and makes Slack's Web API calls for this
  // instance. A test environment points it at its own Worker.
  slackGatewayUrl: z
    .string()
    .url()
    .default("https://slack.romeos.io")
    .transform((value) => new URL(value).origin),

  // LINE's Messaging API, which a LINE connection calls. A test environment
  // points it at a fake LINE.
  lineApiUrl: z
    .string()
    .url()
    .default("https://api.line.me")
    .transform((value) => new URL(value).origin),

  // The GitHub gateway Worker for Rome's GitHub App (`github_app`): it receives
  // the app's webhook and forwards the events of the repositories this instance
  // follows. A test environment points it at its own Worker.
  githubGatewayUrl: z
    .string()
    .url()
    .default("https://github.romeos.io")
    .transform((value) => new URL(value).origin),

  // The Google gateway Worker: Pub/Sub pushes Gmail's new-mail announcements
  // of Rome's Google connection to it, and it passes them to this instance's
  // relay mailbox. A test environment points it at its own Worker.
  googleGatewayUrl: z
    .string()
    .url()
    .default("https://google.romeos.io")
    .transform((value) => new URL(value).origin),

  // The Microsoft gateway Worker: Microsoft Graph posts the new-mail
  // notifications of Rome's Outlook connection to it, and it passes them to
  // this instance's relay mailbox. A test environment points it at its own Worker.
  microsoftGatewayUrl: z
    .string()
    .url()
    .default("https://microsoft.romeos.io")
    .transform((value) => new URL(value).origin),

  // The Composio gateway Worker: the one holder of Rome's Composio project
  // key. Rome connects, calls and watches services through Composio there, as
  // this instance. A test environment points it at its own Worker.
  composioGatewayUrl: z
    .string()
    .url()
    .default("https://composio.romeos.io")
    .transform((value) => new URL(value).origin),

  // Webhook relay drainer. Absent unless explicitly configured. When present, a
  // persistent WS client drains buffered webhooks from the Cloudflare relay and
  // replays them into the target app handler. Core stays app-neutral: this holds
  // only the mailbox credential — the delivery target is resolved at runtime
  // from whichever installed app declares `api.relayWebhook` (see
  // resolveRelayTarget in relay/settings.ts), never named here.
  relay: z
    .object({
      drainUrl: z
        .string()
        .refine(isWssDrainUrl, "must be a ws:// or wss:// URL with a /c/{mailboxId} path"),
      drainKey: z.string().min(1),
    })
    .optional(),
});

const validatedConfigSchema = configSchema.refine(
  (cfg) => cfg.linkedinPollMinMinutes <= cfg.linkedinPollMaxMinutes,
  { message: "LINKEDIN_POLL_MIN_MINUTES must not exceed LINKEDIN_POLL_MAX_MINUTES" },
);

export type Config = z.infer<typeof configSchema>;

function envToRawConfig(env: NodeJS.ProcessEnv): Record<string, unknown> {
  const raw: Record<string, unknown> = {};

  raw.jwtSecret = env.ROME_JWT_SECRET;

  // Statsig server secret key. Absent turns every feature gate off.
  if (env.STATSIG_SERVER_SECRET_KEY) {
    raw.statsigServerSecretKey = env.STATSIG_SERVER_SECRET_KEY;
  }

  raw.personalGemini = env.ROME_PERSONAL_GEMINI;

  // Scalars
  if (env.SYSTEM_UPGRADE_COUNTDOWN_MINUTES) {
    raw.systemUpgradeCountdownMinutes = env.SYSTEM_UPGRADE_COUNTDOWN_MINUTES;
  }
  if (env.ROME_RELEASE_NOTES_URL) {
    raw.releaseNotesUrl = env.ROME_RELEASE_NOTES_URL;
  }
  if (env.CONCIERGE_TASK_WAIT_EXPIRY_MINUTES) {
    raw.conciergeTaskWaitExpiryMinutes = env.CONCIERGE_TASK_WAIT_EXPIRY_MINUTES;
  }
  if (env.ROME_HOST_EXECUTION_SOCKET) {
    raw.hostExecutionSocket = env.ROME_HOST_EXECUTION_SOCKET;
  }
  if (env.ROME_HOST_EXECUTION_ENABLED !== undefined) {
    raw.hostExecutionEnabled = env.ROME_HOST_EXECUTION_ENABLED;
  }
  if (env.ROME_ENABLE_CDP_AUTOMATION !== undefined) {
    raw.cdpAutomationEnabled = env.ROME_ENABLE_CDP_AUTOMATION;
  }
  if (env.LINKEDIN_POLL_MIN_MINUTES) {
    raw.linkedinPollMinMinutes = env.LINKEDIN_POLL_MIN_MINUTES;
  }
  if (env.LINKEDIN_POLL_MAX_MINUTES) {
    raw.linkedinPollMaxMinutes = env.LINKEDIN_POLL_MAX_MINUTES;
  }
  if (env.SESSION_HANDOFF_TIMEOUT_SECONDS) {
    raw.sessionHandoffTimeoutSeconds = env.SESSION_HANDOFF_TIMEOUT_SECONDS;
  }
  if (env.SESSION_HANDOFF_FALLBACK_TIMEOUT_SECONDS) {
    raw.sessionHandoffFallbackTimeoutSeconds = env.SESSION_HANDOFF_FALLBACK_TIMEOUT_SECONDS;
  }
  if (env.SESSION_HANDOFF_CONTEXT_TOKENS) {
    raw.sessionHandoffContextTokens = env.SESSION_HANDOFF_CONTEXT_TOKENS;
  }
  if (env.SESSION_HANDOFF_HARD_CONTEXT_TOKENS) {
    raw.sessionHandoffHardContextTokens = env.SESSION_HANDOFF_HARD_CONTEXT_TOKENS;
  }
  if (env.ROME_AUTO_COMPACT_WINDOW) {
    raw.autoCompactWindowTokens = env.ROME_AUTO_COMPACT_WINDOW;
  }
  if (env.ROME_CODEX_API_AUTO_COMPACT_WINDOW) {
    raw.codexApiAutoCompactWindowTokens = env.ROME_CODEX_API_AUTO_COMPACT_WINDOW;
  }
  if (env.ROME_ACTION_MAX_WORKERS) {
    raw.actionWorkerMaxProcesses = env.ROME_ACTION_MAX_WORKERS;
  }
  // Database
  const dbType = env.DATABASE_TYPE ?? "sqlite";
  if (dbType === "postgresql") {
    if (!env.POSTGRES_CONNECTION_STRING) {
      throw new Error("POSTGRES_CONNECTION_STRING is required when DATABASE_TYPE=postgresql");
    }
    raw.database = {
      type: "postgresql",
      postgresConnectionString: env.POSTGRES_CONNECTION_STRING,
    };
  } else {
    raw.database = {
      type: "sqlite",
      ...(env.SQLITE_PATH && { sqlitePath: env.SQLITE_PATH }),
      ...(env.SQLITE_ENCRYPTION_KEY && { encryptionKey: env.SQLITE_ENCRYPTION_KEY }),
    };
  }

  // Web server (always provide object so inner defaults are applied)
  const webServer: Record<string, unknown> = {};
  if (env.WEB_PORT) webServer.port = env.WEB_PORT;
  if (env.WEB_HOST) webServer.host = env.WEB_HOST;
  raw.webServer = webServer;

  // Internal API
  const internalApi: Record<string, unknown> = {};
  if (env.INTERNAL_API_PORT) internalApi.port = env.INTERNAL_API_PORT;
  if (env.INTERNAL_API_WEBHOOK_API_KEY) {
    internalApi.webhookApiKey = env.INTERNAL_API_WEBHOOK_API_KEY;
  }
  if (env.INTERNAL_API_WEB_ROOT) internalApi.webRoot = env.INTERNAL_API_WEB_ROOT;
  raw.internalApi = internalApi;

  // Anthropic (optional — falls back to Claude subscription when unset)
  if (env.ANTHROPIC_API_KEY) {
    raw.anthropicApiKey = env.ANTHROPIC_API_KEY;
  }

  // Observability
  if (env.OTEL_EXPORTER_OTLP_ENDPOINT) {
    raw.otelExporterEndpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT;
  }
  raw.localTelemetry = localTelemetryRawConfig(env);

  if (env.SLACK_GATEWAY_URL) raw.slackGatewayUrl = env.SLACK_GATEWAY_URL;
  if (env.LINE_API_URL) raw.lineApiUrl = env.LINE_API_URL;
  if (env.GITHUB_GATEWAY_URL) raw.githubGatewayUrl = env.GITHUB_GATEWAY_URL;
  if (env.GOOGLE_GATEWAY_URL) raw.googleGatewayUrl = env.GOOGLE_GATEWAY_URL;
  if (env.MICROSOFT_GATEWAY_URL) raw.microsoftGatewayUrl = env.MICROSOFT_GATEWAY_URL;
  if (env.COMPOSIO_GATEWAY_URL) raw.composioGatewayUrl = env.COMPOSIO_GATEWAY_URL;

  // Webhook relay drainer. Build the object only when a RELAY_DRAIN_* var is
  // set, then let the schema enforce that BOTH fields are present — a partial
  // credential fails loud rather than half-configuring. The delivery target is
  // not config: it comes from whichever installed app declares
  // `api.relayWebhook`, so a depositor can never pick it via the relay frame.
  if (env.RELAY_DRAIN_URL || env.RELAY_DRAIN_KEY) {
    raw.relay = {
      drainUrl: env.RELAY_DRAIN_URL,
      drainKey: env.RELAY_DRAIN_KEY,
    };
  }

  return raw;
}

export function loadConfig(): Config {
  const raw = envToRawConfig(process.env);
  const result = validatedConfigSchema.safeParse(raw);

  if (!result.success) {
    const formatted = z.prettifyError(result.error);
    throw new Error(`Invalid configuration:\n${formatted}`);
  }

  return result.data;
}

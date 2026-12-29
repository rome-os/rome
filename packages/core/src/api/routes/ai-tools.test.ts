import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, expect, rs } from "@rstest/core";
import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { aiToolsRoutes } from "./ai-tools.js";
import { createNextModel } from "../../webchat/next-model.js";
import { createTestDb, buildTestDeps, type TestDb } from "../../test/helpers.js";
import { ANTHROPIC_COMPATIBLE_CREDENTIALS_SETTING } from "../../agent/index.js";
import { settings } from "../../db/schema.js";
import { setInstanceTokenInMemory } from "../../instance/instance-identity.js";
import { reportOf } from "../../test/kit/model-accounts.js";
import { runWithSessionActor } from "../../access/session-actor.js";
import { asGuardian } from "../../test/signed-in.js";

const {
  isAnthropicAuthRevokedMock,
  isAnthropicCompatibleAuthRevokedMock,
  clearClaudeAuthRevokedMock,
  clearStoredAnthropicCompatibleAuthRevokedMock,
  closeAuthTabsMock,
  openServerBrowserTabMock,
} = rs.hoisted(() => ({
  isAnthropicAuthRevokedMock: rs.fn(),
  isAnthropicCompatibleAuthRevokedMock: rs.fn(),
  clearClaudeAuthRevokedMock: rs.fn(),
  clearStoredAnthropicCompatibleAuthRevokedMock: rs.fn(),
  closeAuthTabsMock: rs.fn(),
  openServerBrowserTabMock: rs.fn(),
}));

rs.mock("./desktop.js", () => ({
  closeAuthTabs: closeAuthTabsMock,
  openServerBrowserTab: openServerBrowserTabMock,
}));

// The mark that the provider refused a credential lives on disk beside the adapter.
rs.mock("../../agent/infrastructure/model/anthropic/refused-credential.js", () => ({
  buildClaudeCliRevokedSource: rs.fn(),
  buildStoredAnthropicCompatibleRevokedSource: rs.fn(),
  clearAnthropicAuthRevoked: rs.fn(),
  markAnthropicAuthRevoked: rs.fn(),
  resolveAnthropicAuthRevokedSourceForQuery: rs.fn(),
  clearClaudeAuthRevoked: clearClaudeAuthRevokedMock,
  clearStoredAnthropicCompatibleAuthRevoked: clearStoredAnthropicCompatibleAuthRevokedMock,
  isAnthropicAuthRevoked: isAnthropicAuthRevokedMock,
  isAnthropicCompatibleAuthRevoked: isAnthropicCompatibleAuthRevokedMock,
}));

beforeEach(() => {
  isAnthropicAuthRevokedMock.mockReset();
  isAnthropicCompatibleAuthRevokedMock.mockReset();
  clearClaudeAuthRevokedMock.mockReset();
  clearStoredAnthropicCompatibleAuthRevokedMock.mockReset();
  closeAuthTabsMock.mockReset();
  openServerBrowserTabMock.mockReset();
  isAnthropicAuthRevokedMock.mockResolvedValue(false);
  isAnthropicCompatibleAuthRevokedMock.mockResolvedValue(false);
  clearClaudeAuthRevokedMock.mockResolvedValue(undefined);
  clearStoredAnthropicCompatibleAuthRevokedMock.mockResolvedValue(undefined);
  closeAuthTabsMock.mockResolvedValue(0);
  openServerBrowserTabMock.mockResolvedValue({ ok: true });
});

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(predicate()).toBe(true);
}

describe("AI tools status API", () => {
  it("refreshes Claude and Codex even if OpenCode cannot read account status", async () => {
    const testDb = createTestDb();
    try {
      const deps = await buildTestDeps(testDb.db);
      const refresh = rs.spyOn(deps.modelAccounts, "refresh").mockResolvedValue(true);
      const probe = rs.fn(async () => {
        throw Error("CLI offline");
      });
      const app = asGuardian(new Hono()).route(
        "/",
        aiToolsRoutes({
          ...deps,
          geminiPilot: { refresh: probe } as unknown as NonNullable<typeof deps.geminiPilot>,
        }),
      );
      expect((await app.request("/ai-tools/refresh", { method: "POST" })).status).toBe(200);
      expect(probe).toHaveBeenCalledTimes(1);
      expect(refresh).toHaveBeenCalledWith(undefined);
    } finally {
      testDb.close();
    }
  });

  it("refreshes the process state through the explicit refresh endpoint", async () => {
    const testDb = createTestDb();
    try {
      const deps = await buildTestDeps(testDb.db);
      const refreshed = {
        openai: reportOf("available"),
        anthropic: reportOf("unauthorized"),
      };
      const refresh = rs.spyOn(deps.modelAccounts, "refresh").mockResolvedValue(true);
      rs.spyOn(deps.modelAccounts, "read").mockReturnValue(refreshed);
      const app = new Hono().route("/", aiToolsRoutes(deps));

      const res = await app.request("/ai-tools/refresh", { method: "POST" });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        claude: { loggedIn: false, quotaExhausted: false, anthropicCompatible: null },
        codex: { loggedIn: true, quotaExhausted: false, solAccess: true, lunaAccess: true },
      });
      // No `?provider` → a full refresh (undefined is the "all providers" case).
      expect(refresh).toHaveBeenCalledWith(undefined);
    } finally {
      testDb.close();
    }
  });

  it("says when a held usage limit could not be confirmed", async () => {
    const testDb = createTestDb();
    try {
      const deps = await buildTestDeps(testDb.db);
      const until = "2026-12-09T01:59:00.000Z";
      rs.spyOn(deps.modelAccounts, "read").mockReturnValue({
        openai: reportOf("usage_limit_reached", {}, until),
        anthropic: {
          ...reportOf("usage_limit_reached", { authMethod: "claude.ai" }, until),
          usageLimitUnconfirmed: true,
        },
      });
      const app = new Hono().route("/", aiToolsRoutes(deps));

      const body = (await (await app.request("/ai-tools/status")).json()) as {
        claude: Record<string, unknown>;
        codex: Record<string, unknown>;
      };
      // The fields older clients read stay as they were; the new one is added.
      expect(body.claude).toMatchObject({
        loggedIn: true,
        quotaExhausted: true,
        quotaExhaustedUntil: until,
        quotaUnconfirmed: true,
      });
      expect(body.codex).toMatchObject({ quotaExhausted: true, quotaExhaustedUntil: until });
      expect(body.codex).not.toHaveProperty("quotaUnconfirmed");
    } finally {
      testDb.close();
    }
  });

  it("scopes the refresh to one provider when ?provider is given", async () => {
    const testDb = createTestDb();
    try {
      const deps = await buildTestDeps(testDb.db);
      const refresh = rs.spyOn(deps.modelAccounts, "refresh").mockResolvedValue(true);
      const app = new Hono().route("/", aiToolsRoutes(deps));

      await app.request("/ai-tools/refresh?provider=anthropic", { method: "POST" });
      expect(refresh).toHaveBeenLastCalledWith("anthropic");

      // An unknown provider falls back to a full refresh rather than erroring.
      await app.request("/ai-tools/refresh?provider=bogus", { method: "POST" });
      expect(refresh).toHaveBeenLastCalledWith(undefined);
    } finally {
      testDb.close();
    }
  });

  it("does not run the Codex app-server usage probe from the status endpoint", async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), "rome-ai-tools-bin-"));
    const logPath = join(dir, "codex-args.log");
    const originalPath = process.env.PATH;
    const originalCodexBin = process.env.ROME_CODEX_BIN;
    const originalClaudeToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    const testDb = createTestDb();

    try {
      await fs.writeFile(
        join(dir, "claude"),
        ["#!/bin/sh", 'printf \'%s\\n\' \'{"loggedIn":true,"authMethod":"oauth"}\''].join("\n"),
        { mode: 0o755 },
      );
      await fs.writeFile(
        join(dir, "codex"),
        [
          "#!/bin/sh",
          `printf '%s\\n' "$*" >> '${logPath}'`,
          'if [ "$1" = "login" ] && [ "$2" = "status" ]; then',
          "  printf '%s\\n' 'Logged in using ChatGPT account'",
          "  exit 0",
          "fi",
          'if [ "$1" = "app-server" ]; then',
          "  printf '%s\\n' 'unexpected app-server usage probe' >&2",
          "  exit 42",
          "fi",
          "exit 1",
        ].join("\n"),
        { mode: 0o755 },
      );

      process.env.PATH = `${dir}:${originalPath ?? ""}`;
      process.env.ROME_CODEX_BIN = join(dir, "codex");
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN;

      const deps = await buildTestDeps(testDb.db);
      await deps.modelAccounts.refresh();
      await fs.writeFile(logPath, "");
      const app = new Hono().route("/", aiToolsRoutes(deps));
      const res = await app.request("/ai-tools/status");
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        claude: { loggedIn: true },
        codex: { loggedIn: true },
      });
      await expect(fs.readFile(logPath, "utf8")).resolves.not.toContain("app-server");
    } finally {
      testDb.close();
      process.env.PATH = originalPath;
      if (originalCodexBin === undefined) {
        delete process.env.ROME_CODEX_BIN;
      } else {
        process.env.ROME_CODEX_BIN = originalCodexBin;
      }
      if (originalClaudeToken === undefined) {
        delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      } else {
        process.env.CLAUDE_CODE_OAUTH_TOKEN = originalClaudeToken;
      }
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("downgrades Claude status to needsReauth when a request-time revoked marker is present", async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), "rome-ai-tools-bin-"));
    const originalPath = process.env.PATH;
    const originalCodexBin = process.env.ROME_CODEX_BIN;
    const originalClaudeToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    const testDb = createTestDb();
    isAnthropicAuthRevokedMock.mockResolvedValue(true);

    try {
      await fs.writeFile(
        join(dir, "claude"),
        ["#!/bin/sh", 'printf \'%s\\n\' \'{"loggedIn":true,"authMethod":"oauth"}\''].join("\n"),
        { mode: 0o755 },
      );
      await fs.writeFile(
        join(dir, "codex"),
        [
          "#!/bin/sh",
          'if [ "$1" = "login" ] && [ "$2" = "status" ]; then',
          "  printf '%s\\n' 'Logged in using ChatGPT account'",
          "  exit 0",
          "fi",
          "exit 1",
        ].join("\n"),
        { mode: 0o755 },
      );

      process.env.PATH = `${dir}:${originalPath ?? ""}`;
      process.env.ROME_CODEX_BIN = join(dir, "codex");
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN;

      const deps = await buildTestDeps(testDb.db);
      await deps.modelAccounts.refresh();
      const app = new Hono().route("/", aiToolsRoutes(deps));
      const res = await app.request("/ai-tools/status");
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        claude: { loggedIn: false, needsReauth: true, authMethod: "oauth" },
        codex: { loggedIn: true },
      });
    } finally {
      testDb.close();
      process.env.PATH = originalPath;
      if (originalCodexBin === undefined) {
        delete process.env.ROME_CODEX_BIN;
      } else {
        process.env.ROME_CODEX_BIN = originalCodexBin;
      }
      if (originalClaudeToken === undefined) {
        delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      } else {
        process.env.CLAUDE_CODE_OAUTH_TOKEN = originalClaudeToken;
      }
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("marks Claude unavailable when stored Anthropic-compatible credentials are revoked", async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), "rome-ai-tools-bin-"));
    const originalPath = process.env.PATH;
    const originalCodexBin = process.env.ROME_CODEX_BIN;
    const testDb = createTestDb();
    isAnthropicCompatibleAuthRevokedMock.mockResolvedValue(true);

    try {
      await fs.writeFile(
        join(dir, "claude"),
        ["#!/bin/sh", 'printf \'%s\\n\' \'{"loggedIn":true,"authMethod":"oauth"}\''].join("\n"),
        { mode: 0o755 },
      );
      await fs.writeFile(
        join(dir, "codex"),
        [
          "#!/bin/sh",
          'if [ "$1" = "login" ] && [ "$2" = "status" ]; then',
          "  printf '%s\\n' 'Logged in using ChatGPT account'",
          "  exit 0",
          "fi",
          "exit 1",
        ].join("\n"),
        { mode: 0o755 },
      );
      await testDb.db.insert(settings).values({
        key: ANTHROPIC_COMPATIBLE_CREDENTIALS_SETTING,
        value: {
          provider: "deepseek",
          apiKey: "deepseek-key",
          updatedAt: "2026-04-26T00:00:00.000Z",
        },
        updatedAt: new Date("2026-04-26T00:00:00.000Z"),
      });

      process.env.PATH = `${dir}:${originalPath ?? ""}`;
      process.env.ROME_CODEX_BIN = join(dir, "codex");

      const deps = await buildTestDeps(testDb.db);
      await deps.modelAccounts.refresh();
      const app = new Hono().route("/", aiToolsRoutes(deps));
      const res = await app.request("/ai-tools/status");
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        claude: { loggedIn: false, needsReauth: true, authMethod: "stored-compatible" },
        anthropicCompatible: {
          provider: "deepseek",
          providerName: "DeepSeek",
          hasApiKey: true,
          needsReauth: true,
        },
      });
      expect(isAnthropicAuthRevokedMock).not.toHaveBeenCalled();
    } finally {
      testDb.close();
      process.env.PATH = originalPath;
      if (originalCodexBin === undefined) {
        delete process.env.ROME_CODEX_BIN;
      } else {
        process.env.ROME_CODEX_BIN = originalCodexBin;
      }
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("default provider API", () => {
  it("names the model a chat on Auto runs, except on an Anthropic-compatible provider", async () => {
    const testDb = createTestDb();
    try {
      const deps = await buildTestDeps(testDb.db);
      deps.defaultProviders = {
        ready: async () => {},
        current: () => "anthropic",
        note: () => undefined,
        signedIn: () => ({ anthropic: true, openai: false, rome_credits: false }),
      } as unknown as NonNullable<typeof deps.defaultProviders>;
      const preview = rs.fn(async () => ({
        providerId: "anthropic" as const,
        model: "claude-opus-5-5[1m]",
      }));
      deps.nextModel = createNextModel({
        preview,
        claudeCompatible: async () => Boolean(await deps.claudeAccount.storedCredential()),
        agent: () => undefined,
        storedModel: () => null,
        autoSelection: () => null,
        sessionPin: async () => undefined,
        onRomeCredits: () => false,
        heldProvider: () => undefined,
      });
      const app = new Hono().route("/", aiToolsRoutes(deps));
      const read = async () =>
        (
          (await (await app.request("/ai-tools/default")).json()) as {
            defaultProvider: { autoModel: string | null };
          }
        ).defaultProvider.autoModel;

      expect(await read()).toBe("claude-opus-5-5[1m]");
      expect(preview).toHaveBeenCalledWith({ kind: "tier", tier: "large" });

      deps.nextModel.canSelectOpenCode = async (model) => model === "google-ai-plan/gemini-4-neon";
      expect(await (await app.request("/ai-tools/default")).json()).toMatchObject({
        defaultProvider: { newChatModels: ["opencode/google-ai-plan/gemini-4-neon"] },
      });

      // DeepSeek runs its own model for Claude's, so Auto names the provider instead.
      await testDb.db.insert(settings).values({
        key: ANTHROPIC_COMPATIBLE_CREDENTIALS_SETTING,
        value: {
          provider: "deepseek",
          apiKey: "deepseek-key",
          updatedAt: "2026-04-26T00:00:00.000Z",
        },
        updatedAt: new Date("2026-04-26T00:00:00.000Z"),
      });
      expect(await read()).toBeNull();
    } finally {
      testDb.close();
    }
  });
});

describe("Codex device-code login API", () => {
  it("delegates start, status, and cancel to the shared account service", async () => {
    const testDb = createTestDb();
    try {
      const deps = await buildTestDeps(testDb.db);
      const startDeviceAuthorization = rs.spyOn(
        deps.codexAccountService,
        "startDeviceAuthorization",
      );
      const cancelAuthorization = rs.spyOn(deps.codexAccountService, "cancelAuthorization");
      rs.spyOn(deps.codexAccountService, "authorizationState").mockReturnValue({
        running: true,
        mode: "device",
        userCode: "TEST-CODE",
        verificationUrl: "https://auth.openai.com/codex/device",
        lastError: null,
      });
      const app = new Hono().route("/", aiToolsRoutes(deps));

      const start = await app.request("/ai-tools/codex/device-login/start", { method: "POST" });
      expect(start.status).toBe(200);
      expect(await start.json()).toMatchObject({
        userCode: "TEST-CODE",
        verificationUrl: "https://auth.openai.com/codex/device",
      });
      expect(startDeviceAuthorization).toHaveBeenCalledTimes(1);

      const status = await app.request("/ai-tools/status");
      expect(status.status).toBe(200);
      const statusBody = (await status.json()) as {
        codexDeviceLogin?: { running?: boolean; userCode?: string | null };
      };
      expect(statusBody.codexDeviceLogin?.userCode).toBe("TEST-CODE");
      expect(statusBody.codexDeviceLogin?.running).toBe(true);

      const cancel = await app.request("/ai-tools/codex/device-login/cancel", { method: "POST" });
      expect(cancel.status).toBe(200);
      expect(await cancel.json()).toEqual({ ok: true });
      expect(cancelAuthorization).toHaveBeenCalledTimes(1);
    } finally {
      testDb.close();
    }
  });
});

describe("Codex shared account routes", () => {
  it("exposes asynchronous browser-login failures through the browser status", async () => {
    const testDb = createTestDb();
    try {
      const deps = await buildTestDeps(testDb.db);
      rs.spyOn(deps.codexAccountService, "authorizationState").mockReturnValue({
        running: false,
        mode: null,
        userCode: null,
        verificationUrl: null,
        lastError: "authorization declined",
      });
      const app = new Hono().route("/", aiToolsRoutes(deps));

      const response = await app.request("/ai-tools/status");

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        codexLogin: {
          running: false,
          lastError: "authorization declined",
        },
      });
    } finally {
      testDb.close();
    }
  });

  it("starts browser login through the account service and opens its auth URL", async () => {
    const testDb = createTestDb();
    try {
      const deps = await buildTestDeps(testDb.db);
      const startBrowserAuthorization = rs.spyOn(
        deps.codexAccountService,
        "startBrowserAuthorization",
      );
      const app = new Hono().route("/", aiToolsRoutes(deps));

      const response = await app.request("/ai-tools/codex/login/start", { method: "POST" });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ started: true });
      expect(closeAuthTabsMock).toHaveBeenCalledTimes(1);
      expect(startBrowserAuthorization).toHaveBeenCalledTimes(1);
      expect(openServerBrowserTabMock).toHaveBeenCalledWith("https://auth.openai.com/test");
    } finally {
      testDb.close();
    }
  });

  it("logs out through the account service before refreshing OpenAI state", async () => {
    const testDb = createTestDb();
    try {
      const deps = await buildTestDeps(testDb.db);
      const logout = rs.spyOn(deps.codexAccountService, "revoke");
      const refresh = rs.spyOn(deps.modelAccounts, "refresh").mockResolvedValue(true);
      const app = new Hono().route("/", aiToolsRoutes(deps));

      const response = await app.request("/ai-tools/codex/logout", { method: "POST" });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
      expect(logout).toHaveBeenCalledTimes(1);
      expect(refresh).toHaveBeenCalledWith("openai");
    } finally {
      testDb.close();
    }
  });
});

describe("AI tools Anthropic-compatible credentials API", () => {
  let testDb: TestDb;
  let deps: Awaited<ReturnType<typeof buildTestDeps>>;
  let app: Hono;

  beforeEach(async () => {
    testDb = createTestDb();
    deps = await buildTestDeps(testDb.db);
    app = new Hono().route("/", aiToolsRoutes(deps));
  });

  afterEach(() => testDb.close());

  it("lists supported providers and returns no configured provider initially", async () => {
    const res = await app.request("/ai-tools/anthropic-compatible-providers");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;

    expect(body.configured).toBeNull();
    expect(body.providers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "minimax", apiKeyEnvVar: "ANTHROPIC_AUTH_TOKEN" }),
        expect.objectContaining({ id: "minimax-intl", apiKeyEnvVar: "ANTHROPIC_AUTH_TOKEN" }),
        expect.objectContaining({ id: "z-ai", apiKeyEnvVar: "ANTHROPIC_AUTH_TOKEN" }),
        expect.objectContaining({ id: "kimi", apiKeyEnvVar: "ANTHROPIC_API_KEY" }),
        expect.objectContaining({ id: "deepseek", apiKeyEnvVar: "ANTHROPIC_AUTH_TOKEN" }),
        expect.objectContaining({ id: "meta", apiKeyEnvVar: "ANTHROPIC_AUTH_TOKEN" }),
        expect.objectContaining({ id: "custom", kind: "custom" }),
      ]),
    );
  });

  it("stores only a redacted configured summary in API responses", async () => {
    const save = await app.request("/ai-tools/anthropic-compatible-credentials", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "kimi", apiKey: " kimi-key " }),
    });
    expect(save.status).toBe(200);
    expect(await save.json()).toMatchObject({
      ok: true,
      configured: {
        provider: "kimi",
        providerName: "Kimi",
        hasApiKey: true,
      },
    });

    const [stored] = await testDb.db
      .select()
      .from(settings)
      .where(eq(settings.key, ANTHROPIC_COMPATIBLE_CREDENTIALS_SETTING));
    expect(stored?.value).toMatchObject({ provider: "kimi", apiKey: "kimi-key" });
    expect(clearStoredAnthropicCompatibleAuthRevokedMock).toHaveBeenCalledTimes(1);

    const providers = await app.request("/ai-tools/anthropic-compatible-providers");
    const providersBody = await providers.json();
    expect(providersBody.configured).toMatchObject({
      provider: "kimi",
      providerName: "Kimi",
      hasApiKey: true,
    });
    expect(JSON.stringify(providersBody)).not.toContain("kimi-key");
  });

  it("stores and returns the complete custom environment", async () => {
    const save = await app.request("/ai-tools/anthropic-compatible-credentials", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "custom",
        env: {
          ANTHROPIC_AUTH_TOKEN: "ark-key",
          ANTHROPIC_BASE_URL: "https://ark.cn-beijing.volces.com/api/plan",
          ANTHROPIC_MODEL: "ep-one",
        },
      }),
    });
    expect(save.status).toBe(200);
    expect(await save.json()).toMatchObject({
      configured: {
        provider: "custom",
        env: {
          ANTHROPIC_AUTH_TOKEN: "ark-key",
          ANTHROPIC_BASE_URL: "https://ark.cn-beijing.volces.com/api/plan",
          ANTHROPIC_MODEL: "ep-one",
        },
      },
    });

    const configured = await app.request("/ai-tools/anthropic-compatible-providers");
    const configuredBody = await configured.json();
    expect(configuredBody.configured.env.ANTHROPIC_AUTH_TOKEN).toBe("ark-key");

    const status = await (await app.request("/ai-tools/status")).json();
    expect(status.anthropicCompatible).toMatchObject({ provider: "custom" });
    expect(status.anthropicCompatible).not.toHaveProperty("env");

    const update = await app.request("/ai-tools/anthropic-compatible-credentials", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "custom",
        env: {
          ANTHROPIC_AUTH_TOKEN: "ark-key",
          ANTHROPIC_BASE_URL: "https://ark.cn-beijing.volces.com/api/plan",
          ANTHROPIC_MODEL: "ep-two",
        },
      }),
    });
    expect(update.status).toBe(200);

    const [stored] = await testDb.db
      .select()
      .from(settings)
      .where(eq(settings.key, ANTHROPIC_COMPATIBLE_CREDENTIALS_SETTING));
    expect(stored?.value).toMatchObject({
      provider: "custom",
      env: {
        ANTHROPIC_AUTH_TOKEN: "ark-key",
        ANTHROPIC_MODEL: "ep-two",
      },
    });
  });

  it("rejects unsafe custom environment variables", async () => {
    const response = await app.request("/ai-tools/anthropic-compatible-credentials", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "custom",
        env: {
          ANTHROPIC_AUTH_TOKEN: "ark-key",
          NODE_OPTIONS: "--require=/tmp/inject.js",
        },
      }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "Environment variable is not allowed: NODE_OPTIONS",
    });
  });

  it("waits for Anthropic state refresh before a credential mutation returns", async () => {
    let releaseRefresh!: () => void;
    let refreshStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      refreshStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    rs.spyOn(deps.modelAccounts, "refresh").mockImplementation(async (provider) => {
      expect(provider).toBe("anthropic");
      refreshStarted();
      await gate;
      return true;
    });

    const response = Promise.resolve(
      app.request("/ai-tools/anthropic-compatible-credentials", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "kimi", apiKey: "kimi-key" }),
      }),
    );
    await started;

    let settled = false;
    void response.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    releaseRefresh();
    expect((await response).status).toBe(200);
  });

  it("removes stored credentials", async () => {
    await app.request("/ai-tools/anthropic-compatible-credentials", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "deepseek", apiKey: "deepseek-key" }),
    });
    clearStoredAnthropicCompatibleAuthRevokedMock.mockClear();

    const remove = await app.request("/ai-tools/anthropic-compatible-credentials", {
      method: "DELETE",
    });
    expect(remove.status).toBe(200);
    expect(await remove.json()).toEqual({ ok: true });

    const [stored] = await testDb.db
      .select()
      .from(settings)
      .where(eq(settings.key, ANTHROPIC_COMPATIBLE_CREDENTIALS_SETTING));
    expect(stored).toBeUndefined();
    expect(clearStoredAnthropicCompatibleAuthRevokedMock).toHaveBeenCalledTimes(1);
  }, 15_000);
});

describe("Claude logout API", () => {
  it("clears the request-time revoked marker after a successful logout", async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), "rome-claude-logout-"));
    const originalPath = process.env.PATH;
    const testDb = createTestDb();

    try {
      await fs.writeFile(
        join(dir, "claude"),
        [
          "#!/bin/sh",
          'if [ "$1" = "auth" ] && [ "$2" = "logout" ]; then',
          "  exit 0",
          "fi",
          "exit 1",
        ].join("\n"),
        { mode: 0o755 },
      );
      process.env.PATH = `${dir}:${originalPath ?? ""}`;

      const deps = await buildTestDeps(testDb.db);
      let releaseRefresh!: () => void;
      const refreshGate = new Promise<void>((resolve) => {
        releaseRefresh = resolve;
      });
      const refreshSpy = rs.spyOn(deps.modelAccounts, "refresh").mockImplementation(async () => {
        await refreshGate;
        return true;
      });
      const app = new Hono().route("/", aiToolsRoutes(deps));

      const response = Promise.resolve(app.request("/ai-tools/claude/logout", { method: "POST" }));
      await waitFor(() => refreshSpy.mock.calls.length === 1);
      let settled = false;
      void response.then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);

      releaseRefresh();
      const res = await response;
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      expect(clearClaudeAuthRevokedMock).toHaveBeenCalledTimes(1);
      expect(refreshSpy).toHaveBeenCalledWith("anthropic");
    } finally {
      testDb.close();
      process.env.PATH = originalPath;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Rome credits API", () => {
  async function get(path: string) {
    const testDb = createTestDb();
    try {
      const deps = await buildTestDeps(testDb.db);
      const app = new Hono().route("/", aiToolsRoutes(deps));
      const res = await app.request(path);
      return { status: res.status, body: (await res.json()) as unknown };
    } finally {
      testDb.close();
    }
  }

  afterEach(() => {
    setInstanceTokenInMemory(null);
    rs.unstubAllEnvs();
    rs.unstubAllGlobals();
  });

  it("returns no credits for an instance not signed in to Rome Cloud", async () => {
    setInstanceTokenInMemory(null);
    expect(await get("/ai-tools/rome-credits")).toEqual({ status: 200, body: { credits: null } });
  });

  it("returns the account balance from Rome Cloud", async () => {
    rs.stubEnv("PANTHEON_BASE_ORIGIN", "https://cloud.example");
    setInstanceTokenInMemory("romeinst_route_test");
    rs.stubGlobal(
      "fetch",
      rs.fn(async () =>
        Response.json({
          enabled: true,
          grantedMicros: "10000000",
          balanceMicros: "9000000",
          reservedMicros: "0",
          availableMicros: "9000000",
          models: [],
          requests: [],
        }),
      ),
    );
    expect(await get("/ai-tools/rome-credits")).toEqual({
      status: 200,
      body: {
        credits: {
          grantedMicros: "10000000",
          balanceMicros: "9000000",
          availableMicros: "9000000",
          enabled: true,
          models: [],
        },
      },
    });
  });

  it("answers 503 when Rome Cloud cannot be reached", async () => {
    rs.stubEnv("PANTHEON_BASE_ORIGIN", "https://cloud.example");
    setInstanceTokenInMemory("romeinst_route_test");
    rs.stubGlobal(
      "fetch",
      rs.fn(async () => {
        throw new Error("connect ECONNREFUSED");
      }),
    );
    const { status } = await get("/ai-tools/rome-credits");
    expect(status).toBe(503);
  });
});

describe("a card's switch and Continue, and the notices", () => {
  it("answers a member, whoever's chat the card is in", async () => {
    const testDb = createTestDb();
    try {
      const deps = await buildTestDeps(testDb.db);
      const switchCard = rs.fn(async () => {});
      const continueCard = rs.fn(async () => {});
      const app = asGuardian(
        new Hono().route(
          "/",
          aiToolsRoutes({
            ...deps,
            providerFailures: {
              cards: async () => [{ messageId: "m1", chatId: "task" }],
              outages: async () => [
                { id: "o1", noticeChatId: "concierge", chats: [{ chatId: "task" }] },
              ],
              switchCard,
              continueCard,
            } as never,
          }),
        ),
      );
      const visitor = { kind: "visitor" as const, accountId: "acct-v", email: "v@example.com" };
      const post = (path: string, body: unknown) =>
        runWithSessionActor(visitor, () =>
          app.request(path, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }),
        );
      const change = { kind: "provider", provider: "openai" };
      expect((await post("/ai-tools/provider-failures/m1/switch", change)).status).toBe(200);
      expect((await post("/ai-tools/provider-failures/m1/continue", {})).status).toBe(200);
      const listed = await runWithSessionActor(visitor, () =>
        app.request("/ai-tools/provider-outages"),
      );
      expect((await listed.json()).outages).toMatchObject([{ id: "o1", chatIds: ["task"] }]);
      expect(continueCard).toHaveBeenCalledWith("m1", {});
    } finally {
      testDb.close();
    }
  });

  it("lets only the guardian's own click check a usage limit, not a loopback caller", async () => {
    const testDb = createTestDb();
    try {
      const deps = await buildTestDeps(testDb.db);
      const switchCard = rs.fn(async () => {});
      const continueCard = rs.fn(async () => {});
      const app = new Hono().route(
        "/",
        aiToolsRoutes({
          ...deps,
          providerFailures: { switchCard, continueCard } as never,
        }),
      );
      const post = (via: "cookie" | "loopback", path: string, body: unknown) =>
        runWithSessionActor({ kind: "guardian", userId: "guardian-1", via }, () =>
          app.request(path, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }),
        );
      const change = { kind: "provider", provider: "openai" };

      expect((await post("cookie", "/ai-tools/provider-failures/m1/continue", {})).status).toBe(
        200,
      );
      expect((await post("cookie", "/ai-tools/provider-failures/m1/switch", change)).status).toBe(
        200,
      );
      expect(continueCard).toHaveBeenLastCalledWith("m1", { askedByGuardian: true });
      expect(switchCard).toHaveBeenLastCalledWith("m1", expect.objectContaining(change), {
        askedByGuardian: true,
      });

      // Rome's own loopback work clicks for no one: its turn stays refused.
      expect((await post("loopback", "/ai-tools/provider-failures/m1/continue", {})).status).toBe(
        200,
      );
      expect((await post("loopback", "/ai-tools/provider-failures/m1/switch", change)).status).toBe(
        200,
      );
      expect(continueCard).toHaveBeenLastCalledWith("m1", {});
      expect(switchCard).toHaveBeenLastCalledWith("m1", expect.objectContaining(change), {});
    } finally {
      testDb.close();
    }
  });
});

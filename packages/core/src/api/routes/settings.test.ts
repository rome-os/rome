import { describe, it, expect, beforeEach, afterEach, rs } from "@rstest/core";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as memory from "../../profile-memory.js";
import { registerAgentNameAction } from "../../app-host/agent-name-action.js";
import { ActionRegistryImpl } from "../../apps/actions/registry.js";
import { GITHUB_APP_DEPOSIT_SECRET_KEY } from "../../connections/github-app/actions.js";
import { GMAIL_WATCHES_KEY } from "../../connections/gmail/watch.js";
import { OUTLOOK_WATCHES_KEY } from "../../connections/outlook/watch.js";
import { Hono } from "hono";
import { settingsRoutes } from "./settings.js";
import { createTestDb, buildTestDeps, type TestDb, type TestDeps } from "../../test/helpers.js";
import { seedBaseline } from "../../test/seeds.js";
import { ANTHROPIC_COMPATIBLE_CREDENTIALS_SETTING } from "../../agent/index.js";
import { GUARDIAN_TIMEZONE_SETTING_KEY } from "../../instance/timezone.js";
import {
  COOKIE_NAME,
  createSession,
  createVisitorSession,
  VISITOR_COOKIE_NAME,
} from "../../access/auth.js";
import { DASHBOARD_ACCESS_SETTING_KEY } from "../../access/dashboard-access-config.js";
import { APP_PERMISSIONS_SETTING_KEY } from "../../apps/app-permissions.js";
import { SPEECH_SESSIONS_SETTING_KEY } from "../../voice-output/rome-cloud-speech-credentials.js";
import { RELAY_SETTING_KEY } from "../../relay/settings.js";

const GUARDIAN_COOKIE = `${COOKIE_NAME}=${createSession("alex")}`;

async function putSettings(app: Hono, body: Record<string, unknown>) {
  return app.request("/settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("Settings API", () => {
  let testDb: TestDb;
  let deps: TestDeps;
  let app: Hono;

  beforeEach(async () => {
    testDb = createTestDb();
    deps = await buildTestDeps(testDb.db);
    app = new Hono().route("/", settingsRoutes(deps));
  });

  afterEach(() => testDb.close());

  it("publishes the agent rename and counts Unicode characters like the action", async () => {
    const dir = mkdtempSync(join(tmpdir(), "settings-name-"));
    const root = rs.spyOn(memory, "ensureProfileMemoryInitialized").mockReturnValue(dir);
    const events = registerAgentNameAction(new ActionRegistryImpl(), deps);
    deps.agentNameEvents = events;
    const emit = rs.fn();
    const unsubscribe = events.subscribe(emit);
    try {
      const save = (agentName: string) =>
        app.request("/settings", {
          method: "PUT",
          headers: { cookie: GUARDIAN_COOKIE, "Content-Type": "application/json" },
          body: JSON.stringify({ agentName }),
        });
      const name = "🌙".repeat(60);
      expect((await save(name + "a")).status).toBe(400);
      expect((await save("Nova\n")).status).toBe(400);
      expect((await save(name)).status).toBe(200);
      expect(await deps.settingsRepo.get("agentName")).toBe(name);
      expect(emit).toHaveBeenCalledExactlyOnceWith("agent_name_changed", { agentName: name });
    } finally {
      unsubscribe();
      root.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reserves both display names for the guardian and validates the entire patch", async () => {
    for (const key of ["guardianName", "agentName"]) {
      expect((await putSettings(app, { [key]: "Alex" })).status).toBe(403);
      for (const invalid of ["   ", "first\nsecond", 42, "x".repeat(101)]) {
        const res = await app.request("/settings", {
          method: "PUT",
          headers: { cookie: GUARDIAN_COOKIE, "Content-Type": "application/json" },
          body: JSON.stringify({ guardianName: "Alex", agentName: "Nova", [key]: invalid }),
        });
        expect(res.status).toBe(400);
      }
    }
    expect(await deps.settingsRepo.get("guardianName")).toBeNull();
    expect(await deps.settingsRepo.get("agentName")).toBeNull();
  });

  it("writes a legacy model preference as its original fixed target and rejects unknown choices", async () => {
    expect((await putSettings(app, { webchatLargeModel: "claude-opus" })).status).toBe(200);
    expect(await deps.settingsRepo.get("webchatLargeModel")).toBe("anthropic/claude-opus-4-8[1m]");
    expect((await putSettings(app, { webchatLargeModel: "unknown" })).status).toBe(400);
    expect(await deps.settingsRepo.get("webchatLargeModel")).toBe("anthropic/claude-opus-4-8[1m]");
    expect((await putSettings(app, { webchatLargeModel: "auto" })).status).toBe(200);
    expect(await deps.settingsRepo.get("webchatLargeModel")).toBe("auto");
  });

  it("validates and persists the Codex credits preference and refreshes availability", async () => {
    const refresh = rs.spyOn(deps.modelAccounts, "refresh").mockResolvedValue(true);
    expect((await putSettings(app, { "aiTools.codex.allowCredits": "true" })).status).toBe(400);
    expect(await deps.settingsRepo.get("aiTools.codex.allowCredits")).toBeNull();
    for (const enabled of [true, false]) {
      expect((await putSettings(app, { "aiTools.codex.allowCredits": enabled })).status).toBe(200);
      expect(await deps.settingsRepo.get("aiTools.codex.allowCredits")).toBe(enabled);
      expect(refresh).toHaveBeenLastCalledWith("openai");
    }
  });

  it("stores a known chat list layout and refuses any other value", async () => {
    expect((await putSettings(app, { chatListLayout: "chat" })).status).toBe(400);
    expect((await putSettings(app, { chatListLayout: null })).status).toBe(400);
    expect(await deps.settingsRepo.get("chatListLayout")).toBeNull();
    for (const layout of ["agent_only", "chat_and_agent"]) {
      expect((await putSettings(app, { chatListLayout: layout })).status).toBe(200);
      expect(await deps.settingsRepo.get("chatListLayout")).toBe(layout);
    }
  });

  it("stores the Agent-only prompt version answered and refuses anything but a whole number", async () => {
    for (const bad of [-1, 1.5, "1", null]) {
      expect((await putSettings(app, { agentOnlyPromptVersion: bad })).status).toBe(400);
    }
    expect(await deps.settingsRepo.get("agentOnlyPromptVersion")).toBeNull();
    // Upgrade writes the layout and the version in one request.
    expect(
      (await putSettings(app, { chatListLayout: "agent_only", agentOnlyPromptVersion: 1 })).status,
    ).toBe(200);
    expect(await deps.settingsRepo.get("chatListLayout")).toBe("agent_only");
    expect(await deps.settingsRepo.get("agentOnlyPromptVersion")).toBe(1);
  });

  it("defaults agent reports ON, reads the current boolean and leaves guardian reports enabled", async () => {
    expect(
      await deps.feedback.send({
        category: "bug",
        summary: "Test",
        details: "",
        reporter: { kind: "agent" },
      }),
    ).not.toEqual({ kind: "disabled" });
    expect((await putSettings(app, { "feedback.agentReportsEnabled": false })).status).toBe(200);
    expect(
      await deps.feedback.send({
        category: "bug",
        summary: "Test",
        details: "",
        reporter: { kind: "agent" },
      }),
    ).toEqual({ kind: "disabled" });
    expect(await deps.feedback.sendGuardian({ body: "Human", client: {} })).not.toEqual({
      kind: "disabled",
    });
    expect((await putSettings(app, { "feedback.agentReportsEnabled": true })).status).toBe(200);
    expect(
      await deps.feedback.send({
        category: "bug",
        summary: "Test",
        details: "",
        reporter: { kind: "agent" },
      }),
    ).not.toEqual({ kind: "disabled" });
  });
  it.each([
    "false",
    null,
    {},
    0,
  ])("rejects a non-boolean agent reporting setting: %j", async (value) => {
    expect((await putSettings(app, { "feedback.agentReportsEnabled": value })).status).toBe(400);
    expect(await deps.settingsRepo.get("feedback.agentReportsEnabled")).toBeNull();
  });

  it("returns an empty object on a fresh DB", async () => {
    const res = await app.request("/settings");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
  });

  it("returns baseline settings after seeding", async () => {
    await seedBaseline(testDb.db);
    const res = await app.request("/settings");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      timezone: "America/Los_Angeles",
      locale: "en-US",
    });
  });

  it("upserts new keys via PUT without clobbering existing ones", async () => {
    await seedBaseline(testDb.db);

    const put = await app.request("/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ theme: "dark", sidebarWidth: 240 }),
    });
    expect(put.status).toBe(200);
    expect(await put.json()).toEqual({ ok: true });

    const get = await app.request("/settings");
    const body = (await get.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      timezone: "America/Los_Angeles", // baseline preserved
      locale: "en-US",
      theme: "dark",
      sidebarWidth: 240,
    });
  });

  it("merges on repeated PUT calls (overwrites same key, leaves others)", async () => {
    await app.request("/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ a: 1, b: 2 }),
    });
    await app.request("/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ b: 22, c: 3 }),
    });
    const res = await app.request("/settings");
    expect(await res.json()).toEqual({ a: 1, b: 22, c: 3 });
  });

  it("backfills both language settings when the language is unset", async () => {
    const language = { guardianLanguage: "en", guardianLanguageSource: "auto" };
    expect((await putSettings(app, language)).status).toBe(200);
    expect(await deps.settingsRepo.getAll()).toEqual(language);
  });

  it("preserves both language settings when delayed backfill arrives", async () => {
    const choice = { guardianLanguage: "zh-CN", guardianLanguageSource: "explicit" };
    expect((await putSettings(app, choice)).status).toBe(200);
    expect(
      (
        await putSettings(app, {
          guardianLanguage: "en",
          guardianLanguageSource: "auto",
          theme: "dark",
        })
      ).status,
    ).toBe(200);
    expect(await deps.settingsRepo.getAll()).toEqual({ ...choice, theme: "dark" });
  });

  it.each([
    ["an automatic", { guardianLanguageSource: "auto" }],
    ["a source-less", {}],
  ])("replaces %s language with a later detection", async (_, source) => {
    await deps.settingsRepo.set("guardianLanguage", "zh-CN");
    for (const [key, value] of Object.entries(source)) await deps.settingsRepo.set(key, value);
    const detected = { guardianLanguage: "zh-TW", guardianLanguageSource: "auto" };
    expect((await putSettings(app, detected)).status).toBe(200);
    expect(await deps.settingsRepo.getAll()).toEqual(detected);
  });

  it("treats an iOS language write without a source as explicit", async () => {
    await putSettings(app, { guardianLanguage: "en", guardianLanguageSource: "auto" });
    expect((await putSettings(app, { guardianLanguage: "zh-CN" })).status).toBe(200);
    expect(await deps.settingsRepo.getAll()).toEqual({
      guardianLanguage: "zh-CN",
      guardianLanguageSource: "explicit",
    });
  });

  it.each([
    "auto",
    "explicit",
  ])("replaces a prior %s language with an explicit choice", async (source) => {
    await putSettings(app, { guardianLanguage: "zh-CN", guardianLanguageSource: source });
    const choice = { guardianLanguage: "en", guardianLanguageSource: "explicit" };
    expect((await putSettings(app, choice)).status).toBe(200);
    expect(await deps.settingsRepo.getAll()).toEqual(choice);
  });

  it("keeps the explicit choice when backfill and a choice arrive concurrently", async () => {
    const choice = { guardianLanguage: "zh-CN", guardianLanguageSource: "explicit" };
    const results = await Promise.all([
      putSettings(app, { guardianLanguage: "en", guardianLanguageSource: "auto" }),
      putSettings(app, choice),
    ]);
    expect(results.map(({ status }) => status)).toEqual([200, 200]);
    expect(await deps.settingsRepo.getAll()).toEqual(choice);
  });

  it("ignores standalone guardianLanguageSource writes without guardianLanguage", async () => {
    const choice = { guardianLanguage: "zh-CN", guardianLanguageSource: "explicit" };
    expect((await putSettings(app, choice)).status).toBe(200);
    expect((await putSettings(app, { guardianLanguageSource: "auto", theme: "dark" })).status).toBe(
      200,
    );
    expect(await deps.settingsRepo.getAll()).toEqual({ ...choice, theme: "dark" });
  });

  it("redacts Anthropic-compatible provider API keys from general settings reads", async () => {
    await deps.settingsRepo.set(ANTHROPIC_COMPATIBLE_CREDENTIALS_SETTING, {
      provider: "deepseek",
      apiKey: "deepseek-key",
      updatedAt: "2026-04-26T00:00:00.000Z",
    });

    const res = await app.request("/settings");
    const body = await res.json();
    expect(body).toMatchObject({
      [ANTHROPIC_COMPATIBLE_CREDENTIALS_SETTING]: {
        provider: "deepseek",
        providerName: "DeepSeek",
        hasApiKey: true,
      },
    });
    expect(JSON.stringify(body)).not.toContain("deepseek-key");
  });

  it("redacts the entire custom provider environment from general settings reads", async () => {
    await deps.settingsRepo.set(ANTHROPIC_COMPATIBLE_CREDENTIALS_SETTING, {
      provider: "custom",
      env: {
        ANTHROPIC_AUTH_TOKEN: "ark-key",
        ANTHROPIC_BASE_URL: "https://ark.example.com/api/plan",
        ANTHROPIC_MODEL: "ep-model",
      },
      updatedAt: "2026-07-16T00:00:00.000Z",
    });

    const res = await app.request("/settings");
    const body = await res.json();
    expect(body).toMatchObject({
      [ANTHROPIC_COMPATIBLE_CREDENTIALS_SETTING]: {
        provider: "custom",
        providerName: "Custom",
        hasApiKey: true,
      },
    });
    expect(JSON.stringify(body)).not.toContain("ark-key");
    expect(JSON.stringify(body)).not.toContain("ark.example.com");
    expect(JSON.stringify(body)).not.toContain("ep-model");
  });

  it("rejects publicAccess, which only PUT /public-access can apply", async () => {
    const setConfig = rs.spyOn(deps.permissions, "replace");

    const res = await putSettings(app, {
      [APP_PERMISSIONS_SETTING_KEY]: { allowedApps: ["notes"] },
      theme: "dark",
    });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("/api/public-access");
    expect(await deps.settingsRepo.get(APP_PERMISSIONS_SETTING_KEY)).toBeNull();
    expect(await deps.settingsRepo.get("theme")).toBeNull();
    expect(setConfig).not.toHaveBeenCalled();
  });

  it("rejects dashboardAccess, which only PUT /dashboard-access can apply", async () => {
    const load = rs.spyOn(deps.dashboardAccessState, "load");

    const res = await putSettings(app, {
      [DASHBOARD_ACCESS_SETTING_KEY]: { cloudEmailAccess: ["a@example.com"] },
      theme: "dark",
    });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("/api/dashboard-access");
    expect(await deps.settingsRepo.get(DASHBOARD_ACCESS_SETTING_KEY)).toBeNull();
    expect(await deps.settingsRepo.get("theme")).toBeNull();
    expect(load).not.toHaveBeenCalled();
  });

  it("keeps each person's Concierge state out of the generic read and write", async () => {
    await deps.settingsRepo.set("conciergeFollowing", { follows: [], people: {} });
    await deps.settingsRepo.set("theme", "light");
    const read = (await (await app.request("/settings")).json()) as Record<string, unknown>;
    expect(read).not.toHaveProperty("conciergeFollowing");
    expect(read.theme).toBe("light");

    const res = await putSettings(app, { conciergeFollowing: {}, theme: "dark" });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("conciergeFollowing");
    expect(await deps.settingsRepo.get("conciergeFollowing")).toEqual({ follows: [], people: {} });
    expect(await deps.settingsRepo.get("theme")).toBe("light");
  });

  it("keeps the speech sessions and their credentials out of the generic read and write", async () => {
    const stored = [{ sessionId: "speech-1", token: "speech-token" }];
    await deps.settingsRepo.set(SPEECH_SESSIONS_SETTING_KEY, stored);
    const read = await (await app.request("/settings")).text();
    expect(read).not.toContain(SPEECH_SESSIONS_SETTING_KEY);
    expect(read).not.toContain("speech-token");

    const res = await putSettings(app, { [SPEECH_SESSIONS_SETTING_KEY]: [] });
    expect(res.status).toBe(400);
    expect(await deps.settingsRepo.get(SPEECH_SESSIONS_SETTING_KEY)).toEqual(stored);
  });

  it("keeps the GitHub App deposit key out of the generic read and write", async () => {
    await deps.settingsRepo.set(GITHUB_APP_DEPOSIT_SECRET_KEY, "github-key");
    const read = await (await app.request("/settings")).text();
    expect(read).not.toContain(GITHUB_APP_DEPOSIT_SECRET_KEY);
    expect(read).not.toContain("github-key");

    const res = await putSettings(app, { [GITHUB_APP_DEPOSIT_SECRET_KEY]: "x".repeat(64) });
    expect(res.status).toBe(400);
    expect(await deps.settingsRepo.get(GITHUB_APP_DEPOSIT_SECRET_KEY)).toBe("github-key");
  });

  it("leaves the relay to its own route", async () => {
    const stored = { depositUrl: "https://relay.test/h/mailbox.signature" };
    await deps.settingsRepo.set(RELAY_SETTING_KEY, stored);
    const res = await putSettings(app, {
      [RELAY_SETTING_KEY]: { depositUrl: "https://relay.test/h/other.signature" },
    });
    expect(res.status).toBe(400);
    expect(await deps.settingsRepo.get(RELAY_SETTING_KEY)).toEqual(stored);
  });

  it("keeps the Gmail watch and its deposit secret out of the generic read and write", async () => {
    const stored = [
      {
        emailAddress: "mei@example.com",
        depositUrl: "https://relay.test/h/m",
        depositSecret: "gmail-secret",
      },
    ];
    await deps.settingsRepo.set(GMAIL_WATCHES_KEY, stored);
    const read = await (await app.request("/settings")).text();
    expect(read).not.toContain(GMAIL_WATCHES_KEY);
    expect(read).not.toContain("gmail-secret");

    const res = await putSettings(app, { [GMAIL_WATCHES_KEY]: [] });
    expect(res.status).toBe(400);
    expect(await deps.settingsRepo.get(GMAIL_WATCHES_KEY)).toEqual(stored);
  });

  it("keeps the Outlook watch and its deposit secret out of the generic read and write", async () => {
    const stored = [
      {
        mailboxId: "6f0e4a2b-8c1d-4e5f-9a0b-1c2d3e4f5a6b",
        emailAddress: "mei@contoso.com",
        depositUrl: "https://relay.test/h/m",
        depositSecret: "outlook-secret",
      },
    ];
    await deps.settingsRepo.set(OUTLOOK_WATCHES_KEY, stored);
    const read = await (await app.request("/settings")).text();
    expect(read).not.toContain(OUTLOOK_WATCHES_KEY);
    expect(read).not.toContain("outlook-secret");

    const res = await putSettings(app, { [OUTLOOK_WATCHES_KEY]: [] });
    expect(res.status).toBe(400);
    expect(await deps.settingsRepo.get(OUTLOOK_WATCHES_KEY)).toEqual(stored);
  });

  // A guardianTimezone change must re-target floating routines.
  describe("guardianTimezone change re-activates floating routines", () => {
    it("re-activates when the timezone value actually changes", async () => {
      const spy = rs.spyOn(deps.routineEngine, "reactivateFloating").mockResolvedValue();
      await deps.settingsRepo.set(GUARDIAN_TIMEZONE_SETTING_KEY, "America/Los_Angeles");

      const res = await putSettings(app, { [GUARDIAN_TIMEZONE_SETTING_KEY]: "Asia/Tokyo" });

      expect(res.status).toBe(200);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(await deps.settingsRepo.get(GUARDIAN_TIMEZONE_SETTING_KEY)).toBe("Asia/Tokyo");
    });

    it("does not re-activate when the same timezone is re-saved", async () => {
      const spy = rs.spyOn(deps.routineEngine, "reactivateFloating").mockResolvedValue();
      await deps.settingsRepo.set(GUARDIAN_TIMEZONE_SETTING_KEY, "Asia/Tokyo");

      const res = await putSettings(app, { [GUARDIAN_TIMEZONE_SETTING_KEY]: "Asia/Tokyo" });

      expect(res.status).toBe(200);
      expect(spy).not.toHaveBeenCalled();
    });

    it("does not re-activate when an unrelated setting changes", async () => {
      const spy = rs.spyOn(deps.routineEngine, "reactivateFloating").mockResolvedValue();

      const res = await putSettings(app, { theme: "dark" });

      expect(res.status).toBe(200);
      expect(spy).not.toHaveBeenCalled();
    });

    it("rejects an invalid guardianTimezone with 400, persisting nothing and not reactivating", async () => {
      const spy = rs.spyOn(deps.routineEngine, "reactivateFloating").mockResolvedValue();

      const res = await putSettings(app, {
        [GUARDIAN_TIMEZONE_SETTING_KEY]: "Pacific Time",
        theme: "dark",
      });

      expect(res.status).toBe(400);
      // The whole write is rejected — neither the bad zone nor the sibling key lands.
      expect(await deps.settingsRepo.get(GUARDIAN_TIMEZONE_SETTING_KEY)).toBeNull();
      expect(await deps.settingsRepo.get("theme")).toBeNull();
      expect(spy).not.toHaveBeenCalled();
    });

    it("trims and canonicalizes a valid guardianTimezone before persisting", async () => {
      rs.spyOn(deps.routineEngine, "reactivateFloating").mockResolvedValue();

      const res = await putSettings(app, { [GUARDIAN_TIMEZONE_SETTING_KEY]: "  Asia/Tokyo  " });

      expect(res.status).toBe(200);
      expect(await deps.settingsRepo.get(GUARDIAN_TIMEZONE_SETTING_KEY)).toBe("Asia/Tokyo");
    });

    it("clears guardianTimezone on a blank value, deleting the setting and reactivating", async () => {
      const spy = rs.spyOn(deps.routineEngine, "reactivateFloating").mockResolvedValue();
      await deps.settingsRepo.set(GUARDIAN_TIMEZONE_SETTING_KEY, "Asia/Tokyo");

      const res = await putSettings(app, { [GUARDIAN_TIMEZONE_SETTING_KEY]: "" });

      expect(res.status).toBe(200);
      // Cleared back to the host/UTC fallback, and floating routines rescheduled.
      expect(await deps.settingsRepo.get(GUARDIAN_TIMEZONE_SETTING_KEY)).toBeNull();
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it("clearing an already-unset guardianTimezone is a no-op", async () => {
      const spy = rs.spyOn(deps.routineEngine, "reactivateFloating").mockResolvedValue();

      const res = await putSettings(app, { [GUARDIAN_TIMEZONE_SETTING_KEY]: null });

      expect(res.status).toBe(200);
      expect(spy).not.toHaveBeenCalled();
    });
  });

  describe("POST /settings/guardian-timezone/detected", () => {
    async function postDetected(timezone: unknown, cookie: string | null = GUARDIAN_COOKIE) {
      return app.request("/settings/guardian-timezone/detected", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(cookie ? { Cookie: cookie } : {}),
        },
        body: JSON.stringify({ timezone }),
      });
    }

    // A dashboard admin also reaches `phase: "ready"`, so the
    // SPA posts its browser zone too and the edge forwards it. The zone belongs
    // to the guardian, so the route refuses anyone without a guardian session.
    it("refuses a caller with no guardian session", async () => {
      const reactivate = rs.spyOn(deps.routineEngine, "reactivateFloating").mockResolvedValue();

      const res = await postDetected("Asia/Tokyo", null);

      expect(res.status).toBe(403);
      expect(await deps.settingsRepo.get(GUARDIAN_TIMEZONE_SETTING_KEY)).toBeNull();
      expect(reactivate).not.toHaveBeenCalled();
    });

    it("refuses a dashboard admin, whose zone is not the guardian's", async () => {
      deps.dashboardAccessState.setCloudEmailAccess(["ada@example.com"]);
      const reactivate = rs.spyOn(deps.routineEngine, "reactivateFloating").mockResolvedValue();

      const res = await postDetected(
        "Asia/Tokyo",
        `${VISITOR_COOKIE_NAME}=${createVisitorSession("ada", "ada@example.com")}`,
      );

      expect(res.status).toBe(403);
      expect(await deps.settingsRepo.get(GUARDIAN_TIMEZONE_SETTING_KEY)).toBeNull();
      expect(reactivate).not.toHaveBeenCalled();
    });

    it("adopts the browser zone when none is stored and reschedules floating routines", async () => {
      const reactivate = rs.spyOn(deps.routineEngine, "reactivateFloating").mockResolvedValue();

      const res = await postDetected("Asia/Tokyo");

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: "set", tzid: "Asia/Tokyo" });
      expect(await deps.settingsRepo.get(GUARDIAN_TIMEZONE_SETTING_KEY)).toBe("Asia/Tokyo");
      expect(reactivate).toHaveBeenCalledOnce();
    });

    it("never overwrites a stored zone", async () => {
      await putSettings(app, { [GUARDIAN_TIMEZONE_SETTING_KEY]: "Europe/Paris" });
      const reactivate = rs.spyOn(deps.routineEngine, "reactivateFloating").mockResolvedValue();

      const res = await postDetected("Asia/Tokyo");

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: "unchanged", tzid: "Europe/Paris" });
      expect(await deps.settingsRepo.get(GUARDIAN_TIMEZONE_SETTING_KEY)).toBe("Europe/Paris");
      expect(reactivate).not.toHaveBeenCalled();
    });

    it("rejects a value that is not an IANA zone", async () => {
      const res = await postDetected("Mars/Olympus");

      expect(res.status).toBe(400);
      expect(await deps.settingsRepo.get(GUARDIAN_TIMEZONE_SETTING_KEY)).toBeNull();
    });
  });
});

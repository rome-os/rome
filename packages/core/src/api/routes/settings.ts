import { canonicalModelSelection } from "@rome/api-types/models";
import { AGENT_REPORTS_ENABLED_KEY } from "../../instance/feedback-client.js";
import { renameGuardianIn } from "../../access/application/members.js";
import {
  agentNameSchema,
  applyAgentName,
  applyGuardianName,
} from "../../instance/guardian-profile/index.js";
import { z } from "zod";
import { Hono } from "hono";
import type { ApiDeps } from "../deps.js";
import {
  ANTHROPIC_COMPATIBLE_CREDENTIALS_SETTING,
  redactAnthropicCompatibleCredentialsSetting,
} from "../../agent/index.js";
import { RELAY_SETTING_KEY, redactRelaySetting } from "../../relay/settings.js";
import { COMMIT_CREDIT_KEY } from "../../commit-credit/choices.js";
import {
  GUARDIAN_TIMEZONE_SETTING_KEY,
  applyGuardianTimezoneWrite,
} from "../../instance/timezone.js";
import { resolveGuardianSession } from "../../access/guardian-session.js";
import { parseTimeZone } from "../../lib/timezone.js";
import { APP_PERMISSIONS_SETTING_KEY } from "../../apps/app-permissions.js";
import { DASHBOARD_ACCESS_SETTING_KEY } from "../../access/dashboard-access-config.js";
import {
  CONCIERGE_FOLLOWING_SETTING_KEY,
  FOLLOW_SETTINGS_KEY,
} from "../../concierge/follow-settings.js";
import { SPEECH_SESSIONS_SETTING_KEY } from "../../voice-output/rome-cloud-speech-credentials.js";
import { VOICE_SPEAKING_SETTING_KEY } from "../../voice-output/speaking-settings.js";
import { GITHUB_APP_WATCHES_KEY } from "../../connections/github-app/actions.js";
import { GMAIL_WATCHES_KEY } from "../../connections/gmail/watch.js";
import { OUTLOOK_WATCHES_KEY } from "../../connections/outlook/watch.js";
import {
  AGENT_ONLY_PROMPT_SETTING_KEY,
  CHAT_LIST_LAYOUT_SETTING_KEY,
  CHAT_LIST_LAYOUTS,
  isAgentOnlyPromptVersion,
  isChatListLayout,
} from "@rome/api-types/chat-list-layout";
import {
  GUARDIAN_LANGUAGE_SETTING_KEY,
  GUARDIAN_LANGUAGE_SOURCE_SETTING_KEY,
} from "../../db/repositories/settings.js";

// Keys enforced from an in-memory snapshot that only their dedicated route
// refreshes. Persisting one here would leave the stored and enforced policies
// disagreeing until restart.
const DEDICATED_ROUTE_KEYS: Record<string, string> = {
  [APP_PERMISSIONS_SETTING_KEY]: "/api/public-access",
  [DASHBOARD_ACCESS_SETTING_KEY]: "/api/dashboard-access",
  [VOICE_SPEAKING_SETTING_KEY]: "/api/voice-conversation/settings",
};

// Each person's Concierge state: their follows, rules and time zone. Only
// owner-scoped Concierge actions read or write it, so no dashboard user reads
// another's here.
const CONCIERGE_PRIVATE_KEYS = [CONCIERGE_FOLLOWING_SETTING_KEY, FOLLOW_SETTINGS_KEY];

// The speech sessions Rome holds, each with a provider credential. Only the
// speaking module reads or writes them.
const VOICE_PRIVATE_KEYS = [SPEECH_SESSIONS_SETTING_KEY];

// The old watch list can still contain signing secrets if migration could
// only recover some entries. Keep this key private after moving to watch_state.
const GITHUB_APP_PRIVATE_KEYS = [GITHUB_APP_WATCHES_KEY];

// The Gmail mailbox Rome receives announcements for, with the secret the
// gateway signs them with. Only core:gmail_watch reads or writes it.
const GMAIL_PRIVATE_KEYS = [GMAIL_WATCHES_KEY];

// The Outlook mailbox Rome receives notifications for, with the secret the
// gateway signs them with. Only core:outlook_watch reads or writes it.
const OUTLOOK_PRIVATE_KEYS = [OUTLOOK_WATCHES_KEY];

// Whom each member asked Rome to keep off commits, and whom it asked. Only
// the member's own row in Settings → Team changes it.
const COMMIT_CREDIT_PRIVATE_KEYS = [COMMIT_CREDIT_KEY];

function redactSettingsForResponse(settings: Record<string, unknown>): Record<string, unknown> {
  const redacted = { ...settings };
  for (const key of [
    ...CONCIERGE_PRIVATE_KEYS,
    ...VOICE_PRIVATE_KEYS,
    ...GITHUB_APP_PRIVATE_KEYS,
    ...GMAIL_PRIVATE_KEYS,
    ...OUTLOOK_PRIVATE_KEYS,
    ...COMMIT_CREDIT_PRIVATE_KEYS,
  ])
    delete redacted[key];
  if (ANTHROPIC_COMPATIBLE_CREDENTIALS_SETTING in redacted) {
    redacted[ANTHROPIC_COMPATIBLE_CREDENTIALS_SETTING] =
      redactAnthropicCompatibleCredentialsSetting(
        redacted[ANTHROPIC_COMPATIBLE_CREDENTIALS_SETTING],
      );
  }
  if (RELAY_SETTING_KEY in redacted) {
    redacted[RELAY_SETTING_KEY] = redactRelaySetting(redacted[RELAY_SETTING_KEY]);
  }
  return redacted;
}

const displayName = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[^\r\n\u2028\u2029]+$/u);
const names = z.object({
  guardianName: displayName(100).optional(),
  agentName: agentNameSchema.optional(),
});

export function settingsRoutes(deps: ApiDeps): Hono {
  const app = new Hono();

  app.get("/settings", async (c) => {
    const result = await deps.settingsRepo.getAll();
    return c.json(redactSettingsForResponse(result));
  });

  app.put("/settings", async (c) => {
    const body = await c.req
      .json<Record<string, unknown>>()
      .catch(() => ({}) as Record<string, unknown>);

    const profile = names.safeParse(body);
    if (!profile.success) return c.json({ error: "Invalid display name" }, 400);
    if (
      (profile.data.guardianName || profile.data.agentName) &&
      !(await resolveGuardianSession(c, deps.db))
    ) {
      return c.json({ error: "Guardian session required" }, 403);
    }

    if (AGENT_REPORTS_ENABLED_KEY in body && typeof body[AGENT_REPORTS_ENABLED_KEY] !== "boolean") {
      return c.json({ error: "feedback.agentReportsEnabled must be a boolean" }, 400);
    }

    if (
      "aiTools.codex.allowCredits" in body &&
      typeof body["aiTools.codex.allowCredits"] !== "boolean"
    ) {
      return c.json({ error: "aiTools.codex.allowCredits must be a boolean" }, 400);
    }

    if (
      CHAT_LIST_LAYOUT_SETTING_KEY in body &&
      !isChatListLayout(body[CHAT_LIST_LAYOUT_SETTING_KEY])
    ) {
      return c.json(
        {
          error: `${CHAT_LIST_LAYOUT_SETTING_KEY} must be one of ${CHAT_LIST_LAYOUTS.join(", ")}`,
        },
        400,
      );
    }

    if (
      AGENT_ONLY_PROMPT_SETTING_KEY in body &&
      !isAgentOnlyPromptVersion(body[AGENT_ONLY_PROMPT_SETTING_KEY])
    ) {
      return c.json(
        { error: `${AGENT_ONLY_PROMPT_SETTING_KEY} must be a whole number of 0 or more` },
        400,
      );
    }

    for (const [key, route] of Object.entries(DEDICATED_ROUTE_KEYS)) {
      if (key in body) {
        return c.json({ error: `${key} is managed by PUT ${route}, not /api/settings.` }, 400);
      }
    }
    for (const key of CONCIERGE_PRIVATE_KEYS) {
      if (key in body) {
        return c.json({ error: `${key} is managed by the Concierge, not /api/settings.` }, 400);
      }
    }
    for (const key of VOICE_PRIVATE_KEYS) {
      if (key in body) {
        return c.json({ error: `${key} is managed by voice mode, not /api/settings.` }, 400);
      }
    }
    for (const key of GITHUB_APP_PRIVATE_KEYS) {
      if (key in body) {
        return c.json(
          { error: `${key} is managed by core:github_app_watch, not /api/settings.` },
          400,
        );
      }
    }
    for (const key of GMAIL_PRIVATE_KEYS) {
      if (key in body) {
        return c.json({ error: `${key} is managed by core:gmail_watch, not /api/settings.` }, 400);
      }
    }
    for (const key of COMMIT_CREDIT_PRIVATE_KEYS) {
      if (key in body) {
        return c.json({ error: `${key} is managed in Settings → Team, not /api/settings.` }, 400);
      }
    }
    for (const key of OUTLOOK_PRIVATE_KEYS) {
      if (key in body) {
        return c.json(
          { error: `${key} is managed by core:outlook_watch, not /api/settings.` },
          400,
        );
      }
    }

    // guardianTimezone is scheduler input: route it through the shared
    // write helper (validate + persist/clear + reschedule floating routines) so
    // this and onboarding stay in sync. A non-empty invalid value is rejected.
    if (GUARDIAN_TIMEZONE_SETTING_KEY in body) {
      const result = await applyGuardianTimezoneWrite(body[GUARDIAN_TIMEZONE_SETTING_KEY], {
        settingsRepo: deps.settingsRepo,
        reactivateFloating: () => deps.routineEngine.reactivateFloating(),
      });
      if (result.status === "invalid") {
        return c.json({ error: result.error }, 400);
      }
      // The helper owns the persist/clear for this key; don't double-write it.
      delete body[GUARDIAN_TIMEZONE_SETTING_KEY];
    }

    if ("webchatLargeModel" in body && body.webchatLargeModel !== "auto") {
      const id = canonicalModelSelection(body.webchatLargeModel);
      if (!id) return c.json({ error: "Unknown fixed model selection" }, 400);
      body.webchatLargeModel = id;
    }

    const language = body[GUARDIAN_LANGUAGE_SETTING_KEY];
    if (typeof language === "string" && language.trim()) {
      const source = body[GUARDIAN_LANGUAGE_SOURCE_SETTING_KEY];
      await deps.settingsRepo.setGuardianLanguage(
        language,
        source === "auto" ? "auto" : "explicit",
      );
      delete body[GUARDIAN_LANGUAGE_SETTING_KEY];
      delete body[GUARDIAN_LANGUAGE_SOURCE_SETTING_KEY];
    } else if (GUARDIAN_LANGUAGE_SOURCE_SETTING_KEY in body) {
      delete body[GUARDIAN_LANGUAGE_SOURCE_SETTING_KEY];
    }

    if (profile.data.guardianName) {
      await applyGuardianName(profile.data.guardianName, {
        settingsRepo: deps.settingsRepo,
        renameGuardian: renameGuardianIn(deps.db),
      });
      delete body.guardianName;
    }
    if (profile.data.agentName) {
      await applyAgentName(profile.data.agentName, deps.settingsRepo);
      deps.agentNameEvents?.renamed(profile.data.agentName);
      delete body.agentName;
    }

    for (const [key, value] of Object.entries(body)) {
      await deps.settingsRepo.set(key, value);
    }

    if ("aiTools.codex.allowCredits" in body) await deps.modelAccounts.refresh("openai");
    return c.json({ ok: true });
  });

  // The zone the SPA detects in the browser on first load. A cloud sign-in
  // completes setup server-side and cannot know the guardian's zone, so this
  // fills it in. It only writes when no zone is stored: a zone the guardian set
  // is never overwritten by whichever browser loads the dashboard next.
  app.post("/settings/guardian-timezone/detected", async (c) => {
    // Only the guardian's own browser may report it. An allow-listed dashboard
    // visitor also reaches `phase: "ready"` and the edge passes it through to
    // `/api/settings/*`, so without this check the first visitor to load the
    // dashboard would set the zone every floating routine is scheduled in.
    const session = await resolveGuardianSession(c, deps.db);
    if (!session) {
      return c.json({ error: "Guardian session required" }, 403);
    }

    const body = await c.req
      .json<Record<string, unknown>>()
      .catch(() => ({}) as Record<string, unknown>);
    const stored = parseTimeZone(await deps.settingsRepo.get(GUARDIAN_TIMEZONE_SETTING_KEY));
    if (stored) {
      return c.json({ status: "unchanged", tzid: stored });
    }
    const result = await applyGuardianTimezoneWrite(body.timezone, {
      settingsRepo: deps.settingsRepo,
      reactivateFloating: () => deps.routineEngine.reactivateFloating(),
    });
    if (result.status === "invalid") {
      return c.json({ error: result.error }, 400);
    }
    return c.json(result);
  });

  return app;
}

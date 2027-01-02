import { Hono } from "hono";
import {
  type VoiceConversationInfo,
  voiceConversationModeSchema,
  voiceConversationPreviewSchema,
  voiceConversationSettingsSchema,
} from "@rome/api-types/voice-conversation";
import { currentSessionActor, isPerson, sessionOwnerKey } from "../../access/session-actor.js";
import { bySignedInSession } from "../../access/team.js";
import { setOmnio, usesOmnio } from "../../voice-conversation/live/mode.js";
import { NO_VOICE_INPUT } from "../../voice-input/index.js";
import { speakSample } from "../../voice-output/speak-sample.js";
import {
  readSpeakingSettings,
  saveSpeakingSettings,
} from "../../voice-output/speaking-settings.js";
import type { ApiDeps } from "../deps.js";

// What a preview says, in the language Settings shows.
const SAMPLE = {
  zh: "你好，我是 Rome。今天想聊点什么？",
  en: "Hi, I'm Rome. What would you like to talk about today?",
} as const;

/**
 * Whether the dashboard offers a voice conversation to the caller. It follows
 * the microphone exactly: Rome Cloud lets the guardian's account use voice input.
 * Settings picks the voice it speaks in and how fast, and can hear a voice first.
 */
export function voiceConversationRoutes(
  deps: Pick<ApiDeps, "voiceInput" | "speaker" | "settingsRepo" | "speakingChanges">,
): Hono {
  const app = new Hono();
  const available = async () =>
    Boolean(deps.speaker) && (await (deps.voiceInput ?? NO_VOICE_INPUT).info()).available;

  app.get("/voice-conversation", async (c) => {
    return c.json({ available: await available() } satisfies VoiceConversationInfo);
  });

  app.get("/voice-conversation/mode", async (c) => {
    const owner = sessionOwnerKey(await currentSessionActor());
    if (!owner) return c.json({ error: "Forbidden" }, 403);
    c.header("Cache-Control", "no-store");
    return c.json({ mode: (await usesOmnio(deps.settingsRepo, owner)) ? "omnio" : "classic" });
  });
  app.put("/voice-conversation/mode", async (c) => {
    const actor = await currentSessionActor();
    if (!isPerson(actor) || !bySignedInSession(actor)) return c.json({ error: "Forbidden" }, 403);
    const owner = sessionOwnerKey(actor);
    const parsed = voiceConversationModeSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Invalid call mode" }, 400);
    if (parsed.data.mode === "omnio" && !(await available()))
      return c.json({ error: "Voice unavailable" }, 403);
    setOmnio(deps.settingsRepo, owner, parsed.data.mode === "omnio");
    return c.json(parsed.data);
  });

  app.get("/voice-conversation/settings", async (c) => {
    return c.json(await readSpeakingSettings(deps.settingsRepo));
  });

  app.put("/voice-conversation/settings", async (c) => {
    const parsed = voiceConversationSettingsSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success)
      return c.json({ error: "Pick a listed voice and a speed from 0.7 to 1.3" }, 400);
    await saveSpeakingSettings(deps.settingsRepo, parsed.data, deps.speakingChanges);
    return c.json(parsed.data);
  });

  app.post("/voice-conversation/preview", async (c) => {
    if (!deps.speaker || !(await available())) return c.json({ error: "Not found" }, 404);
    const parsed = voiceConversationPreviewSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success)
      return c.json({ error: "Pick a listed voice and a speed from 0.7 to 1.3" }, 400);
    const { voice, speed, language } = parsed.data;
    // Spoken as a conversation speaks, so it sounds as the call will. Only its words follow the language.
    const audio = await speakSample(deps.speaker, { voice, speed }, SAMPLE[language]);
    if (!audio) return c.json({ error: "The voice could not be played" }, 502);
    return new Response(audio, {
      headers: { "Content-Type": "audio/wav", "Cache-Control": "no-store" },
    });
  });
  return app;
}

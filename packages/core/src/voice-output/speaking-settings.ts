// The voice a voice conversation speaks in, and how fast, as Settings picks
// them. Every conversation reads them as it starts, on any client. A speed
// changed while it runs applies from its next sentence.

import {
  DEFAULT_VOICE_CONVERSATION_SETTINGS,
  type VoiceConversationSettings,
  voiceConversationSettingsSchema,
} from "@rome/api-types/voice-conversation";
import type { SettingsRepository } from "../db/repositories/settings.js";

export const VOICE_SPEAKING_SETTING_KEY = "voiceMode.speaking";

/**
 * The picked voice and speed, or undefined when none were picked or the stored
 * ones no longer fit. A conversation without a pick speaks in the voice Rome
 * Cloud names, at its own pace.
 */
export async function readSpeakingPick(
  settings: Pick<SettingsRepository, "get">,
): Promise<VoiceConversationSettings | undefined> {
  const stored = await settings.get<unknown>(VOICE_SPEAKING_SETTING_KEY).catch(() => null);
  const parsed = voiceConversationSettingsSchema.safeParse(stored);
  return parsed.success ? parsed.data : undefined;
}

/** The picked voice and speed as Settings shows them: the defaults until one is picked. */
export async function readSpeakingSettings(
  settings: Pick<SettingsRepository, "get">,
): Promise<VoiceConversationSettings> {
  return (await readSpeakingPick(settings)) ?? DEFAULT_VOICE_CONVERSATION_SETTINGS;
}

/**
 * Tells conversations in progress that the picked voice and speed changed.
 * A call speaks at the new speed from its next sentence, and keeps its voice.
 * In-process: every write of the setting runs in main, where the
 * conversations are.
 */
export interface SpeakingChanges {
  publish(picked: VoiceConversationSettings): void;
  /** Returns the unsubscribe. */
  subscribe(listener: (picked: VoiceConversationSettings) => void): () => void;
}

export function createSpeakingChanges(): SpeakingChanges {
  const listeners = new Set<(picked: VoiceConversationSettings) => void>();
  return {
    publish(picked) {
      for (const listener of [...listeners]) listener(picked);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** Saves the picked voice and speed, and tells conversations in progress. */
export async function saveSpeakingSettings(
  settings: Pick<SettingsRepository, "set">,
  picked: VoiceConversationSettings,
  changes?: Pick<SpeakingChanges, "publish">,
): Promise<void> {
  await settings.set(VOICE_SPEAKING_SETTING_KEY, picked);
  changes?.publish(picked);
}

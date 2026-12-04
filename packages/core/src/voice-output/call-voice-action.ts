import {
  VOICE_CONVERSATION_SPEEDS,
  VOICE_CONVERSATION_VOICES,
  type VoiceConversationSettings,
  voiceConversationVoiceSchema,
} from "@rome/api-types/voice-conversation";
import type { ActionRegistry } from "../apps/actions/types.js";
import type { SettingsRepository } from "../db/repositories/settings.js";
import {
  readSpeakingSettings,
  saveSpeakingSettings,
  type SpeakingChanges,
} from "./speaking-settings.js";

const SPEED_CHANGES = ["slower", "faster", "normal"] as const;
type SpeedChange = (typeof SPEED_CHANGES)[number];

/**
 * The speed one step from `current` among those Settings offers, or the
 * voice's own pace for `normal`. At either end it stays where it is.
 */
export function nextSpeed(current: number, change: SpeedChange): number {
  if (change === "normal") return 1;
  const offered = [...VOICE_CONVERSATION_SPEEDS];
  if (change === "slower") return offered.filter((speed) => speed < current).at(-1) ?? current;
  return offered.find((speed) => speed > current) ?? current;
}

const VOICES_SAID = VOICE_CONVERSATION_VOICES.map(({ id, gender }) => `${id} (${gender})`).join(
  ", ",
);

/**
 * Registers the action that changes how a voice conversation speaks when the
 * person on the call asks: another of the voices Settings offers, or slower
 * or faster. It changes what Settings picks, so later calls keep it, and a
 * call in progress speaks so from its next sentence.
 */
export function registerCallVoiceAction(
  actions: Pick<ActionRegistry, "register">,
  deps: {
    settingsRepo: Pick<SettingsRepository, "get" | "set">;
    changes?: Pick<SpeakingChanges, "publish">;
  },
): void {
  actions.register({
    config: {
      name: "core:set_call_voice",
      type: "system",
      description:
        "Change the voice that reads replies aloud on a voice call when asked, such as 'speak slower' or 'use a male voice': another voice, a speed one step slower or faster, or both. Changes what Settings picks: a call in progress speaks so from its next sentence, and later calls keep it.",
      complexity: "simple",
      speed: "fast",
      reliability: "high",
      sideEffects: "write",
    },
    inputSchema: {
      type: "object",
      properties: {
        voice: {
          type: "string",
          enum: VOICE_CONVERSATION_VOICES.map(({ id }) => id),
          description: `The voice to speak in: ${VOICES_SAID}. Each speaks any language.`,
        },
        speed: {
          type: "string",
          enum: [...SPEED_CHANGES],
          description:
            "`slower` or `faster` moves one step; `normal` goes back to the voice's own pace.",
        },
      },
      additionalProperties: false,
    },
    execute: async (args) => {
      const voice =
        args.voice === undefined ? undefined : voiceConversationVoiceSchema.safeParse(args.voice);
      if (voice && !voice.success) {
        return { status: "error", error: `Voice must be one of ${VOICES_SAID}.` };
      }
      const change = args.speed;
      if (
        change !== undefined &&
        (typeof change !== "string" || !(SPEED_CHANGES as readonly string[]).includes(change))
      ) {
        return { status: "error", error: "Speed must be slower, faster or normal." };
      }
      if (!voice && change === undefined) {
        return { status: "error", error: "Give a voice, a speed, or both." };
      }
      const current = await readSpeakingSettings(deps.settingsRepo);
      const picked: VoiceConversationSettings = {
        voice: voice?.data ?? current.voice,
        speed:
          change === undefined ? current.speed : nextSpeed(current.speed, change as SpeedChange),
      };
      const changed = picked.voice !== current.voice || picked.speed !== current.speed;
      if (changed) {
        try {
          await saveSpeakingSettings(deps.settingsRepo, picked, deps.changes);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          return { status: "error", error: `Could not save the call voice: ${reason}` };
        }
      }
      // A speed asked to move that could not: it is already at that end.
      const atLimit =
        (change === "slower" || change === "faster") && picked.speed === current.speed;
      return { status: "ok", data: { ...picked, changed, ...(atLimit ? { atLimit: true } : {}) } };
    },
  });
}

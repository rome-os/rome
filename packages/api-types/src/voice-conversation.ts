// Voice conversation: the messages of the socket at `/ws/voice-conversation`.
// The client only records and plays: it streams microphone audio up, and Rome
// listens, sends each turn to the chat's agent, and streams the spoken reply
// down. The same socket is meant for the web dashboard and the iOS app.

import { z } from "zod";

export const VOICE_CONVERSATION_SOCKET_PATH = "/ws/voice-conversation";

/**
 * `GET /api/voice-conversation`. `available` is true only for the guardian,
 * and only while Rome Cloud lets their account use voice input, as the
 * microphone shows. A client offers the voice conversation button only then,
 * and only in a Concierge chat.
 */
export const voiceConversationInfoSchema = z.object({ available: z.boolean() });
export type VoiceConversationInfo = z.infer<typeof voiceConversationInfoSchema>;

/**
 * What a client sends as text frames. `start` comes first and names the chat
 * to talk in, then binary audio frames: raw PCM, signed 16-bit little-endian,
 * mono, at `sampleRate`. `stop` ends the conversation.
 */
export const voiceConversationClientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("start"),
    chatId: z.string().min(1).max(128),
    sampleRate: z.number().int().min(8_000).max(48_000),
    /** How long the call has lasted, when it goes on after a lost connection. */
    elapsedMs: z.number().int().min(0).optional(),
  }),
  z.object({ type: z.literal("stop") }),
]);
export type VoiceConversationClientMessage = z.infer<typeof voiceConversationClientMessageSchema>;

/**
 * `listening`: Rome waits for the guardian. `thinking`: the agent works on
 * their turn and nothing plays. `speaking`: the reply's audio plays, as far as
 * Rome can tell from what it sent.
 */
export const voiceConversationStateSchema = z.enum(["listening", "thinking", "speaking"]);
export type VoiceConversationState = z.infer<typeof voiceConversationStateSchema>;

/** Why a conversation ended without the client's `stop`. */
export const voiceConversationStopReasonSchema = z.enum([
  /** Voice conversation mode is off, or speaking is not set up. */
  "unavailable",
  /** Rome could not listen: the transcription provider or Rome Cloud failed or refused. */
  "listening-failed",
  /** Rome could not speak: the speech provider or its credential failed. */
  "speaking-failed",
  /** The chat could not take the turn: one the speaker may not open, or whose agent could not start. */
  "chat-refused",
  /** The listening session reached its time limit. */
  "time-limit",
  /** The client broke the socket's message order. */
  "bad-request",
]);
export type VoiceConversationStopReason = z.infer<typeof voiceConversationStopReasonSchema>;

/**
 * Why Rome ended a conversation itself, nothing having gone wrong. `idle`: no
 * one spoke on it for a while, and Rome said it was hanging up.
 */
export const voiceConversationEndReasonSchema = z.enum(["idle"]);
export type VoiceConversationEndReason = z.infer<typeof voiceConversationEndReasonSchema>;

/**
 * The voices Settings offers for a voice conversation: English voices of the
 * speech provider's, three female and three male. `Iris` is the voice Rome
 * Cloud names, and the default.
 */
export const VOICE_CONVERSATION_VOICES = [
  { id: "Iris", gender: "female" },
  { id: "Grace", gender: "female" },
  { id: "Nina", gender: "female" },
  { id: "Adrian", gender: "male" },
  { id: "Daniel", gender: "male" },
  { id: "Reid", gender: "male" },
] as const;
export type VoiceConversationVoice = (typeof VOICE_CONVERSATION_VOICES)[number]["id"];
export const voiceConversationVoiceSchema = z.enum(
  VOICE_CONVERSATION_VOICES.map((voice) => voice.id) as [
    VoiceConversationVoice,
    ...VoiceConversationVoice[],
  ],
);

/** The speeds Settings offers, as multiples of the voice's own pace. The speech provider takes 0.7 to 1.3. */
export const VOICE_CONVERSATION_SPEEDS = [0.9, 1, 1.1, 1.2, 1.3] as const;

/**
 * `GET` and `PUT /api/voice-conversation/settings`: the voice Rome speaks in,
 * and how fast. A conversation reads them when it starts, on any client.
 */
export const voiceConversationSettingsSchema = z.object({
  voice: voiceConversationVoiceSchema,
  speed: z.number().min(0.7).max(1.3),
});
export type VoiceConversationSettings = z.infer<typeof voiceConversationSettingsSchema>;

export const DEFAULT_VOICE_CONVERSATION_SETTINGS: VoiceConversationSettings = {
  voice: "Iris",
  speed: 1,
};

/**
 * `POST /api/voice-conversation/preview`: a sample sentence in `language`,
 * spoken in `voice` at `speed`. Answers a WAV file of mono 16-bit PCM that
 * streams as it is spoken, so its header leaves the sizes unknown.
 */
export const voiceConversationPreviewSchema = voiceConversationSettingsSchema.extend({
  language: z.enum(["zh", "en"]),
});
export type VoiceConversationPreview = z.infer<typeof voiceConversationPreviewSchema>;

/** How often Rome says it is still there, so a client notices a dead connection. */
export const VOICE_CONVERSATION_ALIVE_INTERVAL_MS = 1_000;

/**
 * What Rome sends as text frames. Binary frames are the reply's audio: raw PCM,
 * signed 16-bit little-endian, mono, at the `ready` sample rate, in the order
 * to play them.
 *
 * - `ready`: listening has started. The audio Rome sends has this rate.
 * - `state`: the conversation's state changed.
 * - `heard`: the guardian's turn so far: `settled` text and the unsettled `pending` tail.
 * - `turn`: the guardian finished a turn, and Rome sent `text` to the chat as the message `inputId`.
 * - `caption`: the next sentence of the reply, sent before its audio. Plain text, never HTML: show it as text.
 *   `own` marks a line of Rome's own, such as its goodbye, which is in no message of the chat.
 * - `clear`: the guardian spoke over the reply: drop the audio not played yet.
 * - `alive`: every `VOICE_CONVERSATION_ALIVE_INTERVAL_MS`.
 * - `ended` closes a conversation the client stopped, or the guardian ended by
 *   saying goodbye. With a `reason`, Rome ended it itself: `idle` when no one
 *   spoke. A client that does not know the reason ends as for none.
 * - `error` closes one that stopped for `reason`.
 */
export const voiceConversationServerMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ready"), sampleRate: z.number().int() }),
  z.object({ type: z.literal("state"), state: voiceConversationStateSchema }),
  z.object({ type: z.literal("heard"), settled: z.string(), pending: z.string() }),
  z.object({ type: z.literal("turn"), text: z.string(), inputId: z.string() }),
  z.object({
    type: z.literal("caption"),
    text: z.string(),
    own: z.boolean().optional(),
  }),
  z.object({ type: z.literal("clear") }),
  z.object({ type: z.literal("alive") }),
  z.object({
    type: z.literal("ended"),
    // A reason this client does not know ends the conversation as for none.
    reason: voiceConversationEndReasonSchema.optional().catch(undefined),
  }),
  z.object({ type: z.literal("error"), reason: voiceConversationStopReasonSchema }),
]);
export type VoiceConversationServerMessage = z.infer<typeof voiceConversationServerMessageSchema>;

/** One person's call mode, read when the next conversation starts. */
export const voiceConversationModeSchema = z
  .object({ mode: z.enum(["classic", "omnio"]) })
  .strict();
export type VoiceConversationMode = z.infer<typeof voiceConversationModeSchema>;

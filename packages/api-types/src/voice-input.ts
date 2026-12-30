// Voice input: the read API that names where speech becomes text, and the
// messages of the dictation socket at `/ws/voice-input`. The dashboard uses
// both today; the desktop and iOS apps are meant to use the same socket.

import { z } from "zod";

/**
 * `GET /api/voice-input`. `available` is false when the instance is not signed
 * in to Rome Cloud, or Rome Cloud does not allow the account; the voice control
 * is then absent. `place` is null while Rome cannot name it, and `placeUnknown`
 * then says why.
 */
export const voiceInputInfoSchema = z.object({
  available: z.boolean(),
  place: z
    .object({
      /** The provider's name, such as "Soniox". */
      provider: z.string(),
      /** The host Rome sends the audio to. */
      host: z.string(),
    })
    .nullable(),
  /**
   * Why `place` is null: Rome Cloud cannot be reached, has no provider set up,
   * or does not accept this instance's sign-in, which must be redone.
   */
  placeUnknown: z
    .enum(["rome-cloud-unreachable", "rome-cloud-not-configured", "rome-cloud-signed-out"])
    .optional(),
});
export type VoiceInputInfo = z.infer<typeof voiceInputInfoSchema>;

export const VOICE_INPUT_SOCKET_PATH = "/ws/voice-input";

/** The audio a client sends after `start`: raw PCM, signed 16-bit little-endian, mono. */
export const VOICE_INPUT_SAMPLE_RATE = 16_000;

const voiceInputTimingSchema = z.object({
  touch: z.enum(["microphone", "field"]).optional(),
  /** The app learned of the touch. */
  handledMs: z.number().int().min(0).optional(),
  /** Audio is captured from here on. */
  capturingMs: z.number().int().min(0).optional(),
  /** The hold started. */
  heldMs: z.number().int().min(0).optional(),
  /** Of `capturingMs`, what the audio session and the audio engine took. */
  sessionMs: z.number().int().min(0).optional(),
  engineMs: z.number().int().min(0).optional(),
  /** The kind of microphone, as the client's system names it. */
  input: z.string().max(64).optional(),
});

/**
 * What a client sends as text frames. `start` comes first, then binary audio
 * frames, then `stop`. After `stop` Rome sends the rest of the text and then
 * `ended`.
 */
export const voiceInputClientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("start"),
    sampleRate: z.number().int().min(8_000).max(48_000),
    /**
     * How much audio the client recorded while its socket connected, which it
     * sends right after `start`. Rome allows that burst on top of real time.
     */
    bufferedMs: z.number().int().min(0).optional(),
  }),
  z.object({
    type: z.literal("stop"),
    /**
     * How long the client took to start, for Rome's log: each step in
     * milliseconds since the finger went down. A malformed one is dropped, so
     * it never costs the dictation.
     */
    timing: voiceInputTimingSchema.optional().catch(undefined),
  }),
]);
export type VoiceInputClientMessage = z.infer<typeof voiceInputClientMessageSchema>;

/** Why listening stopped without the guardian's stop action. */
export const voiceInputStopReasonSchema = z.enum([
  /** The provider could not be reached or closed the stream early. */
  "provider-unavailable",
  /** The provider refused Rome's credential or the request. */
  "provider-refused",
  /** Rome Cloud refused a transcription session; `detail` carries its reason code. */
  "service-refused",
  /** Rome Cloud could not be reached for a transcription session. */
  "service-unavailable",
  /** Rome Cloud no longer accepts this instance; it must sign in again. */
  "service-signed-out",
  /** The client broke the socket's message order. */
  "bad-request",
  /** One dictation reached Rome's length limit; the text heard so far still arrives. */
  "time-limit",
  /** Nothing was heard for `VOICE_INPUT_QUIET_LIMIT_MS`; the text heard so far still arrives. */
  "no-speech",
]);
export type VoiceInputStopReason = z.infer<typeof voiceInputStopReasonSchema>;

/** How long a dictation listens with nothing heard before it stops. */
export const VOICE_INPUT_QUIET_LIMIT_MS = 30_000;

/** How often Rome says it is still there, so a client notices a dead connection. */
export const VOICE_INPUT_ALIVE_INTERVAL_MS = 1_000;

/**
 * What Rome sends. Each `text` carries the text that became settled since the
 * last one, to append, and the whole unsettled tail, which replaces the
 * previous tail. `alive` comes every `VOICE_INPUT_ALIVE_INTERVAL_MS` until the
 * stream closes. `ended` closes a stream that the client stopped; `error`
 * closes one that stopped for `reason`. Nothing follows either.
 */
export const voiceInputServerMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), settled: z.string(), pending: z.string() }),
  z.object({ type: z.literal("alive") }),
  z.object({ type: z.literal("ended") }),
  z.object({
    type: z.literal("error"),
    reason: voiceInputStopReasonSchema,
    /** Rome Cloud's reason code with `service-refused`, such as `voice_input_rate_limited`. */
    detail: z.string().max(64).optional(),
  }),
]);
export type VoiceInputServerMessage = z.infer<typeof voiceInputServerMessageSchema>;

/**
 * `GET` and `PUT /api/voice-input/terms`: whether dictation and voice
 * conversations send the guardian's terms list (memory/voice-terms.md) to the
 * transcription provider. `exists` is false until the file is created, and
 * `send` is then true, the value it is created with; a `PUT` of `send`
 * creates it from Dream's template.
 */
export const voiceTermsSettingSchema = z.object({
  send: z.boolean(),
  exists: z.boolean(),
});
export type VoiceTermsSetting = z.infer<typeof voiceTermsSettingSchema>;

/** Sets `send`, or with `create`, makes the file with the list on only if there is none. */
export const voiceTermsSettingUpdateSchema = z.union([
  z.object({ send: z.boolean() }),
  z.object({ create: z.literal(true) }),
]);
export type VoiceTermsSettingUpdate = z.infer<typeof voiceTermsSettingUpdateSchema>;

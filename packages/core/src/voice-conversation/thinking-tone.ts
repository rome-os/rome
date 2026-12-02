// The soft tone a voice conversation plays while the agent works for a long
// time with nothing to say, so the guardian knows the call is still alive
// without hearing the same words every time. It is a single mellow note,
// quiet and short, made here as PCM so every client plays it as reply audio.

/** How long the tone lasts. */
export const THINKING_TONE_MS = 450;
// C5 with a touch of its octave: a mellow note, not an alert.
const NOTE_HZ = 523.25;
const OCTAVE_SHARE = 0.25;
// Peak loudness, about -15 dBFS: under the voice that follows.
const PEAK = 0.18;
const ATTACK_MS = 20;
const DECAY_MS = 120;
const FADE_MS = 40;

const made = new Map<number, Uint8Array>();

/** The tone as PCM s16le mono at `sampleRate`. */
export function thinkingTone(sampleRate: number): Uint8Array {
  const cached = made.get(sampleRate);
  if (cached) return cached;
  const samples = Math.round((sampleRate * THINKING_TONE_MS) / 1000);
  const pcm = new Uint8Array(samples * 2);
  const view = new DataView(pcm.buffer);
  for (let i = 0; i < samples; i++) {
    const ms = (i / sampleRate) * 1000;
    const attack = Math.min(1, ms / ATTACK_MS);
    const decay = Math.exp(-Math.max(0, ms - ATTACK_MS) / DECAY_MS);
    const fade = Math.min(1, (THINKING_TONE_MS - ms) / FADE_MS);
    const t = i / sampleRate;
    const wave =
      (Math.sin(2 * Math.PI * NOTE_HZ * t) + OCTAVE_SHARE * Math.sin(4 * Math.PI * NOTE_HZ * t)) /
      (1 + OCTAVE_SHARE);
    const value = PEAK * attack * decay * Math.max(0, fade) * wave;
    view.setInt16(i * 2, Math.round(value * 32767), true);
  }
  made.set(sampleRate, pcm);
  return pcm;
}

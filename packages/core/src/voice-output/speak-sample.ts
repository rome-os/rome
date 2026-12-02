// Speaks one short text on a session of its own, for Settings to let the
// guardian hear a voice before picking it.

import type { SpeakerSession } from "./speaker.js";
import type { SpeakerSource, SpeakingChoice } from "./speaker-source.js";

/** A sample longer than this is given up. */
const SAMPLE_TIMEOUT_MS = 15_000;

/**
 * `text` spoken as `choice` says, as a WAV file that streams as the provider
 * speaks, or null when no audio came. It answers once the first audio is in,
 * so Settings starts playing the voice while the rest is still being spoken.
 * Audio that stops partway errors the stream. Cancelling it closes the session.
 */
export async function speakSample(
  speaker: SpeakerSource,
  choice: SpeakingChoice,
  text: string,
  timeoutMs = SAMPLE_TIMEOUT_MS,
): Promise<ReadableStream<Uint8Array> | null> {
  let output!: ReadableStreamDefaultController<Uint8Array>;
  let session: SpeakerSession | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sampleRate = 0;
  // Set once the first audio is in, and so the stream is answered.
  let started = false;
  let over = false;
  let answer: (ok: boolean) => void = () => {};
  const first = new Promise<boolean>((resolve) => {
    answer = resolve;
  });
  // `cancelled`: the listener went away, so the stream is closed already.
  const end = (ok: boolean, cancelled = false) => {
    if (over) return;
    over = true;
    clearTimeout(timer);
    session?.close();
    answer(false);
    if (!started || cancelled) return;
    if (ok) output.close();
    else output.error(new Error("the sample stopped before its end"));
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      output = controller;
    },
    // As when Settings plays another sample before this one is in.
    cancel() {
      end(false, true);
    },
  });
  const opened = await speaker.open(
    {
      onAudio: (frame) => {
        if (over) return;
        if (!started) {
          started = true;
          output.enqueue(header(sampleRate));
          answer(true);
        }
        output.enqueue(frame.pcm);
      },
      onSentenceEnd: () => end(true),
      onSentenceError: () => end(false),
      onClosed: () => end(false),
    },
    choice,
  );
  if (!opened.ok) return null;
  session = opened.session;
  if (over) {
    session.close();
    return null;
  }
  sampleRate = session.format.sampleRate;
  timer = setTimeout(() => end(false), timeoutMs);
  session.say("sample", text);
  return (await first) ? stream : null;
}

/**
 * The header of a WAV file of mono signed 16-bit PCM whose length is not known
 * yet: its sizes say as much as they can hold, as streamed WAV does.
 */
function header(sampleRate: number): Uint8Array {
  const out = new Uint8Array(44);
  const view = new DataView(out.buffer);
  const ascii = (at: number, text: string) => {
    for (let i = 0; i < text.length; i++) out[at + i] = text.charCodeAt(i);
  };
  ascii(0, "RIFF");
  view.setUint32(4, 0xffff_ffff, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, 0xffff_ffff, true);
  return out;
}

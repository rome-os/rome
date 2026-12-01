import { describe, expect, it } from "@rstest/core";
import { THINKING_TONE_MS, thinkingTone } from "./thinking-tone.js";

const samplesOf = (pcm: Uint8Array) => {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  return Array.from({ length: pcm.byteLength / 2 }, (_, i) => view.getInt16(i * 2, true) / 32768);
};

describe("thinkingTone", () => {
  it("is a short tone at the asked rate", () => {
    const pcm = thinkingTone(24_000);
    expect(pcm.byteLength).toBe(((24_000 * THINKING_TONE_MS) / 1000) * 2);
    expect(thinkingTone(16_000).byteLength).toBe(((16_000 * THINKING_TONE_MS) / 1000) * 2);
  });

  it("is soft, and starts and ends in silence so it does not click", () => {
    const samples = samplesOf(thinkingTone(24_000));
    const peak = Math.max(...samples.map(Math.abs));
    expect(peak).toBeGreaterThan(0.05);
    expect(peak).toBeLessThanOrEqual(0.2);
    expect(Math.abs(samples[0] ?? 1)).toBeLessThan(0.01);
    expect(Math.abs(samples.at(-1) ?? 1)).toBeLessThan(0.01);
  });
});

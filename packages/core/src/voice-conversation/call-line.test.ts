import { wellFormedParts } from "@rome/api-types/transcript-parts";
import { describe, expect, it } from "@rstest/core";
import { voiceCallLine, withVoiceCallLines } from "./call-line.js";

const message = (content: unknown) => ({ id: "m", content: JSON.stringify(content) });

describe("voiceCallLine", () => {
  it("says how long it took, in every language", () => {
    expect(voiceCallLine(125)).toEqual({
      type: "status_line",
      text: {
        en: "Voice conversation 2:05",
        "zh-CN": "语音对话 2:05",
        "zh-TW": "語音對話 2:05",
      },
    });
    expect(voiceCallLine(3_725).text.en).toBe("Voice conversation 1:02:05");
    expect(wellFormedParts(voiceCallLine(7))).toEqual([voiceCallLine(7)]);
  });
});

describe("withVoiceCallLines", () => {
  it("reads a conversation stored as its own part as the line", () => {
    const error = { type: "error", error: "limit" };
    const [read] = withVoiceCallLines([message([error, { type: "voice_call", seconds: 7 }])]);
    expect(read).toEqual({ id: "m", content: JSON.stringify([error, voiceCallLine(7)]) });
  });

  it("leaves every other message as it is", () => {
    const others = [
      message([{ type: "text", content: 'the "voice_call" part' }]),
      message([{ type: "voice_call" }]),
      message({ type: "voice_call", seconds: 7 }),
      { id: "m", content: 'plain "voice_call"' },
    ];
    withVoiceCallLines(others).forEach((read, index) => expect(read).toBe(others[index]));
  });
});

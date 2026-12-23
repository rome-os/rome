import { describe, expect, it } from "@rstest/core";
import { withoutRepeatedHeaders } from "../agent/index.js";
import { joinHeaders, STICKY_HEADERS } from "./sticky-headers.js";

describe("joinHeaders", () => {
  it("joins what a turn opens with into headers a second turn leaves out", () => {
    const opening = joinHeaders(["<connections/>", null, '<chat_memory chat="c"/>']) as string;
    const first = withoutRepeatedHeaders(`${opening}\n\nHi`, STICKY_HEADERS, new Map());
    expect(first.prompt).toBe('<connections/>\n<chat_memory chat="c"/>\n\nHi');
    expect(
      withoutRepeatedHeaders(`${opening}\n\nAgain`, STICKY_HEADERS, first.headers).prompt,
    ).toBe("Again");
    expect(joinHeaders([null, null])).toBeNull();
  });
});

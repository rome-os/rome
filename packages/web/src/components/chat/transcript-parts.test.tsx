// @rstest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import type { TranscriptPart } from "@rome/api-types/chat";
import { TRANSCRIPT_PART_TYPES, wellFormedParts } from "@rome/api-types/transcript-parts";
import { afterEach, describe, expect, it } from "@rstest/core";
import i18n from "@/i18n";
import type { ChatMessage } from "@/lib/chat-types";
import samples from "../../../../../tests/fixtures/transcript-parts.json";
import type { ChatRow } from "./chat-view";
import { buildConciergeItems } from "./concierge-groups";
import { renderSingleEntry } from "./entries/render";
import { StatusLineNotice } from "./StatusLineNotice";

// One sample of every kind of part, which the iOS and Android tests draw too:
// docs/domains/chats.md#status-line.
type Draws = "bubble" | "line" | "card" | "none";
interface Sample {
  draws: Draws;
  /** Why a card cannot be a status line. */
  why?: string;
  /** What an app that does not draw the card yet shows in its place. */
  clients?: Partial<Record<"ios" | "android", "fallback" | "none">>;
  part: TranscriptPart;
}
const all = samples as unknown as Sample[];

/** What a Concierge chat draws for a message that holds `part` alone. */
function drawn(part: TranscriptPart): Draws {
  const message = {
    id: "m1",
    sessionId: "c1",
    turnId: "t1",
    role: "assistant",
    content: JSON.stringify([part]),
    createdAt: "2026-12-28T12:00:00.000Z",
  } as ChatMessage;
  const row = {
    kind: "agent",
    key: "m1",
    identity: { name: "Rome", iconUrl: null },
    trace: null,
    messages: [message],
  } as ChatRow;
  const item = buildConciergeItems([row], { typing: false }).find((i) => i.kind !== "separator");
  if (item?.kind === "notice") return item.outage ? "card" : "line";
  if (!renderSingleEntry(part, 0, { sessionId: "c1", messageId: "m1" })) return "none";
  return part.type === "text" ? "bubble" : "card";
}

describe("the shared transcript part samples", () => {
  it("hold one well-formed sample of every kind", () => {
    expect(all.map(({ part }) => part.type).sort()).toEqual([...TRANSCRIPT_PART_TYPES].sort());
    for (const { part } of all) expect(wellFormedParts(part)).toEqual([part]);
  });

  it("add no text-only kind beside the status line", () => {
    // The two others are older than it. A new text-only status is a
    // `status_line` with its own words, so this list does not grow.
    const lines = all.filter(({ draws }) => draws === "line").map(({ part }) => part.type);
    expect(lines.sort()).toEqual(["quota_switch", "status_line", "voice_call"]);
    for (const { draws, why } of all) expect(Boolean(why)).toBe(draws === "card");
  });

  it("let only a card wait for an app, and say so on the phone", () => {
    for (const { draws, part, clients = {} } of all) {
      if (draws !== "card") expect(clients).toEqual({});
      for (const [client, shows] of Object.entries(clients)) {
        // The web draws every kind: the fallback sends people there.
        expect(["ios", "android"]).toContain(client);
        // Only the recap, from before this rule, shows nothing at all.
        expect(shows).toBe(
          part.type === "turn_recap" && client === "android" ? "none" : "fallback",
        );
      }
    }
  });

  for (const { draws, part } of all) {
    it(`draws ${part.type} as ${draws}`, () => expect(drawn(part)).toBe(draws));
  }
});

describe("a status line", () => {
  const text = { en: "Paused", "zh-CN": "已暂停", "zh-TW": "已暫停" };

  afterEach(async () => {
    cleanup();
    await i18n.changeLanguage("en");
  });

  it("says its words in a chat of any kind", async () => {
    await i18n.changeLanguage("en");
    const view = render(<>{renderSingleEntry({ type: "status_line", text }, 0)}</>);
    expect(view.getByRole("note").textContent).toBe("Paused");
  });

  it("speaks the dashboard's language", async () => {
    await i18n.changeLanguage("zh-TW");
    const view = render(<StatusLineNotice text={text} />);
    expect(view.getByRole("note").textContent).toBe("已暫停");
  });

  it("falls back to English for a language it lacks", async () => {
    await i18n.changeLanguage("zh-CN");
    const only = { en: "Paused" } as typeof text;
    expect(render(<StatusLineNotice text={only} />).getByRole("note").textContent).toBe("Paused");
  });

  it("draws nothing without words", () => {
    expect(wellFormedParts({ type: "status_line", text: { en: " " } })).toEqual([]);
  });
});

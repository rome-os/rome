// @rstest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import type { TranscriptPart } from "@rome/api-types/chat";
import { TRANSCRIPT_PART_TYPES, wellFormedParts } from "@rome/api-types/transcript-parts";
import { afterEach, describe, expect, it, rs } from "@rstest/core";

rs.mock("@/hooks/use-dashboard-identity", () => ({
  useDashboardIdentity: () => ({
    data: { kind: "guardian", userId: "seat", displayName: null, avatarUrl: null },
  }),
}));
import { EMPTY_LIVE_TEXT } from "@/hooks/live-text";
import { ThemeProvider } from "@/hooks/use-theme";
import i18n from "@/i18n";
import type { ChatMessage } from "@/lib/chat-types";
import samples from "../../../../../tests/fixtures/transcript-parts.json";
import type { ChatRow } from "./chat-view";
import { ConciergeTranscript } from "./ConciergeTranscript";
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
  /** The words a status line shows, by language. */
  says?: Record<string, string>;
  /** What an app that does not draw the card yet shows in its place. */
  clients?: Partial<Record<"ios" | "android", "fallback" | "none">>;
  part: TranscriptPart;
}
const all = samples as unknown as Sample[];

/** A Concierge chat's row for a message of `parts`. */
function rowOf(...parts: TranscriptPart[]): ChatRow {
  const message = {
    id: "m1",
    sessionId: "c1",
    turnId: "t1",
    role: "assistant",
    content: JSON.stringify(parts),
    createdAt: "2026-12-28T12:00:00.000Z",
  } as ChatMessage;
  return {
    kind: "agent",
    key: "m1",
    identity: { name: "Rome", iconUrl: null },
    trace: null,
    messages: [message],
  } as ChatRow;
}

/** What a Concierge chat draws for a message that holds `part` alone. */
function drawn(part: TranscriptPart): Draws {
  const item = buildConciergeItems([rowOf(part)], { typing: false }).find(
    (i) => i.kind !== "separator",
  );
  if (item?.kind === "notice") return item.outage ? "card" : "line";
  if (!renderSingleEntry(part, 0, { sessionId: "c1", messageId: "m1" })) return "none";
  return part.type === "text" ? "bubble" : "card";
}

function renderChat(...parts: TranscriptPart[]) {
  const identity = { name: "Rome", iconUrl: null };
  return render(
    <ThemeProvider>
      <ConciergeTranscript
        rows={[rowOf(...parts)]}
        live={{
          isStreaming: false,
          runningTurnId: null,
          snapshot: null,
          textStore: EMPTY_LIVE_TEXT,
          identity,
        }}
        actions={{
          onApprovalResolved: () => {},
          onSubmitAppComponent: () => {},
          onDismissAppComponent: () => {},
          interactionResults: new Map(),
        }}
        contentRef={() => {}}
      />
    </ThemeProvider>,
  );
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

  it("shows its sample's words in a Concierge chat, in each language", async () => {
    const { part, says = {} } = all.find((sample) => sample.part.type === "status_line") as Sample;
    expect(Object.keys(says)).toEqual(["en", "zh-CN", "zh-TW"]);
    for (const [language, words] of Object.entries(says)) {
      await i18n.changeLanguage(language);
      renderChat(part);
      expect(screen.getByRole("note").textContent).toBe(words);
      cleanup();
    }
  });

  it("shows beside the reply its message also holds", async () => {
    await i18n.changeLanguage("en");
    renderChat({ type: "text", content: "Done" }, { type: "status_line", text });
    expect(screen.getByText("Done")).toBeTruthy();
    expect(screen.getByRole("note").textContent).toBe("Paused");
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
    for (const other of [undefined, " ", {}]) {
      const only = { en: "Paused", "zh-CN": other } as unknown as typeof text;
      render(<StatusLineNotice text={only} />);
      expect(screen.getByRole("note").textContent).toBe("Paused");
      cleanup();
    }
  });

  it("draws nothing without words", () => {
    expect(wellFormedParts({ type: "status_line", text: { en: " " } })).toEqual([]);
  });
});

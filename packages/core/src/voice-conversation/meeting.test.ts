import { describe, expect, it } from "@rstest/core";
import {
  beginMeeting,
  MEETING_END_PROMPT,
  MEETING_START_PROMPT,
  MeetingChats,
  type MeetingLine,
  type MeetingTurnOptions,
} from "./meeting.js";

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A meeting whose turns the test runs. */
function setup(line?: MeetingLine) {
  const chats = new MeetingChats();
  const kept: number[] = [];
  const turns: {
    prompt: string;
    options: MeetingTurnOptions;
    done(): void;
    fail(): void;
  }[] = [];
  const deps = {
    chats,
    resumeMs: 20,
    keep: async (_chatId: string, ms: number) => kept.push(ms),
    runSystemTurn: (_chatId: string, prompt: string, options: MeetingTurnOptions) =>
      new Promise<boolean>((resolve, reject) =>
        turns.push({
          prompt,
          options,
          done: () => resolve(true),
          fail: () => reject(new Error("no model")),
        }),
      ),
  };
  const call = (on?: MeetingLine) => beginMeeting(deps, "chat", undefined, on);
  const meeting = call(line);
  // A reminder that came due during the call.
  let released = false;
  void chats.over("chat").then(() => {
    released = true;
  });
  return { chats, turns, kept, call, meeting, released: () => released };
}

describe("a voice conversation's meeting", () => {
  it("tells the agent it begins, and ends, then lets go of what waited", async () => {
    const t = setup();
    expect(t.turns.map((turn) => turn.prompt)).toEqual([MEETING_START_PROMPT]);
    expect(t.turns[0]?.options).toMatchObject({ inMeeting: true, quiet: true });
    t.turns[0]?.options.onStart?.();
    // The agent has it, so no spoken turn says it again.
    expect(t.meeting.opening()).toBeUndefined();

    t.meeting.leave("ended");
    expect(t.turns[1]?.prompt).toBe(MEETING_END_PROMPT);
    await settled();
    expect(t.released()).toBe(false);
    t.turns[1]?.done();
    await settled();
    expect(t.released()).toBe(true);
    expect(t.chats.has("chat")).toBe(false);
  });

  it("begins with the person's first words when they come before its own turn", () => {
    const t = setup();
    expect(t.meeting.opening()).toBe(MEETING_START_PROMPT);
    expect(t.meeting.opening()).toBeUndefined();
    // Its own turn is not run any more.
    expect(t.turns[0]?.options.shouldRun?.()).toBe(false);
  });

  it("lets go of what waited though the end could not be told", async () => {
    const t = setup();
    t.meeting.opening();
    t.meeting.leave("ended");
    t.turns[1]?.fail();
    await settled();
    expect(t.released()).toBe(true);
  });

  it("tells nothing when the call fails, or when the agent never heard of the meeting", async () => {
    const lost = setup();
    lost.meeting.opening();
    lost.meeting.leave("failed");
    const unheard = setup();
    unheard.meeting.leave("ended");
    await settled();
    for (const t of [lost, unheard]) {
      expect(t.turns).toHaveLength(1);
      expect(t.released()).toBe(true);
    }
    expect(unheard.turns[0]?.options.shouldRun?.()).toBe(false);
  });

  it("stays open a moment after a lost connection, and goes on when the client calls again", async () => {
    const t = setup();
    t.meeting.opening();
    t.meeting.leave("lost");
    const again = t.call({ elapsedMs: 60_000 });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(t.released()).toBe(false);
    // The agent is not told again.
    expect(again.opening()).toBeUndefined();
    expect(t.turns).toHaveLength(1);
    // The line that was lost has no say any more.
    t.meeting.leave("ended");
    expect(t.turns).toHaveLength(1);

    again.leave("ended");
    expect(t.turns[1]?.prompt).toBe(MEETING_END_PROMPT);
    // One call, with its whole length.
    expect(t.kept).toHaveLength(1);
    expect(t.kept[0]).toBeGreaterThanOrEqual(60_000);
  });

  it("ends telling the agent nothing when no one calls again", async () => {
    const t = setup();
    t.meeting.opening();
    t.meeting.leave("lost");
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(t.released()).toBe(true);
    expect(t.turns).toHaveLength(1);
    expect(t.kept).toEqual([]);
    // The next call is a meeting of its own.
    expect(t.call().opening()).toBe(MEETING_START_PROMPT);
  });

  it("replaces a connection this side has not noticed is gone", () => {
    let replaced = 0;
    const t = setup({ replaced: () => (replaced += 1) });
    t.call();
    expect(replaced).toBe(1);
    expect(t.released()).toBe(false);
  });

  it("does not tell the agent again when Rome itself restarted during the call", () => {
    const t = setup({ elapsedMs: 5_000 });
    expect(t.turns).toHaveLength(0);
    expect(t.meeting.opening()).toBeUndefined();
    t.meeting.leave("ended");
    expect(t.turns[0]?.prompt).toBe(MEETING_END_PROMPT);
  });

  it("waits for the last of several calls in a chat", async () => {
    const chats = new MeetingChats();
    const first = chats.begin("chat");
    let over = false;
    void chats.over("chat").then(() => {
      over = true;
    });
    const second = chats.begin("chat");
    first();
    await settled();
    expect(over).toBe(false);
    second();
    await settled();
    expect(over).toBe(true);
    await chats.over("another chat");
  });
});

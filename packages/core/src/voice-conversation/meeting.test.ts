import { describe, expect, it } from "@rstest/core";
import {
  beginMeeting,
  MEETING_END_PROMPT,
  MEETING_START_PROMPT,
  type MeetingLine,
  type MeetingTurnOptions,
  type RunningMeetings,
} from "./meeting.js";

/** A meeting whose turns the test starts. */
function setup(line?: MeetingLine) {
  const running: RunningMeetings = new Map();
  const kept: number[] = [];
  const turns: { prompt: string; options: MeetingTurnOptions }[] = [];
  const deps = {
    running,
    resumeMs: 20,
    keep: async (_chatId: string, ms: number) => kept.push(ms),
    runSystemTurn: async (_chatId: string, prompt: string, options: MeetingTurnOptions) => {
      turns.push({ prompt, options });
      return true;
    },
  };
  const call = (on?: MeetingLine) => beginMeeting(deps, "chat", undefined, on);
  const meeting = call(line);
  return { running, turns, kept, call, meeting };
}

describe("a voice conversation's meeting", () => {
  it("tells the agent it begins, and ends", () => {
    const t = setup();
    expect(t.turns.map((turn) => turn.prompt)).toEqual([MEETING_START_PROMPT]);
    expect(t.turns[0]?.options).toMatchObject({ quiet: true });
    t.turns[0]?.options.onStart?.();
    // The agent has it, so no spoken turn says it again.
    expect(t.meeting.opening()).toBeUndefined();

    t.meeting.leave("ended");
    expect(t.turns[1]?.prompt).toBe(MEETING_END_PROMPT);
    expect(t.running.size).toBe(0);
  });

  it("begins with the person's first words when they come before its own turn", () => {
    const t = setup();
    expect(t.meeting.opening()).toBe(MEETING_START_PROMPT);
    expect(t.meeting.opening()).toBeUndefined();
    // Its own turn is not run any more.
    expect(t.turns[0]?.options.shouldRun?.()).toBe(false);
  });

  it("tells nothing when the call fails, or when the agent never heard of the meeting", () => {
    const lost = setup();
    lost.meeting.opening();
    lost.meeting.leave("failed");
    const unheard = setup();
    unheard.meeting.leave("ended");
    for (const t of [lost, unheard]) {
      expect(t.turns).toHaveLength(1);
      expect(t.running.size).toBe(0);
    }
    expect(unheard.turns[0]?.options.shouldRun?.()).toBe(false);
  });

  it("stays open a moment after a lost connection, and goes on when the client calls again", async () => {
    const t = setup();
    t.meeting.opening();
    t.meeting.leave("lost");
    const again = t.call({ elapsedMs: 60_000 });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(t.running.size).toBe(1);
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
    expect(t.running.size).toBe(0);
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
    expect(t.running.size).toBe(1);
  });

  it("does not tell the agent again when Rome itself restarted during the call", () => {
    const t = setup({ elapsedMs: 5_000 });
    expect(t.turns).toHaveLength(0);
    expect(t.meeting.opening()).toBeUndefined();
    t.meeting.leave("ended");
    expect(t.turns[0]?.prompt).toBe(MEETING_END_PROMPT);
  });
});

import { describe, expect, it, rs } from "@rstest/core";
import {
  beginMeeting,
  resumeLive,
  endMeeting,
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
    runTurn: async (_chatId: string, prompt: string, options: MeetingTurnOptions) => {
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

  it("tells the agent of a call that fails, and keeps no line", () => {
    const t = setup();
    t.meeting.opening();
    t.meeting.leave("failed");
    expect(t.turns[1]?.prompt).toBe(MEETING_END_PROMPT);
    expect(t.kept).toEqual([]);
    expect(t.running.size).toBe(0);
  });

  it("does not tell of the end an agent that never heard of the meeting", () => {
    const t = setup();
    t.meeting.leave("ended");
    expect(t.turns).toHaveLength(1);
    expect(t.turns[0]?.options.shouldRun?.()).toBe(false);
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
    expect(t.kept).toHaveLength(1);
  });

  it("ends, telling the agent and keeping no line, when no one calls again", async () => {
    const t = setup();
    t.meeting.opening();
    t.meeting.leave("lost");
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(t.running.size).toBe(0);
    expect(t.turns).toHaveLength(2);
    expect(t.turns[1]?.prompt).toBe(MEETING_END_PROMPT);
    expect(t.kept).toEqual([]);
    // The next call is a meeting of its own.
    expect(t.call().opening()).toBe(MEETING_START_PROMPT);
  });

  it("keeps one clock, whatever a client that calls again says", () => {
    rs.useFakeTimers();
    try {
      const t = setup();
      t.meeting.opening();
      rs.advanceTimersByTime(600_000);
      t.meeting.leave("lost");
      // The iOS app does not say how long the call has lasted.
      const again = t.call();
      expect(again.startedAt).toBe(t.meeting.startedAt);
      rs.advanceTimersByTime(5_000);
      again.leave("ended");
      expect(t.kept).toEqual([605_000]);
    } finally {
      rs.useRealTimers();
    }
  });

  it("ends as hung up on a connection that was not on it yet", () => {
    const t = setup();
    t.meeting.opening();
    t.meeting.leave("lost");
    endMeeting(t.running, "another chat");
    expect(t.running.size).toBe(1);
    endMeeting(t.running, "chat");
    expect(t.running.size).toBe(0);
    expect(t.turns[1]?.prompt).toBe(MEETING_END_PROMPT);
    expect(t.kept).toHaveLength(1);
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
    // Only the client still knows how long it lasted.
    expect(t.kept[0]).toBeGreaterThanOrEqual(5_000);
  });
});

it("keeps the remaining live transcript for the ending turn without starting another speaker", () => {
  const t = setup({ liveContext: () => "first" });
  expect(t.turns).toHaveLength(0);
  t.meeting.leave("lost");
  t.call({ liveContext: () => "second" }).leave("ended");
  expect(t.turns.map((turn) => turn.prompt)).toEqual([MEETING_END_PROMPT + "firstsecond"]);
});

it("remembers the effective line through a drop, including a Classic fallback", () => {
  const t = setup({ liveContext: () => "" });
  t.meeting.leave("lost");
  expect(resumeLive(t.running, "chat")).toBe(true);
  t.call({ elapsedMs: 100 }).leave("lost");
  expect(resumeLive(t.running, "chat")).toBe(false);
  t.call({ elapsedMs: 200 }).leave("ended");
  expect(resumeLive(t.running, "chat")).toBeUndefined();
});

import { describe, expect, it } from "@rstest/core";
import { parseDeferInput } from "./defer.js";

// A fixed "now" on a minute boundary keeps the ceil math easy to reason about.
const NOW = Date.parse("2026-06-25T12:00:00.000Z");

describe("parseDeferInput", () => {
  it("requires a non-empty name", () => {
    expect(parseDeferInput({ afterMinutes: 5 }, NOW).ok).toBe(false);
    // The note is required too: the session that wakes may not be this one.
    expect(parseDeferInput({ name: "x", afterMinutes: 5 }, NOW)).toMatchObject({
      ok: false,
      error: expect.stringContaining("defer.note"),
    });
    expect(parseDeferInput({ name: "x", note: "  ", afterMinutes: 5 }, NOW).ok).toBe(false);
    // whitespace-only is trimmed to empty and rejected
    expect(parseDeferInput({ note: "n", name: "   ", afterMinutes: 5 }, NOW).ok).toBe(false);
  });

  it("trims the name", () => {
    const r = parseDeferInput({ note: "n", name: "  check CI  ", afterMinutes: 5 }, NOW);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.wakeUp.name).toBe("check CI");
  });

  it("requires exactly one of afterMinutes/at", () => {
    expect(parseDeferInput({ note: "n", name: "x" }, NOW).ok).toBe(false);
    expect(
      parseDeferInput({ note: "n", name: "x", afterMinutes: 5, at: "2026-06-25T13:00:00Z" }, NOW)
        .ok,
    ).toBe(false);
  });

  it("rejects a non-positive or non-integer afterMinutes", () => {
    expect(parseDeferInput({ note: "n", name: "x", afterMinutes: 0 }, NOW).ok).toBe(false);
    expect(parseDeferInput({ note: "n", name: "x", afterMinutes: -5 }, NOW).ok).toBe(false);
    expect(parseDeferInput({ note: "n", name: "x", afterMinutes: 1.5 }, NOW).ok).toBe(false);
  });

  it("resolves afterMinutes to an absolute minute-aligned instant", () => {
    const r = parseDeferInput({ note: "n", name: "check CI", afterMinutes: 5 }, NOW);
    expect(r.ok).toBe(true);
    if (r.ok && r.wakeUp.kind === "time") {
      expect(r.wakeUp.name).toBe("check CI");
      expect(new Date(r.wakeUp.fireAtMs).toISOString()).toBe("2026-06-25T12:05:00.000Z");
    }
  });

  it("ceils to the next whole minute when now is mid-minute (never the past)", () => {
    // now at :30s, afterMinutes 1 -> raw 12:01:30 -> ceil -> 12:02:00.
    const now = Date.parse("2026-06-25T12:00:30.000Z");
    const r = parseDeferInput({ note: "n", name: "x", afterMinutes: 1 }, now);
    expect(r.ok).toBe(true);
    if (r.ok && r.wakeUp.kind === "time")
      expect(new Date(r.wakeUp.fireAtMs).toISOString()).toBe("2026-06-25T12:02:00.000Z");
  });

  it("accepts an absolute ISO instant", () => {
    const r = parseDeferInput({ note: "n", name: "x", at: "2026-06-25T18:30:00Z" }, NOW);
    expect(r.ok).toBe(true);
    if (r.ok && r.wakeUp.kind === "time")
      expect(new Date(r.wakeUp.fireAtMs).toISOString()).toBe("2026-06-25T18:30:00.000Z");
  });

  it("rejects an at-instant in the past", () => {
    expect(parseDeferInput({ note: "n", name: "x", at: "2020-01-01T00:00:00Z" }, NOW).ok).toBe(
      false,
    );
  });

  it("rejects an unparseable at-instant", () => {
    expect(parseDeferInput({ note: "n", name: "x", at: "tomorrow" }, NOW).ok).toBe(false);
  });
});

describe("parseDeferInput with an event", () => {
  const filter = [
    { field: "deviceId", equals: "mac" },
    { field: "scopeId", equals: "chat:1" },
    { field: "requestId", equals: "a" },
  ];
  const consentWait = (overrides: Record<string, unknown> = {}, taskChecks = false) =>
    parseDeferInput(
      {
        name: "Mac access",
        note: "Open Notes",
        event: {
          eventName: "computer.consent.changed",
          filter,
          afterRevision: 2,
          expiresInMs: 30_000,
          ...overrides,
        },
      },
      NOW,
      { taskChecks },
    );

  it("derives a task check consent deadline from the remaining time", () => {
    const waitingFor = "Mac access";
    expect(consentWait({ waitingFor }, true)).toMatchObject({
      ok: true,
      wakeUp: { waitingFor, deadlineMs: NOW + 35_000 },
    });
    expect(consentWait({}, true)).toMatchObject({
      ok: false,
      error: expect.stringContaining("waitingFor is required"),
    });
    expect(consentWait({ waitingFor, expiresInMs: undefined }, true)).toMatchObject({
      ok: false,
      error: expect.stringContaining("deadline is required"),
    });
  });

  it("bounds a computer consent wait for an ordinary chat and keeps the cursor outside its filter", () => {
    expect(consentWait()).toMatchObject({
      ok: true,
      wakeUp: {
        event: { filter, sourcePattern: "rome-node", afterRevision: 2 },
        deadlineMs: NOW + 35_000,
      },
    });
    expect(consentWait({ expiresInMs: 0 })).toMatchObject({
      ok: true,
      wakeUp: { deadlineMs: NOW + 5_000 },
    });
    expect(consentWait({ deadline: new Date(NOW + 600_000).toISOString() }).ok).toBe(true);
  });

  it.each([
    { filter: [] },
    { filter: [filter[0], filter[0]] },
    { filter: [...filter, { field: "status", equals: "authorized" }] },
    { filter: [...filter, { field: "afterRevision", equals: "2" }] },
    { sourcePattern: "another-producer" },
    { afterRevision: -1 },
    { expiresInMs: -1 },
    { expiresInMs: undefined },
    { deadline: "2001-01-01T00:00:00Z" },
    { deadline: new Date(NOW).toISOString() },
    { deadline: new Date(NOW + 600_001).toISOString() },
    { expiresInMs: 600_000 },
    { eventName: "ci.done" },
  ])("rejects an invalid consent wait %j", (overrides) => {
    expect(consentWait(overrides).ok).toBe(false);
  });

  it("trims the event's match strings", () => {
    const r = parseDeferInput(
      {
        name: "CI",
        note: "n",
        event: {
          eventName: "  ci.done ",
          sourcePattern: " connector ",
          filter: [{ field: " pr.number ", equals: " 12" }],
          waitingFor: " the CI run ",
          deadline: "2030-01-01T00:00:00Z",
        },
        chatId: " task-1 ",
      },
      NOW,
      { taskChecks: true },
    );
    expect(r.ok).toBe(true);
    if (r.ok && r.wakeUp.kind === "event") {
      expect(r.wakeUp.event).toEqual({
        eventName: "ci.done",
        sourcePattern: "connector",
        // `equals` is matched against payload values verbatim, so it isn't trimmed.
        filter: [{ field: "pr.number", equals: " 12" }],
      });
      expect(r.wakeUp).toMatchObject({
        waitingFor: "the CI run",
        deadlineMs: Date.UTC(2030, 0, 1),
        chatId: "task-1",
      });
    }
  });

  it("waits for an event without a label or a deadline for an agent whose policy asks for neither", () => {
    expect(
      parseDeferInput({ name: "CI", note: "n", event: { eventName: "ci.done" } }, NOW),
    ).toEqual({
      ok: true,
      wakeUp: { kind: "event", name: "CI", note: "n", event: { eventName: "ci.done" } },
    });
  });

  it("needs a deadline in the future and a label for what it waits for, for an agent whose policy asks", () => {
    const wait = (event: Record<string, unknown>) =>
      parseDeferInput({ name: "CI", note: "n", event: { eventName: "ci.done", ...event } }, NOW, {
        taskChecks: true,
      });
    expect(wait({ deadline: "2030-01-01T00:00:00Z" })).toMatchObject({
      ok: false,
      error: expect.stringContaining("waitingFor is required"),
    });
    expect(wait({ waitingFor: "the run" })).toMatchObject({
      ok: false,
      error: expect.stringContaining("deadline is required"),
    });
    expect(wait({ waitingFor: "the run", deadline: "2000-01-01T00:00:00Z" })).toMatchObject({
      ok: false,
      error: expect.stringContaining("deadline is in the past"),
    });
  });

  it("requires exactly one of afterMinutes/at/event", () => {
    expect(
      parseDeferInput(
        { note: "n", name: "x", afterMinutes: 5, event: { eventName: "ci.done" } },
        NOW,
      ).ok,
    ).toBe(false);
    expect(
      parseDeferInput(
        { note: "n", name: "x", at: "2026-06-25T13:00:00Z", event: { eventName: "e" } },
        NOW,
      ).ok,
    ).toBe(false);
  });

  // In a live run a model nested a field one level off, and zod's default
  // stripping dropped it without a word. An unknown key at either level is an
  // error naming where it sits.
  it("rejects an unknown key instead of silently dropping it", () => {
    const top = parseDeferInput(
      {
        note: "n",
        name: "x",
        event: { eventName: "e", waitingFor: "e", deadline: "2030-01-01T00:00:00Z" },
        memo: "y",
      },
      NOW,
    );
    expect(top).toMatchObject({ ok: false });
    if (!top.ok) expect(top.error).toMatch(/^defer: .*memo/);

    const nested = parseDeferInput(
      {
        note: "n",
        name: "x",
        event: { eventName: "e", waitingFor: "e", deadline: "2030-01-01T00:00:00Z", source: "ci" },
      },
      NOW,
    );
    expect(nested).toMatchObject({ ok: false });
    if (!nested.ok) expect(nested.error).toMatch(/^defer\.event: .*source/);
  });

  it("rejects a blank eventName, a blank sourcePattern, or a filter path with an empty segment", () => {
    expect(parseDeferInput({ note: "n", name: "x", event: { eventName: "  " } }, NOW).ok).toBe(
      false,
    );
    expect(
      parseDeferInput({ note: "n", name: "x", event: { eventName: "e", sourcePattern: " " } }, NOW)
        .ok,
    ).toBe(false);
    expect(
      parseDeferInput(
        { name: "x", event: { eventName: "e", filter: [{ field: "a..b", equals: "1" }] } },
        NOW,
      ).ok,
    ).toBe(false);
  });
});

import { describe, it, expect, rs } from "@rstest/core";
import type { ActionResult } from "@rome-os/app-runtime";
import {
  normalizeRoutineDraftForCard,
  proposeRoutineTools,
  type RoutineActivationGate,
} from "./propose-routine-tool.js";

const validInput = {
  kind: "event",
  sentence: "When you get an email from Dana, Rome will summarize it and notify you.",
  name: "Landlord emails",
  watchLabel: "Gmail · new email",
  filterSummary: "sender is dana@example.com",
  thenSummary: "summarize it and notify you",
  eventName: "provider:event:gmail.gmail_new_gmail_message",
  filter: [{ field: "from.email", equals: "dana@example.com" }],
  actionName: "system:summon",
  args: { agentName: "main", prompt: "Summarize the email." },
};

const validSchedule = {
  kind: "schedule",
  sentence: "Every Friday at 9:00 AM, Rome will remind you to send your weekly update.",
  name: "Weekly update reminder",
  watchLabel: "Every Friday at 9:00 AM",
  thenSummary: "remind you to send your weekly update",
  tzid: "America/Los_Angeles",
  localTime: "09:00",
  rrule: "FREQ=WEEKLY;BYDAY=FR",
  actionName: "system:summon",
  args: { agentName: "main", prompt: "Remind the guardian to send their weekly update." },
};

describe("normalizeRoutineDraftForCard", () => {
  it("shapes a valid draft into a create-ready event-bus trigger plus display fields", () => {
    const result = normalizeRoutineDraftForCard(validInput);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.draft.trigger).toEqual({
      type: "event-bus",
      eventName: "provider:event:gmail.gmail_new_gmail_message",
      filter: [{ field: "from.email", equals: "dana@example.com" }],
    });
    expect(result.draft.name).toBe("Landlord emails");
    expect(result.draft.actionName).toBe("system:summon");
    expect(result.draft.filterSummary).toBe("sender is dana@example.com");
  });

  const github = { service: "github", event: "pull_request", args: { repo: "acme/web" } };
  const { eventName: _name, ...withoutEvent } = validInput;

  it("shapes a source into the trigger that create_routine takes", () => {
    const result = normalizeRoutineDraftForCard({
      ...withoutEvent,
      source: { ...github, account: " octocat " },
      filter: [{ field: "action", equals: "opened" }],
    });
    expect(result).toMatchObject({
      ok: true,
      draft: {
        trigger: {
          type: "event-bus",
          eventName: "provider:event:github.pull_request",
          ...github,
          account: "octocat",
          filter: [{ field: "action", equals: "opened" }],
        },
      },
    });
  });

  it.each([
    ["no event", { service: "github" }],
    ["args that are no object", { ...github, args: ["acme/web"] }],
    ["a field that no source has", { ...github, repo: "acme/web" }],
  ])("refuses a source with %s", (_what, source) => {
    const result = normalizeRoutineDraftForCard({ ...withoutEvent, source });
    expect(result).toEqual({
      ok: false,
      error: expect.stringContaining("propose_routine.source"),
    });
  });

  it("refuses a source beside an eventName", () => {
    expect(normalizeRoutineDraftForCard({ ...validInput, source: github }).ok).toBe(false);
  });

  it("omits the filter when none is given so the routine watches every event of the type", () => {
    const noFilter = { ...validInput, filter: undefined, filterSummary: undefined };
    const result = normalizeRoutineDraftForCard(noFilter);
    expect(result.ok).toBe(true);
    if (!result.ok || result.draft.trigger.type !== "event-bus") throw new Error("expected event");
    expect(result.draft.trigger.filter).toBeUndefined();
    expect(result.draft.filterSummary).toBeUndefined();
  });

  it.each([
    "sentence",
    "name",
    "watchLabel",
    "thenSummary",
    "eventName",
    "actionName",
  ])("fails closed when required field %s is missing", (field) => {
    const broken = { ...validInput, [field]: "" };
    const result = normalizeRoutineDraftForCard(broken);
    expect(result.ok).toBe(false);
  });

  it("rejects array args — the routine engine spreads a single object", () => {
    const result = normalizeRoutineDraftForCard({ ...validInput, args: [{ a: 1 }] });
    expect(result.ok).toBe(false);
  });

  it("rejects a filter condition with a blank field path", () => {
    const result = normalizeRoutineDraftForCard({
      ...validInput,
      filter: [{ field: "  ", equals: "x" }],
    });
    expect(result.ok).toBe(false);
  });

  it('rejects a draft whose kind is not "event", "schedule", or "manual"', () => {
    const result = normalizeRoutineDraftForCard({ ...validInput, kind: "poll" });
    expect(result.ok).toBe(false);
  });

  it("shapes a manual draft into a manual trigger with no trigger config", () => {
    const result = normalizeRoutineDraftForCard({
      kind: "manual",
      sentence: "A morning briefing you can run by hand whenever you want it.",
      name: "Morning briefing",
      watchLabel: "Run on demand",
      thenSummary: "pull your day and send you a briefing",
      actionName: "system:summon",
      args: { agentName: "main", prompt: "Build the morning briefing." },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.draft.trigger).toEqual({ type: "manual" });
    // Manual routines carry no payload filter.
    expect(result.draft.filterSummary).toBeUndefined();
  });

  it("shapes a valid schedule draft into a schedule trigger with no filter", () => {
    const result = normalizeRoutineDraftForCard(validSchedule);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.draft.trigger).toEqual({
      type: "schedule",
      tzid: "America/Los_Angeles",
      tzMode: "floating",
      localTime: "09:00",
      rrule: "FREQ=WEEKLY;BYDAY=FR",
    });
    // A schedule never carries a payload filter summary, even if one slips in.
    expect(result.draft.filterSummary).toBeUndefined();
  });

  it("shapes a fixed recurring schedule when tzMode is fixed", () => {
    const result = normalizeRoutineDraftForCard({ ...validSchedule, tzMode: "fixed" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.draft.trigger).toEqual({
      type: "schedule",
      tzid: "America/Los_Angeles",
      tzMode: "fixed",
      localTime: "09:00",
      rrule: "FREQ=WEEKLY;BYDAY=FR",
    });
  });

  it("rejects an invalid tzMode", () => {
    const result = normalizeRoutineDraftForCard({ ...validSchedule, tzMode: "sticky" });
    expect(result.ok).toBe(false);
  });

  it("shapes a one-off schedule (date, no rrule)", () => {
    const result = normalizeRoutineDraftForCard({
      ...validSchedule,
      rrule: undefined,
      date: "2099-07-01",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.draft.trigger).toEqual({
      type: "schedule",
      tzid: "America/Los_Angeles",
      // A dated one-off pins to a fixed absolute zone at creation.
      tzMode: "fixed",
      localTime: "09:00",
      date: "2099-07-01",
    });
  });

  it.each(["tzid", "localTime"])("fails a schedule draft missing %s", (field) => {
    const result = normalizeRoutineDraftForCard({ ...validSchedule, [field]: "" });
    expect(result.ok).toBe(false);
  });

  it("rejects a schedule with a malformed localTime", () => {
    const result = normalizeRoutineDraftForCard({ ...validSchedule, localTime: "9am" });
    expect(result.ok).toBe(false);
  });

  it("rejects a schedule that sets both rrule and date", () => {
    const result = normalizeRoutineDraftForCard({ ...validSchedule, date: "2026-07-01" });
    expect(result.ok).toBe(false);
  });

  // "Turn it on" creates the routine, so a draft that a new routine's rules
  // refuse never reaches the card.
  it.each([
    ["a MONTHLY rule without a day of the month", { rrule: "FREQ=MONTHLY" }],
    [
      "a biweekly rule the scheduler would run weekly",
      { rrule: "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO" },
    ],
    ["a WEEKLY rule without a day", { rrule: "FREQ=WEEKLY" }],
    ["a rule that ends after a count", { rrule: "FREQ=DAILY;COUNT=3" }],
    ["a date no calendar has", { rrule: undefined, date: "2099-02-30" }],
  ])("refuses %s", (_label, fields) => {
    const result = normalizeRoutineDraftForCard({ ...validSchedule, ...fields });
    expect(result.ok).toBe(false);
  });

  it("refuses an event filter field with an empty part", () => {
    const result = normalizeRoutineDraftForCard({
      ...validInput,
      filter: [{ field: "from..email", equals: "a@example.test" }],
    });
    expect(result.ok).toBe(false);
  });

  // Intl.supportedValuesOf lists canonical names only, so a resolvable alias
  // such as Etc/UTC is missing from it.
  it.each([
    "UTC",
    "Etc/UTC",
    "America/Los_Angeles",
  ])("accepts the resolvable timezone %s", (tzid) => {
    const result = normalizeRoutineDraftForCard({ ...validSchedule, tzid });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.draft.trigger).toMatchObject({ type: "schedule", tzid });
  });

  it("rejects an unknown IANA timezone", () => {
    const result = normalizeRoutineDraftForCard({ ...validSchedule, tzid: "Mars/Olympus" });
    expect(result.ok).toBe(false);
  });

  const gate: RoutineActivationGate = {
    canCallAction: () => "permitted",
    validateArgs: () => null,
    accountToName: () => null,
    eventError: () => null,
    routineKeyFor: () => undefined,
  };
  const runAction = async (): Promise<ActionResult> => ({ status: "ok" });

  it("is offered only where the place draws cards", () => {
    const names = (widgets: "card" | "plain_text") =>
      proposeRoutineTools({ widgets, hasSpeaker: true, gate, runAction }).map((t) => t.name);
    expect(names("card")).toEqual(["propose_routine"]);
    expect(names("plain_text")).toEqual([]);
  });

  // A fork has no speaker but must keep advertising the tool, so its catalog
  // matches its source. Nothing delivers a card, so the handler refuses instead
  // of claiming one was shown.
  describe("a session with no speaker", () => {
    const params = { widgets: "card", gate, runAction } as const;

    it("advertises the tool the same as a session with one", () => {
      const strip = (hasSpeaker: boolean) =>
        proposeRoutineTools({ ...params, hasSpeaker }).map(
          ({ name, description, inputSchema }) => ({ name, description, inputSchema }),
        );
      expect(strip(false)).toEqual(strip(true));
    });

    it("refuses instead of claiming the card was delivered", async () => {
      const [tool] = proposeRoutineTools({ ...params, hasSpeaker: false });
      const res = await tool.handler(validInput);
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toContain("NOT shown");
      expect(res.content[0].text).not.toContain("has been delivered");
    });
  });

  // No click on such a card could turn the routine on.
  it.each([
    false,
    true,
  ])("refuses a draft that must name an account (activate: %s)", async (activate) => {
    const ran = rs.fn(runAction);
    const [tool] = proposeRoutineTools({
      widgets: "card",
      hasSpeaker: true,
      gate: {
        ...gate,
        accountToName: (_action, _args, account) => (account ? null : "Say which one: ann, bob."),
      },
      runAction: ran,
    });
    const refused = await tool.handler({ ...validInput, activate });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("Say which one: ann, bob.");
    expect(ran).not.toHaveBeenCalled();
    const named = await tool.handler({ ...validInput, account: "ann" });
    expect(named.isError).toBeUndefined();
  });

  it("refuses an event draft whose account is wrong or missing, and keeps the one it names", async () => {
    const { eventName: _name, ...withoutEvent } = validInput;
    const source = { service: "gmail", event: "new_message" };
    const [tool] = proposeRoutineTools({
      widgets: "card",
      hasSpeaker: true,
      gate: { ...gate, eventError: ({ account }) => (account ? null : "Say whose.") },
      runAction,
    });
    const refused = await tool.handler({ ...withoutEvent, source });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("Say whose.");
    const named = { ...withoutEvent, source: { ...source, account: "yu@acme.com" } };
    expect((await tool.handler(named)).isError).toBeUndefined();
    expect(normalizeRoutineDraftForCard(named)).toMatchObject({
      draft: { trigger: { account: "yu@acme.com" } },
    });
  });

  // `activate: true` creates the routine on the guardian's explicit
  // instruction, but only through the agent's own create_routine and only for
  // a target the agent may call — otherwise the click stays the gate.
  describe("propose_routine activate: true", () => {
    type Call = { name: string; input: unknown };
    const setup = (opts: {
      permissions?: Record<string, "permitted" | "denied" | "unknown">;
      argsError?: string;
      createResult?: ActionResult;
      createThrows?: boolean;
      hasSpeaker?: boolean;
    }) => {
      const calls: Call[] = [];
      const permissions = opts.permissions ?? {};
      const [tool] = proposeRoutineTools({
        widgets: "card",
        hasSpeaker: opts.hasSpeaker ?? true,
        gate: {
          canCallAction: (name) => permissions[name] ?? "permitted",
          validateArgs: () => opts.argsError ?? null,
          accountToName: () => null,
          eventError: () => null,
          routineKeyFor: (toolUseId) => `chat-routine:turn-1:${toolUseId}`,
        },
        runAction: async (name, input) => {
          calls.push({ name, input });
          if (opts.createThrows) throw new Error("worker RPC timed out");
          return opts.createResult ?? { status: "ok", data: { routineId: "r-42" } };
        },
      });
      const run = async (input: Record<string, unknown>, toolUseId: string | null = "toolu_1") =>
        tool.handler(input, toolUseId === null ? undefined : { toolUseId });
      return { calls, run };
    };
    const DRAFTED = "A draft card was shown instead";

    it("creates the routine via create_routine and reports it active", async () => {
      const { calls, run } = setup({});
      const res = await run({ ...validSchedule, activate: true });
      expect(res.isError).toBeUndefined();
      expect(calls).toEqual([
        {
          name: "system:create_routine",
          input: {
            // Derived from the tool call, so the drain computes the card's key
            // itself instead of reading it from this result.
            key: "chat-routine:turn-1:toolu_1",
            name: "Weekly update reminder",
            trigger: {
              type: "schedule",
              tzid: "America/Los_Angeles",
              tzMode: "floating",
              localTime: "09:00",
              rrule: "FREQ=WEEKLY;BYDAY=FR",
            },
            actionName: "system:summon",
            args: validSchedule.args,
          },
        },
      ]);
      expect(res.content[0].text).toContain('Routine "Weekly update reminder" is on (id r-42)');
      expect(res.content[0].text).toContain("Do NOT call any create action");
    });

    it("falls back to a draft card when the agent may not call the target", async () => {
      const { calls, run } = setup({ permissions: { "system:summon": "denied" } });
      const res = await run({ ...validInput, activate: true });
      expect(calls).toEqual([]);
      expect(res.isError).toBeUndefined();
      expect(res.content[0].text).toContain(DRAFTED);
      expect(res.content[0].text).toContain(
        '"system:summon" is not an action you are permitted to call',
      );
    });

    it("falls back to a draft card when the agent may not call create_routine", async () => {
      const { calls, run } = setup({ permissions: { "system:create_routine": "denied" } });
      const res = await run({ ...validInput, activate: true });
      expect(calls).toEqual([]);
      expect(res.isError).toBeUndefined();
      expect(res.content[0].text).toContain(DRAFTED);
    });

    it("falls back to a draft card when the call has no tool-use id to key by", async () => {
      const { calls, run } = setup({});
      const res = await run({ ...validInput, activate: true }, null);
      expect(calls).toEqual([]);
      expect(res.content[0].text).toContain(DRAFTED);
    });

    it("errors without a card for an unregistered target action", async () => {
      const { calls, run } = setup({ permissions: { "system:summon": "unknown" } });
      const res = await run({ ...validInput, activate: true });
      expect(calls).toEqual([]);
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toContain("not a registered action");
    });

    // create_routine checks only that the target exists, so the args check the
    // card's "Turn it on" gets must run here too.
    it("creates nothing when the args don't fit the target action's schema", async () => {
      const { calls, run } = setup({
        argsError: 'args do not satisfy the input schema for action "system:summon"',
      });
      const res = await run({ ...validInput, activate: true });
      expect(calls).toEqual([]);
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toContain("do not satisfy the input schema");
    });

    // A throw doesn't say whether the row was saved: show the card (its lookup
    // settles it) and stop the agent from retrying under a new key.
    it("reports an uncertain outcome, not an error, when create_routine throws", async () => {
      const { calls, run } = setup({ createThrows: true });
      const res = await run({ ...validInput, activate: true });
      expect(calls).toHaveLength(1);
      expect(res.isError).toBeUndefined();
      expect(res.content[0].text).toContain("may or may not exist");
      expect(res.content[0].text).toContain("do NOT call propose_routine");
    });

    // The key is this call's own, so a duplicate means its routine was saved.
    it("treats an already-taken key as this call's routine, not a retry", async () => {
      const { run } = setup({
        createResult: {
          status: "error",
          error: 'a routine with key "chat-routine:turn-1:toolu_1" already exists (id r-1)',
        },
      });
      const res = await run({ ...validInput, activate: true });
      expect(res.isError).toBeUndefined();
      expect(res.content[0].text).toContain("do NOT call propose_routine");
    });

    it("relays a create_routine rejection as an error without a card", async () => {
      const { run } = setup({
        createResult: { status: "error", error: "FREQ=WEEKLY requires BYDAY" },
      });
      const res = await run({ ...validSchedule, activate: true });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toContain("FREQ=WEEKLY requires BYDAY");
      expect(res.content[0].text).toContain("NOT created");
    });

    // The action's raw result, not the shaped output a tool call hands the model.
    it("treats a result with no routine id as not created", async () => {
      const { run } = setup({ createResult: { status: "ok", data: {} } });
      const res = await run({ ...validInput, activate: true });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toContain("create_routine returned no routineId");
    });

    it("never creates on a session with no speaker", async () => {
      const { calls, run } = setup({ hasSpeaker: false });
      const res = await run({ ...validInput, activate: true });
      expect(calls).toEqual([]);
      expect(res.isError).toBe(true);
    });

    it("leaves the draft path unchanged without activate", async () => {
      const { calls, run } = setup({});
      const res = await run(validInput);
      expect(calls).toEqual([]);
      expect(res.content[0].text).toContain("routine draft card has been delivered");
    });
  });
});

// A model reads these shapes from the tool's input schema, so they must be
// spelled out there, whichever model provider converts it.
describe("propose_routine's input schema", () => {
  const [tool] = proposeRoutineTools({
    widgets: "card",
    hasSpeaker: true,
    gate: {
      canCallAction: () => "permitted",
      validateArgs: () => null,
      accountToName: () => null,
      eventError: () => null,
      routineKeyFor: () => undefined,
    },
    runAction: async (): Promise<ActionResult> => ({ status: "ok" }),
  });
  const properties = (tool.inputSchema as { properties: Record<string, unknown> }).properties;

  it("gives each filter condition its field and value, both required", () => {
    expect(properties.filter).toMatchObject({
      type: "array",
      items: {
        type: "object",
        required: expect.arrayContaining(["field", "equals"]),
        properties: { field: { type: "string" }, equals: { type: "string" } },
      },
    });
  });

  it("leaves the action's args free-form", () => {
    expect(properties.args).toMatchObject({ type: "object", additionalProperties: true });
    expect(properties.args).not.toHaveProperty("properties");
  });
});

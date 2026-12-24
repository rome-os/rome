import { describe, it, expect, beforeEach, afterEach, rs } from "@rstest/core";
import { createTestDb, type TestDb } from "../test/db.js";
import { COMMUNITY_ROUTINE_REFUSAL, RoutinesRepository } from "../db/repositories/routines.js";
import { ActionRegistryImpl } from "../apps/actions/registry.js";
// Importing the store also registers the current-action-context resolver
// (module side effect), so `getCurrentActionContext()` inside create_routine
// reads whatever store we wrap the call in.
import { actionExecutionContext } from "../apps/actions/context.js";
import type { RoutineEngine } from "./engine.js";
import type { Routine, Trigger } from "./types.js";
import { resolveOneOffDate as resolveInZone } from "./schedule-trigger-provider.js";
import { guardianAuth } from "../db/schema.js";
import { createRoutine } from "./create.js";
import { TASK_CHAT_SEND_REFUSAL } from "./task-chat-sends.js";

/** Run `fn` as if invoked by app `callerAppId` via its app-context runAction —
 * the runtime signal create_routine reads to attribute a routine's `managedBy`. */
function asApp<T>(callerAppId: string, fn: () => Promise<T>): Promise<T> {
  return actionExecutionContext.run(
    { executionId: "exec", rootExecutionId: "root", initiator: `app:${callerAppId}`, callerAppId },
    fn,
  );
}

/** Captures what the engine was asked to activate without a live scheduler. */
function makeFakeEngine(): RoutineEngine & { activated: Routine[] } {
  const activated: Routine[] = [];
  return {
    activated,
    async activate(routine: Routine) {
      activated.push(routine);
    },
  } as unknown as RoutineEngine & { activated: Routine[] };
}

/** An engine whose activate() always fails, to exercise best-effort activation. */
function makeThrowingEngine(): RoutineEngine {
  return {
    async activate() {
      throw new Error("scheduler rejected the cron");
    },
  } as unknown as RoutineEngine;
}

/** Registry stub that recognizes every action — the default for tests whose
 * subject isn't action-existence validation. */
const allActions = { has: () => true, isExplicit: () => false, validateArgs: () => null };

/** Core's one-off resolver with the guardian in UTC, for tests that don't
 * depend on the zone. */
const resolveOneOffDate = (trigger: Trigger) => resolveInZone(trigger, async () => "UTC");

let testDb: TestDb;
let repo: RoutinesRepository;

beforeEach(() => {
  testDb = createTestDb();
  repo = new RoutinesRepository(testDb.db);
});

afterEach(() => {
  testDb.close();
});

describe("create_routine — engine activation", () => {
  it("persists an enabled recurring routine and activates it", async () => {
    const engine = makeFakeEngine();

    const result = await createRoutine(
      {
        name: "daily-dream",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "03:00",
          rrule: "FREQ=DAILY",
        },
        actionName: "dream",
        args: {},
      },
      { routinesRepo: repo, actionRegistry: allActions, routineEngine: engine, resolveOneOffDate },
    );

    if (result.status !== "ok") throw new Error(`expected ok, got ${result.status}`);
    const routineId = (result.data as { routineId: string }).routineId;

    const row = await repo.findById(routineId);
    expect(row).not.toBeNull();
    expect(row!.enabled).toBe(true);
    expect(row!.actionName).toBe("dream");
    expect(row!.trigger).toMatchObject({ type: "schedule", rrule: "FREQ=DAILY" });

    expect(engine.activated).toHaveLength(1);
    expect(engine.activated[0]).toMatchObject({ id: routineId, name: "daily-dream" });
  });

  it("auto-attributes managedBy to the app that invoked the action", async () => {
    const engine = makeFakeEngine();

    const result = await asApp("briefing", () =>
      createRoutine(
        {
          name: "briefing morning",
          trigger: {
            type: "schedule",
            tzid: "UTC",
            tzMode: "floating",
            localTime: "08:00",
            rrule: "FREQ=DAILY",
          },
          actionName: "send_message",
          args: {},
        },
        {
          routinesRepo: repo,
          actionRegistry: allActions,
          routineEngine: engine,
          resolveOneOffDate,
        },
      ),
    );

    if (result.status !== "ok") throw new Error(`expected ok, got ${result.status}`);
    const row = await repo.findById((result.data as { routineId: string }).routineId);
    // Attribution comes from the calling app, not from any input field.
    expect(row!.managedBy).toBe("briefing");
  });

  it("leaves managedBy unset when no app is the caller (agent/user)", async () => {
    const engine = makeFakeEngine();

    // No app context wrapping → no callerAppId → unmanaged.
    const result = await createRoutine(
      {
        name: "user routine",
        trigger: { type: "manual" },
        actionName: "summon",
        args: {},
      },
      { routinesRepo: repo, actionRegistry: allActions, routineEngine: engine, resolveOneOffDate },
    );

    if (result.status !== "ok") throw new Error(`expected ok, got ${result.status}`);
    const row = await repo.findById((result.data as { routineId: string }).routineId);
    expect(row!.managedBy).toBeNull();
  });

  it("persists an explicit floating tzMode", async () => {
    const engine = makeFakeEngine();
    const result = await createRoutine(
      {
        name: "follow-me",
        trigger: {
          type: "schedule",
          tzid: "Asia/Tokyo",
          tzMode: "floating",
          localTime: "09:00",
          rrule: "FREQ=DAILY",
        },
        actionName: "dream",
        args: {},
      },
      { routinesRepo: repo, actionRegistry: allActions, routineEngine: engine, resolveOneOffDate },
    );

    if (result.status !== "ok") throw new Error(`expected ok, got ${result.status}`);
    const row = await repo.findById((result.data as { routineId: string }).routineId);
    expect(row!.trigger).toMatchObject({ type: "schedule", tzMode: "floating" });
  });

  it("pins a dated one-off to fixed even when floating is requested", async () => {
    const engine = makeFakeEngine();
    const result = await createRoutine(
      {
        name: "new-years-call",
        trigger: {
          type: "schedule",
          tzid: "Asia/Tokyo",
          tzMode: "floating",
          localTime: "09:00",
          date: "2099-01-01",
        },
        actionName: "summon",
        args: {},
      },
      { routinesRepo: repo, actionRegistry: allActions, routineEngine: engine, resolveOneOffDate },
    );

    if (result.status !== "ok") throw new Error(`expected ok, got ${result.status}`);
    const row = await repo.findById((result.data as { routineId: string }).routineId);
    // The one-off is an absolute instant — its zone is pinned at creation.
    expect(row!.trigger).toMatchObject({ type: "schedule", tzMode: "fixed", date: "2099-01-01" });
  });

  it("dates a floating schedule with neither date nor rrule to the next localTime in the guardian's zone", async () => {
    // At 16:00Z it is already 2026-06-24 01:00 in Tokyo, so 09:00 is still
    // ahead today and 00:30 has passed until tomorrow. The UTC tzid is only a
    // seed: a floating one-off follows the guardian.
    rs.useFakeTimers({ shouldAdvanceTime: false });
    try {
      rs.setSystemTime(new Date("2026-06-23T16:00:00Z"));
      const engine = makeFakeEngine();
      const create = async (localTime: string) => {
        const result = await createRoutine(
          {
            name: `next-${localTime}`,
            trigger: { type: "schedule", tzid: "UTC", tzMode: "floating", localTime },
            actionName: "summon",
            args: {},
          },
          {
            routinesRepo: repo,
            actionRegistry: allActions,
            routineEngine: engine,
            resolveOneOffDate: (trigger: Trigger) =>
              resolveInZone(trigger, async () => "Asia/Tokyo"),
          },
        );
        if (result.status !== "ok") throw new Error(`expected ok, got ${result.status}`);
        return (await repo.findById((result.data as { routineId: string }).routineId))!.trigger;
      };
      const pinned = { tzid: "Asia/Tokyo", tzMode: "fixed" };
      expect(await create("09:00")).toMatchObject({ date: "2026-06-24", ...pinned });
      expect(await create("00:30")).toMatchObject({ date: "2026-06-25", ...pinned });
    } finally {
      rs.useRealTimers();
    }
  });

  it("preserves an explicit fixed tzMode", async () => {
    const engine = makeFakeEngine();
    const result = await createRoutine(
      {
        name: "pinned",
        trigger: {
          type: "schedule",
          tzid: "Asia/Tokyo",
          tzMode: "fixed",
          localTime: "09:00",
          rrule: "FREQ=DAILY",
        },
        actionName: "dream",
        args: {},
      },
      { routinesRepo: repo, actionRegistry: allActions, routineEngine: engine, resolveOneOffDate },
    );

    if (result.status !== "ok") throw new Error(`expected ok, got ${result.status}`);
    const row = await repo.findById((result.data as { routineId: string }).routineId);
    expect(row!.trigger).toMatchObject({ type: "schedule", tzMode: "fixed" });
  });

  it("creates an event-bus routine", async () => {
    const engine = makeFakeEngine();

    const result = await createRoutine(
      {
        name: "landlord-emails",
        trigger: {
          type: "event-bus",
          eventName: "provider:event:gmail.gmail_new_gmail_message",
          filter: [{ field: "from.email", equals: "dana@example.com" }],
        },
        actionName: "summon",
        args: { agentName: "main", prompt: "summarize it" },
      },
      { routinesRepo: repo, actionRegistry: allActions, routineEngine: engine, resolveOneOffDate },
    );

    expect(result.status).toBe("ok");
    expect(engine.activated[0]).toMatchObject({
      trigger: { type: "event-bus", eventName: "provider:event:gmail.gmail_new_gmail_message" },
    });
  });

  it("keeps the account of an event trigger, and saves nothing while one must be chosen", async () => {
    const accounts = ["yu@acme.com", "yu@home.com"];
    const make = (account?: string) =>
      createRoutine(
        {
          name: "mail",
          trigger: { type: "event-bus", eventName: "mail", ...(account ? { account } : {}) },
          actionName: "summon",
          args: {},
        },
        {
          routinesRepo: repo,
          actionRegistry: allActions,
          routineEngine: makeFakeEngine(),
          resolveOneOffDate,
          eventAccountFor: (_event, asked) =>
            asked ? { account: accounts[0] } : { error: "Choose one.", accounts },
        },
      );
    expect(await make()).toEqual({
      status: "error",
      error: "Choose one.",
      eventAccounts: accounts,
    });
    expect(await repo.listRoutines()).toEqual([]);
    expect((await make("YU@acme.com")).status).toBe("ok");
    expect((await repo.listRoutines())[0].trigger).toMatchObject({ account: "yu@acme.com" });
  });

  it("creates a disabled routine without activating it", async () => {
    const engine = makeFakeEngine();

    const result = await createRoutine(
      {
        name: "paused",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "09:00",
          rrule: "FREQ=DAILY",
        },
        actionName: "dream",
        args: {},
        enabled: false,
      },
      { routinesRepo: repo, actionRegistry: allActions, routineEngine: engine, resolveOneOffDate },
    );

    if (result.status !== "ok") throw new Error(`expected ok, got ${result.status}`);
    const row = await repo.findById((result.data as { routineId: string }).routineId);
    expect(row!.enabled).toBe(false);
    expect(engine.activated).toHaveLength(0);
  });

  it("persists best-effort when engine activation throws", async () => {
    // A scheduler failure after the row is committed must not surface as a hard
    // error (which would make callers retry and duplicate); the boot sweep
    // re-activates it later.
    const result = await createRoutine(
      {
        name: "daily-dream",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "03:00",
          rrule: "FREQ=DAILY",
        },
        actionName: "dream",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeThrowingEngine(),
        resolveOneOffDate,
      },
    );

    if (result.status !== "ok") throw new Error(`expected ok, got ${result.status}`);
    expect(await repo.findById((result.data as { routineId: string }).routineId)).not.toBeNull();
  });
});

describe("create_routine — validation and fail-closed", () => {
  it("refuses a message into a task chat, which nobody would hear of, and takes one elsewhere", async () => {
    const engine = makeFakeEngine();
    const create = (threadId: string) =>
      createRoutine(
        {
          name: "Call Mom",
          trigger: { type: "schedule", tzid: "UTC", tzMode: "fixed", localTime: "23:00" },
          actionName: "system:send_message",
          args: { channel: "webchat", threadId, text: "Time to call Mom." },
        },
        {
          routinesRepo: repo,
          actionRegistry: allActions,
          routineEngine: engine,
          resolveOneOffDate,
          isTaskChat: async (chatId) => chatId === "task-1",
        },
      );

    const refused = await create("task-1");
    if (refused.status !== "error") throw new Error(`expected error, got ${refused.status}`);
    expect(refused.error).toBe(TASK_CHAT_SEND_REFUSAL);
    expect(await repo.findAll()).toHaveLength(0);

    expect((await create("plain")).status).toBe("ok");
    expect(await repo.findAll()).toHaveLength(1);
  });

  it("rejects a routine bound to an unregistered action, persisting nothing", async () => {
    const engine = makeFakeEngine();
    // Registry knows the built-ins but not a workflow action that hasn't been built.
    const registry = {
      has: (n: string) => n === "summon" || n === "send_message",
      isExplicit: () => false,
      validateArgs: () => null,
    };

    const result = await createRoutine(
      {
        name: "morning-brief",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "07:00",
          rrule: "FREQ=DAILY",
        },
        actionName: "morning_brief_run",
        args: {},
      },
      { routinesRepo: repo, actionRegistry: registry, routineEngine: engine, resolveOneOffDate },
    );

    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    // The error names the remedy so the agent builds a workflow rather than reguessing.
    expect(result.error).toMatch(/not a registered action/);
    expect(result.error).toMatch(/workflow_creation/);
    expect(await repo.findAll()).toHaveLength(0);
    expect(engine.activated).toHaveLength(0);
  });

  it("accepts a routine bound to a built-in action the registry knows", async () => {
    const engine = makeFakeEngine();
    const registry = {
      has: (n: string) => n === "summon",
      isExplicit: () => false,
      validateArgs: () => null,
    };

    const result = await createRoutine(
      {
        name: "morning-summon",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "07:00",
          rrule: "FREQ=DAILY",
        },
        actionName: "summon",
        args: { agentName: "assistant", prompt: "review emails" },
      },
      { routinesRepo: repo, actionRegistry: registry, routineEngine: engine, resolveOneOffDate },
    );

    expect(result.status).toBe("ok");
    expect(await repo.findAll()).toHaveLength(1);
  });

  it("awaits an async action existence checker", async () => {
    const engine = makeFakeEngine();
    const registry = {
      async has(name: string) {
        return name === "summon";
      },
      async isExplicit() {
        return false;
      },
      async validateArgs() {
        return null;
      },
    };

    const result = await createRoutine(
      {
        name: "async-check",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "07:00",
          rrule: "FREQ=DAILY",
        },
        actionName: "summon",
        args: { agentName: "assistant", prompt: "review emails" },
      },
      { routinesRepo: repo, actionRegistry: registry, routineEngine: engine, resolveOneOffDate },
    );

    expect(result.status).toBe("ok");
    expect(await repo.findAll()).toHaveLength(1);
  });

  describe("args against the target action's input schema", () => {
    /** The main-process registry with one action that requires a non-blank prompt. */
    function registryWithPromptAction(): ActionRegistryImpl {
      const registry = new ActionRegistryImpl();
      registry.register({
        config: {
          name: "coding_task",
          type: "custom",
          description: "Run coding work",
          complexity: "complex",
          speed: "slow",
          reliability: "high",
          sideEffects: "write",
        },
        inputSchema: {
          type: "object",
          properties: { prompt: { type: "string", minLength: 1, pattern: "\\S" } },
          required: ["prompt"],
        },
        execute: async () => ({ status: "ok" }),
      });
      return registry;
    }
    const daily = {
      type: "schedule" as const,
      tzid: "UTC",
      tzMode: "fixed" as const,
      localTime: "07:00",
      rrule: "FREQ=DAILY",
    };

    it("rejects args that fail the target action's input schema and saves nothing", async () => {
      const engine = makeFakeEngine();

      const result = await createRoutine(
        { name: "nightly-fix", trigger: daily, actionName: "coding_task", args: {} },
        {
          routinesRepo: repo,
          actionRegistry: registryWithPromptAction(),
          routineEngine: engine,
          resolveOneOffDate,
        },
      );

      if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
      expect(result.error).toMatch(
        /args do not satisfy the input schema for action "coding_task": .*prompt/,
      );
      expect(await repo.findAll()).toHaveLength(0);
      expect(engine.activated).toHaveLength(0);
    });

    it("rejects a blank prompt the action itself would reject on every fire", async () => {
      const result = await createRoutine(
        { name: "nightly-fix", trigger: daily, actionName: "coding_task", args: { prompt: " " } },
        {
          routinesRepo: repo,
          actionRegistry: registryWithPromptAction(),
          routineEngine: makeFakeEngine(),
          resolveOneOffDate,
        },
      );

      expect(result.status).toBe("error");
      expect(await repo.findAll()).toHaveLength(0);
    });

    it("saves and activates a routine whose args fit the schema", async () => {
      const engine = makeFakeEngine();

      const result = await createRoutine(
        {
          name: "nightly-fix",
          trigger: daily,
          actionName: "coding_task",
          args: { prompt: "fix the flaky test" },
        },
        {
          routinesRepo: repo,
          actionRegistry: registryWithPromptAction(),
          routineEngine: engine,
          resolveOneOffDate,
        },
      );

      expect(result.status).toBe("ok");
      const [row] = await repo.findAll();
      expect(row?.args).toEqual({ prompt: "fix the flaky test" });
      expect(engine.activated).toHaveLength(1);
    });

    it("awaits an async args check, as the action worker's registry proxy answers", async () => {
      const result = await createRoutine(
        { name: "nightly-fix", trigger: daily, actionName: "coding_task", args: {} },
        {
          routinesRepo: repo,
          actionRegistry: {
            has: async () => true,
            isExplicit: async () => false,
            validateArgs: async () => "prompt is required",
          },
          routineEngine: makeFakeEngine(),
          resolveOneOffDate,
        },
      );

      if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
      expect(result.error).toBe("prompt is required");
      expect(await repo.findAll()).toHaveLength(0);
    });
  });

  it("rejects a malformed localTime without persisting a dead schedule", async () => {
    const result = await createRoutine(
      {
        name: "bad",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "9am",
          rrule: "FREQ=DAILY",
        },
        actionName: "dream",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );

    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/localTime/);
    expect(await repo.findAll()).toHaveLength(0);
  });

  it("rejects FREQ=MONTHLY without BYMONTHDAY", async () => {
    const result = await createRoutine(
      {
        name: "monthly",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "09:00",
          rrule: "FREQ=MONTHLY",
        },
        actionName: "report",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );

    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/BYMONTHDAY/);
  });

  it("rejects an impossible calendar date", async () => {
    const result = await createRoutine(
      {
        name: "leap",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "09:00",
          date: "2026-02-30",
        },
        actionName: "dream",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );

    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/not a real calendar date/);
    expect(await repo.findAll()).toHaveLength(0);
  });

  it("rejects a past-dated one-off so it can't persist as a never-firing routine", async () => {
    const result = await createRoutine(
      {
        name: "expired",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "09:00",
          date: "2020-01-01",
        },
        actionName: "dream",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );

    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/in the past/);
    expect(await repo.findAll()).toHaveLength(0);
  });

  it("accepts a clearly-future one-off date", async () => {
    const result = await createRoutine(
      {
        name: "future",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "09:00",
          date: "2099-12-31",
        },
        actionName: "dream",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );

    expect(result.status).toBe("ok");
    expect(await repo.findAll()).toHaveLength(1);
  });

  it("trims whitespace from event-bus trigger strings before persisting", async () => {
    const result = await createRoutine(
      {
        name: "padded",
        trigger: {
          type: "event-bus",
          eventName: "  provider:event:gmail.new  ",
          filter: [{ field: "  from.email  ", equals: " dana@example.com " }],
        },
        actionName: "summon",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );

    if (result.status !== "ok") throw new Error(`expected ok, got ${result.status}`);
    const row = await repo.findById((result.data as { routineId: string }).routineId);
    const trigger = row!.trigger as {
      eventName: string;
      filter: Array<{ field: string; equals: string }>;
    };
    expect(trigger.eventName).toBe("provider:event:gmail.new");
    expect(trigger.filter[0].field).toBe("from.email");
    // `equals` is a payload value to match — left exactly as given.
    expect(trigger.filter[0].equals).toBe(" dana@example.com ");
  });

  it("rejects an rrule with a typo'd FREQ instead of firing on the wrong cadence", async () => {
    const result = await createRoutine(
      {
        name: "typo-freq",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "09:00",
          rrule: "FREQ=WEKLY",
        },
        actionName: "dream",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );

    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/FREQ/);
    expect(await repo.findAll()).toHaveLength(0);
  });

  it("rejects an rrule with an unknown BYDAY token", async () => {
    const result = await createRoutine(
      {
        name: "typo-byday",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "09:00",
          rrule: "FREQ=WEEKLY;BYDAY=MO,XX",
        },
        actionName: "dream",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );

    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/BYDAY/);
  });

  it("rejects INTERVAL=0", async () => {
    const result = await createRoutine(
      {
        name: "zero-interval",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "09:00",
          rrule: "FREQ=HOURLY;INTERVAL=0",
        },
        actionName: "dream",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );
    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/INTERVAL/);
  });

  it("rejects an out-of-range BYMONTHDAY", async () => {
    const result = await createRoutine(
      {
        name: "bad-monthday",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "09:00",
          rrule: "FREQ=MONTHLY;BYMONTHDAY=99",
        },
        actionName: "dream",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );
    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/BYMONTHDAY/);
  });

  it("rejects an ordinal BYDAY token (1MO)", async () => {
    const result = await createRoutine(
      {
        name: "ordinal-byday",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "09:00",
          rrule: "FREQ=WEEKLY;BYDAY=1MO",
        },
        actionName: "dream",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );
    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/BYDAY/);
  });

  it("rejects a blank rrule instead of silently degrading to a one-off", async () => {
    const result = await createRoutine(
      {
        name: "blank-rrule",
        trigger: { type: "schedule", tzid: "UTC", tzMode: "fixed", localTime: "09:00", rrule: "" },
        actionName: "dream",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );
    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/rrule/);
    expect(await repo.findAll()).toHaveLength(0);
  });

  it("rejects a non-numeric INTERVAL", async () => {
    const result = await createRoutine(
      {
        name: "interval-foo",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "09:00",
          rrule: "FREQ=HOURLY;INTERVAL=foo",
        },
        actionName: "dream",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );
    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/INTERVAL/);
  });

  it("rejects a multi-value BYMONTHDAY instead of silently dropping all but the first", async () => {
    const result = await createRoutine(
      {
        name: "multi-monthday",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "09:00",
          rrule: "FREQ=MONTHLY;BYMONTHDAY=1,15",
        },
        actionName: "dream",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );
    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/BYMONTHDAY/);
  });

  it("rejects a multi-value BYMONTH", async () => {
    const result = await createRoutine(
      {
        name: "multi-month",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "09:00",
          rrule: "FREQ=YEARLY;BYMONTH=1,6;BYMONTHDAY=15",
        },
        actionName: "dream",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );
    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/BYMONTH/);
  });

  it("rejects FREQ=WEEKLY without BYDAY (firing day would be nondeterministic)", async () => {
    const result = await createRoutine(
      {
        name: "weekly-no-byday",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "09:00",
          rrule: "FREQ=WEEKLY",
        },
        actionName: "dream",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );
    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/BYDAY/);
  });

  it("rejects FREQ=YEARLY missing BYMONTH/BYMONTHDAY", async () => {
    const result = await createRoutine(
      {
        name: "yearly-partial",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "09:00",
          rrule: "FREQ=YEARLY;BYMONTH=1",
        },
        actionName: "dream",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );
    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/YEARLY|BYMONTHDAY/);
  });

  it("accepts a fully-specified YEARLY rrule", async () => {
    const result = await createRoutine(
      {
        name: "new-year",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "00:00",
          rrule: "FREQ=YEARLY;BYMONTH=1;BYMONTHDAY=1",
        },
        actionName: "dream",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );
    expect(result.status).toBe("ok");
  });

  it("rejects a repeated rrule clause instead of silently using the first value", async () => {
    const result = await createRoutine(
      {
        name: "dup-interval",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "09:00",
          rrule: "FREQ=DAILY;INTERVAL=1;INTERVAL=2",
        },
        actionName: "dream",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );
    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/repeat/i);
  });

  it("rejects an event filter field with an empty path segment", async () => {
    const result = await createRoutine(
      {
        name: "bad-filter-path",
        trigger: {
          type: "event-bus",
          eventName: "provider:event:gmail.gmail_new_gmail_message",
          filter: [{ field: "from..email", equals: "dana@example.com" }],
        },
        actionName: "dream",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );
    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/empty path segment/);
  });

  it("rejects a blank name and trims a padded one", async () => {
    const blank = await createRoutine(
      {
        name: "   ",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "09:00",
          rrule: "FREQ=DAILY",
        },
        actionName: "dream",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );
    if (blank.status !== "error") throw new Error(`expected error, got ${blank.status}`);
    expect(blank.error).toMatch(/name/);

    const padded = await createRoutine(
      {
        name: "  daily-dream  ",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "09:00",
          rrule: "FREQ=DAILY",
        },
        actionName: "dream",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );
    if (padded.status !== "ok") throw new Error(`expected ok, got ${padded.status}`);
    const row = await repo.findById((padded.data as { routineId: string }).routineId);
    expect(row!.name).toBe("daily-dream");
  });

  it("rejects a blank actionName", async () => {
    const result = await createRoutine(
      {
        name: "no-action",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "09:00",
          rrule: "FREQ=DAILY",
        },
        actionName: "   ",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );
    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/actionName/);
    expect(await repo.findAll()).toHaveLength(0);
  });

  it("trims actionName before persisting", async () => {
    const result = await createRoutine(
      {
        name: "padded-action",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "09:00",
          rrule: "FREQ=DAILY",
        },
        actionName: "  dream  ",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );
    if (result.status !== "ok") throw new Error(`expected ok, got ${result.status}`);
    const row = await repo.findById((result.data as { routineId: string }).routineId);
    expect(row!.actionName).toBe("dream");
  });

  it("accepts FREQ=HOURLY;INTERVAL=2", async () => {
    const result = await createRoutine(
      {
        name: "every-2h",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "00:00",
          rrule: "FREQ=HOURLY;INTERVAL=2",
        },
        actionName: "send_notification",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );
    expect(result.status).toBe("ok");
  });

  it("rejects BYDAY under FREQ=DAILY (the scheduler ignores it)", async () => {
    const result = await createRoutine(
      {
        name: "daily-byday",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "09:00",
          rrule: "FREQ=DAILY;BYDAY=MO",
        },
        actionName: "dream",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );
    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/does not support/);
  });

  it("rejects INTERVAL under FREQ=WEEKLY", async () => {
    const result = await createRoutine(
      {
        name: "weekly-interval",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "09:00",
          rrule: "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO",
        },
        actionName: "dream",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );
    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/INTERVAL/);
  });

  it("rejects an unsupported clause like COUNT", async () => {
    const result = await createRoutine(
      {
        name: "counted",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "09:00",
          rrule: "FREQ=DAILY;COUNT=5",
        },
        actionName: "dream",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );
    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/COUNT|does not support/);
  });

  it("accepts FREQ=MONTHLY;INTERVAL=2;BYMONTHDAY=15", async () => {
    const result = await createRoutine(
      {
        name: "every-other-month",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "09:00",
          rrule: "FREQ=MONTHLY;INTERVAL=2;BYMONTHDAY=15",
        },
        actionName: "dream",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );
    expect(result.status).toBe("ok");
  });

  it("accepts a well-formed weekly BYDAY rrule", async () => {
    const result = await createRoutine(
      {
        name: "weekdays",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "08:00",
          rrule: "FREQ=WEEKLY;BYDAY=MO,WE,FR",
        },
        actionName: "dream",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );

    expect(result.status).toBe("ok");
  });

  it("rejects a whitespace-only sourcePattern so it can't widen to all sources", async () => {
    const result = await createRoutine(
      {
        name: "blank-source",
        trigger: {
          type: "event-bus",
          eventName: "provider:event:gmail.new",
          sourcePattern: "   ",
        },
        actionName: "summon",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );

    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/sourcePattern/);
    expect(await repo.findAll()).toHaveLength(0);
  });

  it("rejects a date+rrule conflict", async () => {
    const result = await createRoutine(
      {
        name: "conflict",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "09:00",
          date: "2026-07-01",
          rrule: "FREQ=DAILY",
        },
        actionName: "dream",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );

    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/mutually exclusive/);
  });

  it("rejects an event-bus routine with a blank eventName", async () => {
    const result = await createRoutine(
      {
        name: "blank-event",
        trigger: { type: "event-bus", eventName: "   " },
        actionName: "summon",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );

    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/eventName/);
    expect(await repo.findAll()).toHaveLength(0);
  });

  it("persists a once event-bus trigger", async () => {
    const result = await createRoutine(
      {
        name: "once-event",
        trigger: { type: "event-bus", eventName: "ci.done", once: true },
        actionName: "summon",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );

    expect(result.status).toBe("ok");
    const [stored] = await repo.findAll();
    expect(stored.trigger).toEqual({ type: "event-bus", eventName: "ci.done", once: true });
  });

  it("rejects an event-bus filter with an empty field", async () => {
    const result = await createRoutine(
      {
        name: "bad-filter",
        trigger: {
          type: "event-bus",
          eventName: "provider:event:gmail.gmail_new_gmail_message",
          filter: [{ field: "", equals: "x" }],
        },
        actionName: "summon",
        args: {},
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );

    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/filter/);
    expect(await repo.findAll()).toHaveLength(0);
  });

  it("rejects array args (no fan-out)", async () => {
    const result = await createRoutine(
      {
        name: "fanout",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "09:00",
          rrule: "FREQ=DAILY",
        },
        actionName: "dream",
        // Force the unsupported array shape past the typed boundary.
        args: [{}] as unknown as Record<string, unknown>,
      },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );

    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/single object/);
    expect(await repo.findAll()).toHaveLength(0);
  });
});

describe("create_routine — key dedup", () => {
  const scheduleArgs = {
    trigger: {
      type: "schedule" as const,
      tzid: "UTC",
      tzMode: "fixed" as const,
      localTime: "08:00",
      rrule: "FREQ=DAILY",
    },
    actionName: "dream",
    args: {},
  };

  it("persists the key and exposes it on the routine", async () => {
    const result = await createRoutine(
      { name: "Morning brief", key: "briefing-morning", ...scheduleArgs },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );

    if (result.status !== "ok") throw new Error(`expected ok, got ${result.status}`);
    const row = await repo.findById((result.data as { routineId: string }).routineId);
    expect(row!.key).toBe("briefing-morning");
    expect(await repo.findByKey("briefing-morning")).not.toBeNull();
  });

  it("rejects a second routine with an already-used key and does not insert it", async () => {
    const first = await createRoutine(
      { name: "Morning brief", key: "briefing-morning", ...scheduleArgs },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );
    if (first.status !== "ok") throw new Error(`expected ok, got ${first.status}`);

    const second = await createRoutine(
      { name: "Another brief", key: "briefing-morning", ...scheduleArgs },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );

    if (second.status !== "error") throw new Error(`expected error, got ${second.status}`);
    expect(second.error).toMatch(/key "briefing-morning" already exists/);
    // The duplicate must not have been inserted — only the first routine remains.
    expect(await repo.findAll()).toHaveLength(1);
  });

  it.each([
    "concierge-brief:x",
    "concierge-brief-held:x",
  ])("refuses the key %s, which would make it one of Rome's own routines", async (key) => {
    const result = await createRoutine(
      { name: "Hidden", key, ...scheduleArgs },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
    );
    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/Rome's own routines/);
    expect(await repo.findAll()).toHaveLength(0);
  });

  it("allows multiple keyless routines (a blank key is treated as unset)", async () => {
    for (const name of ["one", "two"]) {
      const result = await createRoutine(
        { name, key: "   ", ...scheduleArgs },
        {
          routinesRepo: repo,
          actionRegistry: allActions,
          routineEngine: makeFakeEngine(),
          resolveOneOffDate,
        },
      );
      if (result.status !== "ok") throw new Error(`expected ok, got ${result.status}`);
    }
    const all = await repo.findAll();
    expect(all).toHaveLength(2);
    expect(all.every((r) => r.key === null)).toBe(true);
  });
});

describe("create_routine — explicit action targets (#679)", () => {
  const rootScript = "system:execute_root_script";
  const explicitRoot = {
    has: () => true,
    isExplicit: (n: string) => n === rootScript,
    validateArgs: () => null,
  };
  const input = {
    name: "root-once",
    trigger: {
      type: "schedule" as const,
      tzid: "UTC",
      tzMode: "fixed" as const,
      localTime: "03:00",
    },
    actionName: rootScript,
    args: {},
  };
  const asAgent = <T>(agentName: string, fn: () => Promise<T>, callerAppId?: string) =>
    actionExecutionContext.run(
      {
        executionId: "exec",
        rootExecutionId: "root",
        initiator: `agent:${agentName}`,
        agentName,
        callerAppId,
      },
      fn,
    );

  it("rejects an explicit target the calling agent does not hold", async () => {
    const engine = makeFakeEngine();
    const result = await asAgent("assistant:explore", () =>
      createRoutine(input, {
        routinesRepo: repo,
        actionRegistry: explicitRoot,
        agentRunner: { hasAction: () => false },
        routineEngine: engine,
        resolveOneOffDate,
      }),
    );

    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/is explicit/);
    expect(await repo.findAll()).toHaveLength(0);
    expect(engine.activated).toHaveLength(0);
  });

  it("rejects an explicit target from a routine-fired call (two-stage scheduling)", async () => {
    // Stage 1: an agent schedules create_routine itself (a public target).
    // Stage 2: that routine fires with no agent principal and asks for the
    // explicit action; it must fail closed even though no agent is named.
    const engine = makeFakeEngine();
    const result = await actionExecutionContext.run(
      { executionId: "exec", rootExecutionId: "root", initiator: "routine:stage-1" },
      () =>
        createRoutine(input, {
          routinesRepo: repo,
          actionRegistry: explicitRoot,
          agentRunner: { hasAction: () => true },
          routineEngine: engine,
          resolveOneOffDate,
        }),
    );

    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/is explicit/);
    expect(await repo.findAll()).toHaveLength(0);
    expect(engine.activated).toHaveLength(0);
  });

  it("allows an explicit target the calling agent holds", async () => {
    const hasAction = (agent: string, action: string) => agent === "main" && action === rootScript;
    const result = await asAgent("main", () =>
      createRoutine(input, {
        routinesRepo: repo,
        actionRegistry: explicitRoot,
        agentRunner: { hasAction },
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      }),
    );
    expect(result.status).toBe("ok");
  });

  it("trusts app code binding an explicit action", async () => {
    const result = await asAgent(
      "assistant:explore",
      () =>
        createRoutine(input, {
          routinesRepo: repo,
          actionRegistry: explicitRoot,
          agentRunner: { hasAction: () => false },
          routineEngine: makeFakeEngine(),
          resolveOneOffDate,
        }),
      "system",
    );
    expect(result.status).toBe("ok");
  });
});

describe("create_routine — naming the action", () => {
  const nightly = (actionName: string) => ({
    name: "nightly-code",
    trigger: {
      type: "schedule" as const,
      tzid: "UTC",
      tzMode: "fixed" as const,
      localTime: "02:00",
      rrule: "FREQ=DAILY",
    },
    actionName,
    args: {},
  });
  const registry = {
    has: (n: string) => n === "coding:coding_task",
    isExplicit: () => false,
    getCanonicalName: (n: string) =>
      n === "coding_task" || n === "coding:coding_task" ? "coding:coding_task" : undefined,
    validateArgs: () => null,
  };

  it("saves the action's full ID when asked by its bare name", async () => {
    const result = await createRoutine(nightly("coding_task"), {
      routinesRepo: repo,
      actionRegistry: registry,
      routineEngine: makeFakeEngine(),
      resolveOneOffDate,
    });

    const id = (result as { data: { routineId: string } }).data.routineId;
    expect((await repo.findById(id))?.actionName).toBe("coding:coding_task");
  });

  it.each([
    "system:pause_routine",
    "system:resume_routine",
    "system:stop_routine",
  ])("saves a routine that runs %s", async (actionName) => {
    const result = await createRoutine(nightly(actionName), {
      routinesRepo: repo,
      actionRegistry: allActions,
      routineEngine: makeFakeEngine(),
      resolveOneOffDate,
    });

    expect(result.status).toBe("ok");
    expect(await repo.findAll()).toHaveLength(1);
  });

  it("saves no routine that runs system:run_routine, since its every fire would fail", async () => {
    const result = await createRoutine(nightly("system:run_routine"), {
      routinesRepo: repo,
      actionRegistry: allActions,
      routineEngine: makeFakeEngine(),
      resolveOneOffDate,
    });

    expect(result.status).not.toBe("ok");
    expect(await repo.findAll()).toHaveLength(0);
  });

  it("stores the full ID it was given", async () => {
    const result = await createRoutine(nightly("  coding:coding_task "), {
      routinesRepo: repo,
      actionRegistry: registry,
      routineEngine: makeFakeEngine(),
      resolveOneOffDate,
    });

    const id = (result as { data: { routineId: string } }).data.routineId;
    expect((await repo.findById(id))?.actionName).toBe("coding:coding_task");
  });
});

describe("create_routine — for an action in an app's worker", () => {
  it("acts for the person the worker's action acts for, in its chat", async () => {
    const visitor = { kind: "visitor" as const, accountId: "v", email: "v@example.test" };
    const result = await createRoutine(
      { name: "nudge", trigger: { type: "manual" }, actionName: "do_thing", args: {} },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
      { kind: "action", origin: { actor: visitor, chatId: "chat-1" } },
    );

    const id = (result as { data: { routineId: string } }).data.routineId;
    expect(await repo.creatorOf(id)).toEqual(visitor);
    expect((await repo.findById(id))?.chatId).toBe("chat-1");
  });

  it("acts for no one when no person can be told", async () => {
    await testDb.db
      .insert(guardianAuth)
      .values({ id: "seat", userId: "seat", passwordHash: "unused", createdAt: new Date() });
    const id = await repo.create({
      name: "nudge",
      trigger: { type: "manual" },
      actionName: "do_thing",
      args: {},
    });
    expect(await repo.creatorOf(id)).toEqual({ kind: "anonymous" });
  });

  it.each([
    ["an agent's", undefined],
    ["an app's", "app-x"],
  ])("is refused for %s call a community account made, which is no person", async (_, app) => {
    const community = {
      kind: "community" as const,
      account: { platform: "discord", id: "tao" },
      installationId: "inst-1",
      role: "member" as const,
    };
    const result = await createRoutine(
      { name: "nudge", trigger: { type: "manual" }, actionName: "do_thing", args: {} },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
      { kind: "action", callerAppId: app, origin: { actor: community, chatId: "chat-1" } },
    );
    expect(result).toEqual({ status: "error", error: COMMUNITY_ROUTINE_REFUSAL });
    expect(await repo.findAll()).toEqual([]);
  });

  it("is refused for an app's action in main that a community account's call runs", async () => {
    const actor = {
      kind: "community" as const,
      account: { platform: "discord", id: "tao" },
      installationId: "inst-1",
      role: "member" as const,
    };
    const result = await actionExecutionContext.run(
      {
        executionId: "e",
        rootExecutionId: "r",
        initiator: "app:app-x",
        callerAppId: "app-x",
        actor,
      },
      () =>
        createRoutine(
          { name: "nudge", trigger: { type: "manual" }, actionName: "do_thing", args: {} },
          {
            routinesRepo: repo,
            actionRegistry: allActions,
            routineEngine: makeFakeEngine(),
            resolveOneOffDate,
          },
        ),
    );
    expect(result).toEqual({ status: "error", error: COMMUNITY_ROUTINE_REFUSAL });
    expect(await repo.findAll()).toEqual([]);
  });

  it("acts for no one when the worker's action acts for no one", async () => {
    const result = await createRoutine(
      { name: "nudge", trigger: { type: "manual" }, actionName: "do_thing", args: {} },
      {
        routinesRepo: repo,
        actionRegistry: allActions,
        routineEngine: makeFakeEngine(),
        resolveOneOffDate,
      },
      { kind: "action", origin: { actor: null } },
    );

    const id = (result as { data: { routineId: string } }).data.routineId;
    expect(await repo.creatorOf(id)).toEqual({ kind: "anonymous" });
  });
});

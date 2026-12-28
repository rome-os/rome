import { context } from "@opentelemetry/api";
import { describe, expect, it, rs } from "@rstest/core";
import type { InputStatusEvent } from "@rome-os/app-runtime";
import type { AgentTurnHandle, AgentTurnInput } from "./agent-session.js";
import type { ModelSession } from "../domain/model-port.js";
import type { TurnActor } from "../domain/turn-facts.js";
import { AgentInputQueue } from "./agent-input-queue.js";
import { INTERRUPTED_WORK_NOTE, NEW_INPUT_NOTE } from "../domain/input-queue.js";

const interruptedPrompt = (interrupted: string[], inputs: string[]) =>
  [INTERRUPTED_WORK_NOTE, ...interrupted, NEW_INPUT_NOTE, ...inputs].join("\n\n");

/** A turn that says nothing and never ends; a stop goes to `stop`. */
function fakeHandle(
  id: string,
  stop: (reason?: string) => Promise<void> = async () => {},
): AgentTurnHandle {
  return {
    id,
    hasEnded: false,
    events: () => ({ async *[Symbol.asyncIterator]() {} }),
    ended: () => new Promise(() => {}),
    async stop(reason) {
      await stop(reason);
      return "requested";
    },
    turnContext: context.active(),
  };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function setup(steer = rs.fn<ModelSession["steerUserInput"] & {}>().mockResolvedValue("accepted")) {
  const started: AgentTurnInput[] = [];
  const statuses: InputStatusEvent[] = [];
  /** The turn each input landed in, by input id. */
  const landedIn: Record<string, string> = {};
  const errors = rs.fn();
  const queue = new AgentInputQueue(
    (input) => {
      started.push(input);
      return fakeHandle(`turn-${started.length}`);
    },
    () => ({ steerUserInput: steer }),
    errors,
  );
  const submit = (inputId: string) => {
    const receipt = queue.submit(
      { inputId, prompt: inputId },
      {
        onInputStatus: (status) => {
          statuses.push(status);
        },
      },
    );
    void receipt.turn.then((turn) => {
      landedIn[inputId] = turn.id;
    });
    return receipt;
  };
  return { queue, submit, started, statuses, landedIn, steer, errors };
}

describe("conversational input lane", () => {
  it.each([
    { priority: "next", explicit: false },
    { priority: "now", explicit: false },
    { priority: "now", explicit: true },
  ] as const)("preserves uncertain delivery when OpenCode closes before a follower %j", async ({
    priority,
    explicit,
  }) => {
    const { queue, statuses, started } = setup();
    const submit = (inputId: string) =>
      queue.submit(
        { inputId, prompt: inputId },
        {
          priority: inputId === "second" ? priority : "next",
          openCodeRoute: "google/gemini-3.8-flash",
          onInputStatus(event) {
            statuses.push(event);
          },
        },
      );
    const first = submit("first");
    await queue.beforeSend(first.turnId);
    queue.beginDispatch(first.turnId);
    await queue.observe(
      { type: "input_status", inputId: "first", state: "accepted" },
      first.turnId,
    );
    const second = submit("second");
    if (explicit)
      await queue.observe(
        { type: "input_status", inputId: "first", state: "unknown" },
        first.turnId,
      );
    queue.finish(first.turnId);
    queue.finish((await second.turn).id);
    await tick();
    expect(started.map((input) => input.prompt)).toEqual(["first", "second"]);
    expect(statuses.filter((e) => e.inputId === "first").map((e) => e.state)).toEqual([
      "queued",
      "submitted",
      "accepted",
      "unknown",
    ]);
    expect(statuses.filter((e) => e.inputId === "first").at(-1)?.state).toBe("unknown");
    expect(statuses.filter((e) => e.inputId === "second").at(-1)?.state).toBe("cancelled");
  });

  it("reserves one turn before async startup, then steers in submission order", async () => {
    const s = setup();
    const a = s.submit("a");
    const b = s.submit("b");
    s.submit("c");
    expect(b.turnId).toBe(a.turnId);
    expect(s.started).toHaveLength(1);
    expect(s.steer).not.toHaveBeenCalled();
    await s.queue.beforeSend(a.turnId);
    s.queue.ready(a.turnId);
    await tick();
    expect(s.steer.mock.calls.map(([input]) => input.inputId)).toEqual(["b"]);
    await s.queue.observe({ type: "input_status", inputId: "b", state: "consumed" }, a.turnId);
    await tick();
    expect(s.steer.mock.calls.map(([input]) => input.inputId)).toEqual(["b", "c"]);
    // `c` is sent but not yet taken, so it has not landed until the turn ends with it.
    expect(s.landedIn).toEqual({ a: "turn-1", b: "turn-1" });
    s.queue.finish(a.turnId);
    await tick();
    expect(s.landedIn).toEqual({ a: "turn-1", b: "turn-1", c: "turn-1" });
  });

  it("adopts a provider-retained late input under a new turn and the same input id", async () => {
    const s = setup();
    s.submit("a");
    s.queue.ready("turn-1");
    s.submit("b");
    await tick();
    await s.queue.observe({ type: "input_status", inputId: "b", state: "queued" }, "turn-1");
    await s.queue.seal("turn-1");
    s.queue.finish("turn-1");
    expect(s.started.map((input) => input.inputId)).toEqual(["a", "b"]);
    await tick();
    expect(s.landedIn).toEqual({ a: "turn-1", b: "turn-2" });
    expect(s.statuses.at(-1)).toMatchObject({ inputId: "b", turnId: "turn-2", state: "accepted" });
    await s.queue.cancelUnsent("turn-2");
    expect(s.statuses.at(-1)).toMatchObject({ inputId: "b", state: "unknown" });
  });

  it("does not replay an accepted but unconfirmed input at the terminal boundary", async () => {
    const s = setup();
    s.submit("a");
    s.queue.ready("turn-1");
    s.submit("b");
    await tick();
    await s.queue.seal("turn-1");
    s.queue.finish("turn-1");
    await tick();
    expect(s.started).toHaveLength(1);
    expect(s.statuses.filter((status) => status.inputId === "b").at(-1)).toMatchObject({
      inputId: "b",
      state: "unknown",
    });
  });

  it("falls back only on definite rejection, including rejection racing completion", async () => {
    let reject!: (value: "deferred") => void;
    const s = setup(
      rs.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            reject = resolve;
          }),
      ),
    );
    s.submit("a");
    s.queue.ready("turn-1");
    s.submit("b");
    s.submit("c");
    await tick();
    const seal = s.queue.seal("turn-1");
    reject("deferred");
    await seal;
    s.queue.finish("turn-1");
    expect(s.started.map((input) => input.inputId)).toEqual(["a", "b"]);
  });

  it("does not replay a transport failure whose delivery is unknown", async () => {
    const s = setup(rs.fn().mockRejectedValue(new Error("timeout")));
    s.submit("a");
    s.queue.ready("turn-1");
    s.submit("b");
    await tick();
    await s.queue.seal("turn-1");
    s.queue.finish("turn-1");
    expect(s.started).toHaveLength(1);
    expect(s.errors).toHaveBeenCalledOnce();
    expect(s.statuses.at(-1)).toMatchObject({ inputId: "b", state: "unknown" });
  });

  it("deduplicates repeated submissions and closes without launching queued work", async () => {
    const s = setup();
    s.submit("a");
    s.submit("a");
    s.submit("b");
    s.queue.close();
    s.queue.finish("turn-1");
    await tick();
    expect(s.started).toHaveLength(1);
    expect(s.statuses.at(-1)).toMatchObject({ inputId: "b", state: "cancelled" });
    expect(() => s.submit("c")).toThrow("closed");
  });
});

function prioritySetup() {
  const started: AgentTurnInput[] = [];
  const statuses: InputStatusEvent[] = [];
  const interrupts: Array<{ turnId: string; reason?: string }> = [];
  const steer = rs.fn<ModelSession["steerUserInput"] & {}>().mockResolvedValue("accepted");
  const queue = new AgentInputQueue(
    (input) => {
      started.push(input);
      const turnId = `turn-${started.length}`;
      return fakeHandle(turnId, async (reason) => {
        interrupts.push({ turnId, reason });
      });
    },
    () => ({ steerUserInput: steer }),
    rs.fn(),
  );
  const submit = (inputId: string, priority?: "now" | "next") =>
    queue.submit(
      { inputId, prompt: inputId },
      {
        priority,
        onInputStatus: (status) => {
          statuses.push(status);
        },
      },
    );
  const lastState = (inputId: string) =>
    statuses.filter((status) => status.inputId === inputId).at(-1)?.state;
  return { queue, submit, started, statuses, interrupts, steer, lastState };
}

describe("input priority", () => {
  it("ends the running turn for a now input and never steers it in", async () => {
    const s = prioritySetup();
    s.submit("a");
    await s.queue.beforeSend("turn-1");
    s.queue.ready("turn-1");
    await s.queue.observe({ type: "input_status", inputId: "a", state: "consumed" }, "turn-1");
    const b = s.submit("b", "now");
    await tick();
    expect(b.landed).toBe("queued");
    expect(s.steer).not.toHaveBeenCalled();
    expect(s.interrupts).toEqual([{ turnId: "turn-1", reason: "superseded" }]);
    s.queue.finish("turn-1");
    expect(s.started.map((input) => input.prompt)).toEqual(["a", interruptedPrompt(["a"], ["b"])]);
    // `a` was read in turn-1, so it stays consumed there.
    expect(s.lastState("a")).toBe("consumed");
    expect(s.statuses.filter((status) => status.inputId === "a").at(-1)?.turnId).toBe("turn-1");
  });

  it("re-sends nothing from a superseded turn that completed", async () => {
    const s = prioritySetup();
    s.submit("a");
    await s.queue.beforeSend("turn-1");
    s.queue.ready("turn-1");
    await s.queue.observe({ type: "input_status", inputId: "a", state: "consumed" }, "turn-1");
    s.submit("b", "now");
    s.queue.finish("turn-1", true);
    expect(s.started.map((input) => input.prompt)).toEqual(["a", "b"]);
  });

  it("names a request once across two supersedes in a row", async () => {
    const s = prioritySetup();
    s.submit("today", "now");
    s.queue.ready("turn-1");
    await s.queue.observe({ type: "input_status", inputId: "today", state: "consumed" }, "turn-1");
    s.submit("yesterday", "now");
    s.queue.finish("turn-1");
    s.queue.ready("turn-2");
    await s.queue.observe(
      { type: "input_status", inputId: "yesterday", state: "consumed" },
      "turn-2",
    );
    s.submit("hello", "now");
    s.queue.finish("turn-2");
    expect(s.started.map((input) => input.prompt)).toEqual([
      "today",
      interruptedPrompt(["today"], ["yesterday"]),
      interruptedPrompt(["today", "yesterday"], ["hello"]),
    ]);
    // A turn that completes hands on nothing.
    s.queue.ready("turn-3");
    await s.queue.observe({ type: "input_status", inputId: "hello", state: "consumed" }, "turn-3");
    s.queue.finish("turn-3", true);
    s.submit("next");
    expect(s.started.at(-1)?.prompt).toBe("next");
  });

  it("carries an input the provider never consumed into the next turn", async () => {
    const s = prioritySetup();
    s.submit("a");
    await s.queue.beforeSend("turn-1");
    s.submit("b", "now");
    s.queue.finish("turn-1");
    expect(s.started.at(-1)).toMatchObject({ inputId: "b", prompt: "a\n\nb" });
    await s.queue.observe({ type: "input_status", inputId: "b", state: "consumed" }, "turn-2");
    expect(s.lastState("a")).toBe("consumed");
    expect(s.statuses.filter((status) => status.inputId === "a").at(-1)?.turnId).toBe("turn-2");
  });

  it("keeps the inputs in order across two supersedes before any is read", async () => {
    const s = prioritySetup();
    s.submit("a");
    s.submit("b", "now");
    s.queue.finish("turn-1");
    expect(s.started.at(-1)?.prompt).toBe("a\n\nb");
    s.submit("c", "now");
    s.queue.finish("turn-2");
    expect(s.started.at(-1)?.prompt).toBe("a\n\nb\n\nc");
  });

  it("answers a burst of now inputs in one turn", async () => {
    const s = prioritySetup();
    s.submit("a", "now");
    s.submit("b", "now");
    s.submit("c", "now");
    expect(s.interrupts).toHaveLength(1);
    s.queue.finish("turn-1");
    expect(s.started.map((input) => input.prompt)).toEqual(["a", "a\n\nb\n\nc"]);
  });

  it("carries an accepted steer that the superseded turn never consumed", async () => {
    const s = prioritySetup();
    s.submit("a");
    s.queue.ready("turn-1");
    await s.queue.observe({ type: "input_status", inputId: "a", state: "consumed" }, "turn-1");
    s.submit("b");
    await tick();
    expect(s.lastState("b")).toBe("accepted");
    s.submit("c", "now");
    s.queue.finish("turn-1");
    expect(s.started.at(-1)?.prompt).toBe(interruptedPrompt(["a"], ["b", "c"]));
  });

  it("keeps a guardian stop from replaying anything", async () => {
    const s = prioritySetup();
    s.submit("a");
    await s.queue.beforeSend("turn-1");
    s.queue.ready("turn-1");
    s.submit("b");
    await tick();
    await s.queue.seal("turn-1");
    s.queue.finish("turn-1");
    await tick();
    expect(s.started).toHaveLength(1);
    expect(s.lastState("a")).toBe("unknown");
  });
});

describe("who an input turn acts for", () => {
  const guardian = { kind: "guardian", userId: "seat" };
  const visitor = { kind: "visitor", accountId: "acct-v" };

  function actorSetup() {
    const startedWith: Array<{
      actor?: object;
      askedByGuardian?: true;
      tier?: string;
      severalPeople?: true;
    }> = [];
    const mixed: Array<[string, TurnActor | undefined]> = [];
    const steer = rs.fn<ModelSession["steerUserInput"] & {}>().mockResolvedValue("accepted");
    const queue = new AgentInputQueue(
      (_input, options) => {
        startedWith.push(options);
        return fakeHandle(`turn-${startedWith.length}`);
      },
      () => ({ steerUserInput: steer }),
      rs.fn(),
      (turnId, actor) => void mixed.push([turnId, actor]),
    );
    const submit = (inputId: string, actor?: TurnActor, priority?: "now") =>
      queue.submit(
        { inputId, prompt: inputId },
        { ...(actor ? { actor } : {}), ...(priority ? { priority } : {}) },
      );
    return { queue, submit, startedWith, mixed, steer };
  }

  it("keeps another person's input back when the turn cannot name whom it acts for", async () => {
    const steer = rs.fn<ModelSession["steerUserInput"] & {}>().mockResolvedValue("accepted");
    const started: string[] = [];
    const states: string[] = [];
    const queue = new AgentInputQueue(
      (input) => {
        started.push(input.prompt);
        return fakeHandle(`turn-${started.length}`);
      },
      () => ({ steerUserInput: steer }),
      rs.fn(),
      () => Promise.reject(new Error("disk full")),
    );
    const a = queue.submit({ inputId: "a", prompt: "a" }, { actor: guardian });
    await queue.beforeSend(a.turnId);
    queue.ready(a.turnId);
    const c = queue.submit(
      { inputId: "c", prompt: "c" },
      { actor: visitor, onInputStatus: (status) => void states.push(status.state) },
    );
    await tick();
    expect(steer).not.toHaveBeenCalled();
    expect(states.at(-1)).toBe("queued");
    queue.finish(a.turnId);
    await tick();
    expect(started).toEqual(["a", "c"]);
    expect((await c.turn).id).toBe("turn-2");
  });

  it("sends no input that was cancelled while the turn named whom it acts for", async () => {
    const steer = rs.fn<ModelSession["steerUserInput"] & {}>().mockResolvedValue("accepted");
    let named!: () => void;
    const queue = new AgentInputQueue(
      () => fakeHandle("turn-1"),
      () => ({ steerUserInput: steer }),
      rs.fn(),
      () =>
        new Promise<void>((resolve) => {
          named = resolve;
        }),
    );
    const a = queue.submit({ inputId: "a", prompt: "a" }, { actor: guardian });
    await queue.beforeSend(a.turnId);
    queue.ready(a.turnId);
    queue.submit({ inputId: "c", prompt: "c" }, { actor: visitor });
    await tick();
    queue.close();
    named();
    await tick();
    expect(steer).not.toHaveBeenCalled();
  });

  it("marks a running turn mixed when another person's input is steered into it", async () => {
    const s = actorSetup();
    const a = s.submit("a", guardian);
    await s.queue.beforeSend(a.turnId);
    s.queue.ready(a.turnId);
    s.submit("b", { kind: "guardian", userId: "seat" });
    await tick();
    expect(s.mixed).toEqual([]);
    await s.queue.observe({ type: "input_status", inputId: "b", state: "consumed" }, a.turnId);
    s.submit("c", visitor);
    await tick();
    expect(s.steer.mock.calls.map(([input]) => input.inputId)).toEqual(["b", "c"]);
    expect(s.mixed).toEqual([[a.turnId, undefined]]);
  });

  it("keeps a community account's input out of a team turn, for a turn of its own with limited tools", async () => {
    const s = actorSetup();
    const a = s.submit("a", guardian);
    await s.queue.beforeSend(a.turnId);
    s.queue.ready(a.turnId);
    s.submit("b", visitor);
    await tick();
    await s.queue.observe({ type: "input_status", inputId: "b", state: "consumed" }, a.turnId);
    const tao = {
      kind: "community",
      account: { platform: "slack", id: "U-tao" },
      installationId: "i",
    };
    // Even sent "now", it neither joins nor stops the team's turn.
    const c = s.submit("c", tao, "now");
    expect(c.landed).toBe("queued");
    await tick();
    expect(s.steer.mock.calls.map(([input]) => input.inputId)).toEqual(["b"]);
    expect(s.mixed).toEqual([[a.turnId, undefined]]);
    expect(s.startedWith[0]?.tier).toBe("team");
    s.queue.finish(a.turnId, true);
    await tick();
    expect(s.startedWith).toHaveLength(2);
    expect(s.startedWith[1]).toMatchObject({ actor: tao, tier: "community" });
  });

  it("keeps a team input out of a turn an outside event started", async () => {
    const s = actorSetup();
    const alert = s.queue.submit({ inputId: "alert", prompt: "alert" }, { tierSource: "event" });
    await s.queue.beforeSend(alert.turnId);
    s.queue.ready(alert.turnId);
    expect(s.startedWith[0]?.tier).toBe("event");
    s.submit("b", guardian);
    await tick();
    expect(s.steer).not.toHaveBeenCalled();
    s.queue.finish(alert.turnId, true);
    await tick();
    expect(s.startedWith[1]).toMatchObject({ actor: guardian, tier: "team" });
  });

  it("starts a turn that bundles two people's inputs as acting for no one", async () => {
    const s = actorSetup();
    const a = s.submit("a", guardian);
    // Two inputs sent "now" stop the running turn and start the next one together.
    s.submit("b", guardian, "now");
    s.submit("c", visitor, "now");
    s.queue.finish(a.turnId);
    await tick();
    expect(s.startedWith).toHaveLength(2);
    expect(s.startedWith[0]?.actor).toBe(guardian);
    expect(s.startedWith[0]).not.toHaveProperty("severalPeople");
    expect(s.startedWith[1]).not.toHaveProperty("actor");
    // Who the turn's commits name knows it holds several people's inputs.
    expect(s.startedWith[1]).toMatchObject({ severalPeople: true });
  });

  it("starts the continuation of a turn of several people's inputs as one too", async () => {
    const s = actorSetup();
    const resumed = s.queue.submit(
      { inputId: "resumed", prompt: "carry on" },
      { severalPeople: true },
    );
    await s.queue.beforeSend(resumed.turnId);
    s.queue.ready(resumed.turnId);
    expect(s.startedWith[0]).toMatchObject({ severalPeople: true });
  });

  it("starts a turn that bundles a community account's input as acting for that account", async () => {
    const s = actorSetup();
    const community = (id: string, installationId: string) => ({
      kind: "community",
      account: { platform: "slack", id },
      installationId,
    });
    const tao = community("U-tao", "inst-1");
    const ana = community("U-ana", "inst-1");
    const a = s.submit("a", tao);
    // The guardian's message waits; Ana's stops Tao's turn and starts the
    // next one, which takes Tao's carried input with it.
    s.submit("b", guardian, "now");
    s.submit("c", ana, "now");
    s.queue.finish(a.turnId);
    await tick();
    expect(s.startedWith).toHaveLength(2);
    expect(s.startedWith[0]?.actor).toBe(tao);
    expect(s.startedWith[1]).toMatchObject({ actor: ana, tier: "community" });
    // The guardian's message gets a turn of its own after it, with the team's tools.
    s.queue.finish("turn-2", true);
    await tick();
    expect(s.startedWith[2]).toMatchObject({ actor: guardian, tier: "team" });
  });

  it("starts a bundled turn as the guardian's ask when any of its inputs is theirs", async () => {
    const s = actorSetup();
    const a = s.submit("a", guardian);
    // A routine's input comes first, the guardian's own message after it.
    s.queue.submit(
      { inputId: "b", prompt: "routine" },
      { actor: guardian, initiatedBy: "system", priority: "now" },
    );
    s.queue.submit(
      { inputId: "c", prompt: "guardian" },
      { actor: guardian, initiatedBy: "user", askedByGuardian: true, priority: "now" },
    );
    s.queue.finish(a.turnId);
    await tick();
    expect(s.startedWith).toHaveLength(2);
    expect(s.startedWith[0]).not.toHaveProperty("askedByGuardian");
    expect(s.startedWith[1]).toMatchObject({ askedByGuardian: true });
  });
});

describe("a turn that continues the chat's own work", () => {
  it("cannot move a continuation carrying interrupted user work to another route", async () => {
    const s = prioritySetup();
    const a = s.submit("private");
    await s.queue.beforeSend(a.turnId);
    s.queue.ready(a.turnId);
    await s.queue.observe(
      { type: "input_status", inputId: "private", state: "consumed" },
      a.turnId,
    );
    const wake = s.queue.submit(
      { inputId: "wake", prompt: "wake up" },
      { priority: "continue", initiatedBy: "system" },
    );
    s.submit("urgent", "now");
    s.queue.finish(a.turnId);
    expect(s.started.at(-1)?.prompt).toBe(interruptedPrompt(["private"], ["wake up"]));
    expect(s.queue.followSystemRoute((await wake.turn).id, "google/gemini-3.8-flash")).toBe(false);
  });

  it("compares a now input with the route the continuation actually adopted", async () => {
    const s = prioritySetup();
    const a = s.submit("a");
    const wake = s.queue.submit(
      { inputId: "wake", prompt: "wake up" },
      { priority: "continue", initiatedBy: "system" },
    );
    s.queue.finish(a.turnId, true);
    const id = (await wake.turn).id;
    expect(s.queue.followSystemRoute(id, "google/gemini-3.8-flash")).toBe(true);
    s.queue.ready(id);
    expect(s.submit("urgent", "now").landed).toBe("queued");
    await tick();
    expect(s.interrupts).toEqual([]);
    expect(s.steer).not.toHaveBeenCalled();
  });

  it("steers a message into it, and runs a turn of its own behind another", async () => {
    const s = setup();
    // A wake-up arrives while a message's turn runs: it waits for its own turn.
    const a = s.submit("a");
    await s.queue.beforeSend(a.turnId);
    s.queue.ready(a.turnId);
    const wake = s.queue.submit({ inputId: "wake", prompt: "wake up" }, { priority: "continue" });
    expect(wake.landed).toBe("queued");
    // A message behind it is steered into the running turn, not held behind the wake-up.
    s.submit("b");
    await tick();
    expect(s.steer.mock.calls.map(([input]) => input.inputId)).toEqual(["b"]);
    await s.queue.observe({ type: "input_status", inputId: "b", state: "consumed" }, a.turnId);
    s.queue.finish(a.turnId, true);
    await tick();
    // The wake-up runs alone, and its prompt is the system's, no message id.
    expect(s.started.at(-1)).toEqual({ prompt: "wake up" });
    const wakeTurn = (await wake.turn).id;
    await s.queue.beforeSend(wakeTurn);
    s.queue.ready(wakeTurn);
    // A message sent while it runs is steered into it.
    const c = s.submit("c");
    expect(c.landed).toBe("steered");
    await tick();
    expect(s.steer.mock.calls.map(([input]) => input.inputId)).toEqual(["b", "c"]);
    expect(s.started).toHaveLength(2);
  });

  it("tells its caller when the session closes before it ran, rather than leaving it waiting", async () => {
    const s = setup();
    const a = s.submit("a");
    await s.queue.beforeSend(a.turnId);
    s.queue.ready(a.turnId);
    const wake = s.queue.submit({ inputId: "wake", prompt: "wake up" }, { priority: "continue" });
    s.queue.close();
    await expect(wake.turn).rejects.toThrow("closed before this turn ran");
  });

  it("hands none of its prompt on when a now input supersedes it", async () => {
    const s = setup();
    const wake = s.queue.submit({ inputId: "wake", prompt: "wake up" }, { priority: "continue" });
    const wakeTurn = (await wake.turn).id;
    await s.queue.beforeSend(wakeTurn);
    s.queue.ready(wakeTurn);
    const urgent = s.queue.submit(
      { inputId: "urgent", prompt: "stop and do this" },
      { priority: "now" },
    );
    s.queue.finish(wakeTurn);
    await tick();
    expect(s.started.at(-1)?.prompt).toBe("stop and do this");
    expect((await urgent.turn).id).not.toBe(wakeTurn);
  });
});

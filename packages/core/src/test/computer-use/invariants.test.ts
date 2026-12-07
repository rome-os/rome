// Cross-layer invariants for Mac Computer Use (#3120): random event sequences run through the
// fake helper, the real host and Core's broker and stop marks, and every rule is checked after
// every step. On a failure the test prints the seed and the shortest failing sequence that
// fast-check's shrinking finds. CU_INVARIANTS_SEED and CU_INVARIANTS_RUNS override the defaults.

import { describe, expect, it } from "@rstest/core";
import fc from "fast-check";
import {
  type ChatName,
  CHATS,
  operations,
  type Step,
  scriptOperations,
  type Violation,
  World,
} from "./harness.js";

const SEED = Number(process.env.CU_INVARIANTS_SEED ?? 3120);
const RUNS = Number(process.env.CU_INVARIANTS_RUNS ?? 120);
const MINUTE = 60_000;

const chat = fc.constantFrom<ChatName>(...CHATS);
const call = fc.record({
  type: fc.constant("call" as const),
  chat,
  op: fc.constantFrom(...operations),
});
const message = fc.record({ type: fc.constant("message" as const), chat, watched: fc.boolean() });
const script = fc.record({
  type: fc.constant("script" as const),
  op: fc.constantFrom(...scriptOperations),
  as: fc.constantFrom("script" as const, ...CHATS),
});
const disturbance: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ type: fc.constant("switch" as const), on: fc.boolean() }),
  fc.record({
    type: fc.constant("permission" as const),
    name: fc.constantFrom("accessibility" as const, "screenRecording" as const),
    granted: fc.boolean(),
  }),
  fc.record({ type: fc.constant("allowAnyCaller" as const), on: fc.boolean() }),
  fc.record({
    type: fc.constant("connect" as const),
    caller: fc.constantFrom("rome_app" as const, "cli" as const),
    confirms: fc.boolean(),
  }),
  script,
  fc.constant({ type: "stop" as const }),
  fc.constant({ type: "sleep" as const }),
  fc.constant({ type: "disconnect" as const }),
  fc.constant({ type: "restartCore" as const }),
  fc.record({
    type: fc.constant("advance" as const),
    ms: fc.constantFrom(MINUTE, 29 * MINUTE, 31 * MINUTE, 240 * MINUTE),
  }),
);
// Uniform steps rarely keep a lease busy for 4 hours, so some runs include a chat that acts every
// 29 minutes, which reaches the cap after nine rounds. It may release and bind again in between,
// which must not restart the cap.
const working = fc
  .tuple(chat, fc.array(fc.boolean(), { minLength: 1, maxLength: 10 }))
  .map(([name, releases]): Step[] => [
    { type: "call", chat: name, op: "bind" },
    ...releases.flatMap((release): Step[] => [
      { type: "call", chat: name, op: "act" },
      ...(release
        ? ([
            { type: "call", chat: name, op: "release" },
            { type: "call", chat: name, op: "bind" },
          ] as Step[])
        : []),
      { type: "advance", ms: 29 * MINUTE },
    ]),
  ]);
// Another program on the Mac acts only after the person allows any caller, so some runs do that,
// and mix its calls with the chats' and with the person revoking it.
const scripting = fc
  .array(
    fc.oneof(
      { weight: 3, arbitrary: script },
      { weight: 2, arbitrary: call },
      { weight: 1, arbitrary: fc.constant<Step>({ type: "allowAnyCaller", on: false }) },
      { weight: 1, arbitrary: disturbance },
    ),
    { minLength: 1, maxLength: 6 },
  )
  .map((steps): Step[] => [
    { type: "allowAnyCaller", on: true },
    { type: "script", op: "bind", as: "script" },
    ...steps,
  ]);
const sequences = fc
  .array(
    fc.oneof(
      { weight: 6, arbitrary: call.map((step): Step[] => [step]) },
      { weight: 2, arbitrary: message.map((step): Step[] => [step]) },
      { weight: 5, arbitrary: disturbance.map((step): Step[] => [step]) },
      { weight: 1, arbitrary: working },
      { weight: 1, arbitrary: scripting },
    ),
    { minLength: 1, maxLength: 20 },
  )
  .map((groups) => groups.flat());

/** Runs the steps on a new world and returns the first violation. */
async function firstViolation(steps: Step[]): Promise<Violation | undefined> {
  const world = new World();
  try {
    await world.start();
    if (world.violations.length) return world.violations[0];
    for (const step of steps) {
      await world.apply(step);
      if (world.violations.length) return world.violations[0];
    }
  } finally {
    await world.close();
  }
}

/** Drops steps one at a time while the sequence still breaks the same rule. */
async function shortest(steps: Step[], check: string): Promise<Step[]> {
  let current = steps;
  for (let index = current.length - 1; index >= 0; index--) {
    const candidate = current.filter((_, at) => at !== index);
    const violation = await firstViolation(candidate).catch(() => undefined);
    if (violation?.check === check) current = candidate;
  }
  return current;
}

describe("Computer Use invariants across the helper, the host and Core", () => {
  it("keeps every rule after every step", async () => {
    const details = await fc.check(
      fc.asyncProperty(sequences, async (steps) => !(await firstViolation(steps))),
      { seed: SEED, numRuns: RUNS },
    );
    if (!details.failed) return;
    let steps = details.counterexample?.[0] ?? [];
    // fast-check shrinks whole groups of steps; dropping single steps shortens it further.
    let violation = await firstViolation(steps).catch(() => undefined);
    if (violation) {
      steps = await shortest(steps, violation.check);
      violation = await firstViolation(steps);
    }
    throw new Error(
      [
        violation
          ? `${violation.check}: ${violation.detail}`
          : `harness error: ${String(details.errorInstance)}`,
        `seed ${details.seed}, path ${details.counterexamplePath}`,
        "shortest failing sequence:",
        ...steps.map((step) => `  ${JSON.stringify(step)}`),
      ].join("\n"),
    );
  }, 30_000);

  it("reports a broken rule, which the property above would catch", async () => {
    // The checks are not vacuous: a lease the helper keeps past its idle limit is reported.
    const world = new World();
    try {
      await world.start();
      await world.apply({ type: "call", chat: "A", op: "windows" });
      world.helper.tick = () => {};
      await world.apply({ type: "advance", ms: 31 * MINUTE });
      expect(world.violations.map((violation) => violation.check)).toContain("limits");
    } finally {
      await world.close();
    }
  });
});

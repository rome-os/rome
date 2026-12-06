// Cross-layer invariants for Mac Computer Use: random event sequences run
// through the fake helper, the real host, the Core broker and the chat card
// writer, and each rule is checked after every step. A rule that fails today
// is an expected failure linked to the issue whose fix makes it hold. Set
// CU_INVARIANTS_STRICT=1 to run every rule as a normal assertion.

import { describe, expect, it } from "@rstest/core";
import fc from "fast-check";
import { CHATS, type Step, type Violation, World } from "./harness.js";

const SEED = Number(process.env.CU_INVARIANTS_SEED ?? 3109);
const RUNS = Number(process.env.CU_INVARIANTS_RUNS ?? 300);
const STRICT = process.env.CU_INVARIANTS_STRICT === "1";

interface Rule {
  check: string;
  rule: string;
  /** The issue whose fix makes the rule hold. Absent when the rule holds today. */
  knownFailure?: string;
}

const rules: Rule[] = [
  { check: "I1.action", rule: "no action runs after a revoke", knownFailure: "#3083, #3040" },
  {
    check: "I1.control",
    rule: "a revoked session stops holding the Mac",
    knownFailure: "#3040",
  },
  {
    check: "I1.card",
    rule: "the card stops showing authorized after a revoke",
    knownFailure: "#3083, #2958 (E)",
  },
  {
    check: "I2.optOut",
    rule: "a late approval cannot turn the device switch back on",
    knownFailure: "#3083, #3040",
  },
  {
    check: "I2.cooldown",
    rule: "a denial blocks new prompts from the chat for the cooldown",
    knownFailure: "#3041",
  },
  { check: "I3.deadline", rule: "a consent prompt ends by its deadline" },
  {
    check: "I3.stoppedTurn",
    rule: "a request ends when its turn stops",
    knownFailure: "#3040",
  },
  {
    check: "I3.card",
    rule: "the card leaves pending once the request ends",
    knownFailure: "#3040, #2958 (E)",
  },
  {
    check: "I3.leaseExpiry",
    rule: "an expired lease reports its expiry",
    knownFailure: "#3044",
  },
  {
    check: "I4.revokedSuccess",
    rule: "a revoked grant never reports success",
    knownFailure: "#3083",
  },
  { check: "I6.crossChat", rule: "another chat cannot read the approval result" },
  {
    check: "I6.member",
    rule: "a member does not see the guardian's approval card",
    knownFailure: "#3108",
  },
  { check: "I8.holders", rule: "at most one chat holds the Mac" },
];

const chat = fc.constantFrom(...CHATS);
const event = <T extends Step["type"]>(type: T) =>
  fc.constant({ type } as Extract<Step, { type: T }>);
const disturbance: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc
      .constantFrom("switch_off" as const, "row_deleted" as const)
      .map((how) => ({ type: "revokeAccessibility" as const, how })),
  },
  { weight: 1, arbitrary: event("grantAccessibility") },
  { weight: 1, arbitrary: event("revokeScreenRecording") },
  { weight: 1, arbitrary: event("grantScreenRecording") },
  { weight: 1, arbitrary: event("switchOff") },
  { weight: 1, arbitrary: event("switchOn") },
  { weight: 1, arbitrary: event("localStop") },
  { weight: 1, arbitrary: event("restartCore") },
  { weight: 1, arbitrary: event("reconnectMac") },
  { weight: 1, arbitrary: event("addMember") },
  { weight: 1, arbitrary: event("removeMember") },
  { weight: 1, arbitrary: chat.map((chat) => ({ type: "stopTurn" as const, chat })) },
  {
    weight: 2,
    arbitrary: fc
      .constantFrom(30_000, 200_000, 400_000)
      .map((ms) => ({ type: "advance" as const, ms })),
  },
  { weight: 1, arbitrary: event("approve") },
  { weight: 1, arbitrary: event("deny") },
  { weight: 1, arbitrary: event("expire") },
  { weight: 1, arbitrary: chat.map((chat) => ({ type: "request" as const, chat })) },
);
// Uniform steps almost never line up a request, its answer and a later action,
// so each episode opens with a request and its answer and then mixes the
// asking chat's actions with disturbances.
const episode = fc
  .tuple(
    chat,
    fc.oneof(
      { weight: 4, arbitrary: fc.constantFrom<Step[]>([{ type: "approve" }]) },
      // A late approval: something changed while the prompt was open.
      { weight: 2, arbitrary: disturbance.map((first): Step[] => [first, { type: "approve" }]) },
      { weight: 1, arbitrary: fc.constantFrom<Step[]>([{ type: "deny" }]) },
      { weight: 1, arbitrary: fc.constantFrom<Step[]>([{ type: "expire" }]) },
      { weight: 3, arbitrary: fc.constantFrom<Step[]>([]) },
    ),
    fc.array(
      fc.oneof(
        { weight: 4, arbitrary: fc.constant("act" as const) },
        { weight: 1, arbitrary: fc.constant("stopTurn" as const) },
        { weight: 1, arbitrary: chat.map((chat): Step => ({ type: "act", chat })) },
        { weight: 1, arbitrary: chat.map((chat): Step => ({ type: "status", chat })) },
        { weight: 5, arbitrary: disturbance },
      ),
      { maxLength: 5 },
    ),
  )
  .map(([asking, answer, body]): Step[] => [
    { type: "request", chat: asking },
    ...answer,
    ...body.map((next): Step => (typeof next === "string" ? { type: next, chat: asking } : next)),
  ]);
const free = fc.oneof(
  { weight: 3, arbitrary: chat.map((chat): Step => ({ type: "request", chat })) },
  { weight: 3, arbitrary: event("approve") },
  { weight: 3, arbitrary: chat.map((chat): Step => ({ type: "act", chat })) },
  { weight: 1, arbitrary: chat.map((chat): Step => ({ type: "status", chat })) },
  { weight: 6, arbitrary: disturbance },
);
const sequences = fc.oneof(
  fc.array(episode, { minLength: 1, maxLength: 3 }).map((episodes) => episodes.flat()),
  fc.array(free, { minLength: 1, maxLength: 12 }),
);

/** Runs the steps and returns the first violation of a selected rule. */
async function firstViolation(steps: Step[], selected: Set<string>) {
  const world = new World();
  try {
    for (const next of steps) {
      await world.apply(next);
      const broken = world.violations.find((violation) => selected.has(violation.check));
      if (broken) return broken;
    }
  } finally {
    await world.close();
  }
}

/** Drops steps one at a time while the sequence still breaks a selected rule. */
async function shortest(steps: Step[], selected: Set<string>) {
  let current = steps;
  for (let index = current.length - 1; index >= 0; index--) {
    const candidate = current.filter((_, at) => at !== index);
    if (candidate.length && (await firstViolation(candidate, selected).catch(() => undefined)))
      current = candidate;
  }
  return current;
}

/** Rejects with the broken rule, the seed and the shortest failing sequence. */
async function holds(checks: string[]) {
  const selected = new Set(checks);
  const details = await fc.check(
    fc.asyncProperty(sequences, async (steps) => !(await firstViolation(steps, selected))),
    { seed: SEED, numRuns: RUNS },
  );
  if (!details.failed) return;
  let steps = details.counterexample?.[0] ?? [];
  let violation: Violation | undefined;
  try {
    steps = await shortest(steps, selected);
    violation = await firstViolation(steps, selected);
  } catch {
    // The report below still names the seed and the unshrunk sequence.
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
}

const TIMEOUT_MS = 60_000;

describe("Computer Use invariants across helper, host, Core and the chat card", () => {
  const holding = rules.filter((rule) => STRICT || !rule.knownFailure);
  if (STRICT) {
    for (const { check, rule } of holding)
      it(`${check}: ${rule}`, () => holds([check]), TIMEOUT_MS);
    return;
  }
  it(
    `${holding.map((rule) => rule.check).join(", ")} hold after every step`,
    () => holds(holding.map((rule) => rule.check)),
    TIMEOUT_MS,
  );
  for (const { check, rule, knownFailure } of rules) {
    if (!knownFailure) continue;
    it(
      `${check}: ${rule} (known failure until ${knownFailure})`,
      async () => {
        const error = await holds([check]).then(
          () => new Error(`${check} holds now. Remove its knownFailure mark for ${knownFailure}.`),
          (broken: Error) => (broken.message.startsWith(`${check}:`) ? undefined : broken),
        );
        expect(error).toBeUndefined();
      },
      TIMEOUT_MS,
    );
  }
});

import { describe, expect, it } from "@rstest/core";
import {
  type Decision,
  decide,
  type MachineState,
  type Message,
  type Phase,
} from "./grant-machine.js";

// One case per cell of the state table in docs/design/connections-state-machine.md.
// Each state holds credential 1, renewal 2 or disconnect 3; the next ticket is 9.

const STATES: Record<Phase, MachineState> = {
  unauthorized: { phase: "unauthorized" },
  working: { phase: "working", credential: 1 },
  renewing: { phase: "renewing", credential: 1, renewal: 2 },
  broken: { phase: "broken", credential: 1 },
  disconnecting: { phase: "disconnecting", disconnect: 3 },
};

const run = (phase: Phase, message: Message): Decision => decide(STATES[phase], message, () => 9);

const dropped = (phase: Phase) => ({ next: STATES[phase], actions: [], reply: "dropped" });

const granted = {
  write: "save-credential",
  next: { phase: "working", credential: 9 },
  actions: [{ type: "start-capabilities" }],
  reply: "done",
};
const disconnecting = {
  next: { phase: "disconnecting", disconnect: 9 },
  actions: [{ type: "stop-capabilities" }, { type: "start-disconnect", ticket: 9 }],
  reply: "wait-disconnect",
};
const renewing = {
  next: { phase: "renewing", credential: 1, renewal: 9 },
  actions: [{ type: "start-renewal", ticket: 9 }],
  reply: "done",
};
const noAnswer = { phase: "working", credential: 1 };

type Row = [string, Message, Record<Phase, unknown>];

const stays = (phase: Phase) => ({ next: STATES[phase], actions: [], reply: "done" });

const TABLE: Row[] = [
  [
    "boot",
    { type: "boot" },
    {
      unauthorized: stays("unauthorized"),
      working: {
        next: STATES.working,
        actions: [{ type: "activate-capabilities" }],
        reply: "done",
      },
      // Never kept: a renewal is not resumed, so boot loads it as working.
      renewing: stays("renewing"),
      broken: stays("broken"),
      disconnecting: {
        next: { phase: "disconnecting", disconnect: 9 },
        actions: [{ type: "start-disconnect", ticket: 9 }],
        reply: "done",
      },
    },
  ],
  [
    "grant",
    { type: "grant" },
    {
      unauthorized: granted,
      working: granted,
      renewing: granted,
      broken: granted,
      disconnecting: { next: STATES.disconnecting, actions: [], reply: "refused-disconnecting" },
    },
  ],
  [
    "disconnect",
    { type: "disconnect" },
    {
      unauthorized: disconnecting,
      working: disconnecting,
      renewing: disconnecting,
      broken: disconnecting,
      disconnecting: { next: STATES.disconnecting, actions: [], reply: "join-disconnect" },
    },
  ],
  [
    "tick, due",
    { type: "tick", due: true },
    {
      unauthorized: dropped("unauthorized"),
      working: renewing,
      renewing: dropped("renewing"),
      broken: dropped("broken"),
      disconnecting: dropped("disconnecting"),
    },
  ],
  [
    "tick, not due",
    { type: "tick", due: false },
    {
      unauthorized: dropped("unauthorized"),
      working: dropped("working"),
      renewing: dropped("renewing"),
      broken: dropped("broken"),
      disconnecting: dropped("disconnecting"),
    },
  ],
  [
    "rejected, current credential",
    { type: "rejected", ticket: 1 },
    {
      unauthorized: dropped("unauthorized"),
      working: renewing,
      renewing: dropped("renewing"),
      broken: dropped("broken"),
      disconnecting: dropped("disconnecting"),
    },
  ],
  [
    "rejected, older credential",
    { type: "rejected", ticket: 0 },
    {
      unauthorized: dropped("unauthorized"),
      working: dropped("working"),
      renewing: dropped("renewing"),
      broken: dropped("broken"),
      disconnecting: dropped("disconnecting"),
    },
  ],
  [
    "renewed",
    { type: "renewal-answer", ticket: 2, answer: "renewed" },
    {
      unauthorized: dropped("unauthorized"),
      working: dropped("working"),
      renewing: { ...granted, onWriteFailed: noAnswer },
      broken: dropped("broken"),
      disconnecting: dropped("disconnecting"),
    },
  ],
  [
    "renewal refused",
    { type: "renewal-answer", ticket: 2, answer: "refused" },
    {
      unauthorized: dropped("unauthorized"),
      working: dropped("working"),
      renewing: {
        write: "save-broken",
        next: { phase: "broken", credential: 1 },
        onWriteFailed: noAnswer,
        actions: [{ type: "stop-capabilities" }],
        reply: "done",
      },
      broken: dropped("broken"),
      disconnecting: dropped("disconnecting"),
    },
  ],
  [
    "renewal unanswered",
    { type: "renewal-answer", ticket: 2, answer: "unavailable" },
    {
      unauthorized: dropped("unauthorized"),
      working: dropped("working"),
      renewing: { next: noAnswer, actions: [], reply: "done" },
      broken: dropped("broken"),
      disconnecting: dropped("disconnecting"),
    },
  ],
  [
    "answer of another renewal",
    { type: "renewal-answer", ticket: 5, answer: "renewed" },
    {
      unauthorized: dropped("unauthorized"),
      working: dropped("working"),
      renewing: dropped("renewing"),
      broken: dropped("broken"),
      disconnecting: dropped("disconnecting"),
    },
  ],
  [
    "rotated, current credential",
    { type: "rotated", ticket: 1 },
    {
      unauthorized: dropped("unauthorized"),
      working: { write: "save-material", next: noAnswer, actions: [], reply: "done" },
      renewing: { write: "save-material", next: noAnswer, actions: [], reply: "done" },
      broken: {
        write: "save-material",
        next: noAnswer,
        actions: [{ type: "start-capabilities" }],
        reply: "done",
      },
      disconnecting: dropped("disconnecting"),
    },
  ],
  [
    "rotated, older credential",
    { type: "rotated", ticket: 0 },
    {
      unauthorized: dropped("unauthorized"),
      working: dropped("working"),
      renewing: dropped("renewing"),
      broken: dropped("broken"),
      disconnecting: dropped("disconnecting"),
    },
  ],
  [
    "disconnect done",
    { type: "disconnect-done", ticket: 3 },
    {
      unauthorized: dropped("unauthorized"),
      working: dropped("working"),
      renewing: dropped("renewing"),
      broken: dropped("broken"),
      disconnecting: {
        write: "delete",
        next: STATES.disconnecting,
        actions: [],
        afterWriteFailed: [{ type: "start-disconnect", ticket: 3 }],
        reply: "done",
      },
    },
  ],
  [
    "another disconnect done",
    { type: "disconnect-done", ticket: 4 },
    {
      unauthorized: dropped("unauthorized"),
      working: dropped("working"),
      renewing: dropped("renewing"),
      broken: dropped("broken"),
      disconnecting: dropped("disconnecting"),
    },
  ],
];

describe("decide", () => {
  for (const [name, message, row] of TABLE) {
    for (const phase of Object.keys(STATES) as Phase[]) {
      it(`${name} while ${phase}`, () => {
        expect(run(phase, message)).toEqual(row[phase]);
      });
    }
  }
});

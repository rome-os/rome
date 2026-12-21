// One connection's grant as a state machine: decide(state, message) says what
// the connection's actor does with each message. The table it implements, and
// the principles behind it, are in docs/design/connections-state-machine.md.
// Pure: no I/O, no clock. Tickets come from the group's counter through `issue`.

/** Where a connection's grant is. */
export type Phase = "unauthorized" | "working" | "renewing" | "broken" | "disconnecting";

/** The grant's state, with the ticket of each piece of work it waits for. */
export interface MachineState {
  readonly phase: Phase;
  /** The ticket of the credential in use: new on each grant and renewal.
   *  Capabilities built on that credential carry it. A broken grant keeps
   *  it, so the material a stopping capability rotated still lands. */
  readonly credential?: number;
  /** The ticket of the renewal running, only while renewing. */
  readonly renewal?: number;
  /** The ticket of the disconnect running, only while disconnecting. */
  readonly disconnect?: number;
}

export type RenewalAnswer = "renewed" | "refused" | "unavailable";

export type Message =
  /** System: Rome started with the grant as the store keeps it. */
  | { readonly type: "boot" }
  /** Command: the guardian authorized a new credential. */
  | { readonly type: "grant" }
  /** Command: the guardian disconnects the connection. */
  | { readonly type: "disconnect" }
  /** Event: the timed check; `due` when the credential expires soon. */
  | { readonly type: "tick"; readonly due: boolean }
  /** Event: a capability's call was rejected with the credential `ticket`. */
  | { readonly type: "rejected"; readonly ticket: number }
  /** Event: the answer of the renewal `ticket`. */
  | { readonly type: "renewal-answer"; readonly ticket: number; readonly answer: RenewalAnswer }
  /** Event: a capability rotated the material of the credential `ticket`. */
  | { readonly type: "rotated"; readonly ticket: number }
  /** Event: the kind's disconnect operation `ticket` finished. */
  | { readonly type: "disconnect-done"; readonly ticket: number };

/** The one write a decision makes before its new state takes effect. */
export type Write = "save-credential" | "save-material" | "save-broken" | "delete";

export type Action =
  /** Build every capability the credential unlocks that is not running. */
  | { readonly type: "activate-capabilities" }
  /** Build every capability on the credential in use, rebuilding running ones. */
  | { readonly type: "start-capabilities" }
  | { readonly type: "stop-capabilities" }
  | { readonly type: "start-renewal"; readonly ticket: number }
  | { readonly type: "start-disconnect"; readonly ticket: number };

/** What the caller of a command, or the sender of an event, hears. */
export type Reply =
  | "done"
  | "refused-disconnecting"
  | "join-disconnect"
  | "wait-disconnect"
  | "dropped";

export interface Decision {
  /** Written first; the new state and actions follow only once it succeeds. */
  readonly write?: Write;
  readonly next: MachineState;
  /** The state when the write fails. Absent: the state stays as it was. */
  readonly onWriteFailed?: MachineState;
  /** Run in order once the state is `next`, or `onWriteFailed`. */
  readonly actions: readonly Action[];
  readonly afterWriteFailed?: readonly Action[];
  readonly reply: Reply;
}

const drop = (state: MachineState): Decision => ({ next: state, actions: [], reply: "dropped" });

/** What the connection does with `message` in `state`. */
export function decide(state: MachineState, message: Message, issue: () => number): Decision {
  const { phase } = state;
  switch (message.type) {
    case "boot": {
      if (phase === "working") {
        return { next: state, actions: [{ type: "activate-capabilities" }], reply: "done" };
      }
      if (phase === "disconnecting") {
        // A disconnect that a stop cut short runs again.
        const ticket = issue();
        return {
          next: { phase: "disconnecting", disconnect: ticket },
          actions: [{ type: "start-disconnect", ticket }],
          reply: "done",
        };
      }
      return { next: state, actions: [], reply: "done" };
    }
    case "grant": {
      if (phase === "disconnecting") {
        return { next: state, actions: [], reply: "refused-disconnecting" };
      }
      return {
        write: "save-credential",
        next: { phase: "working", credential: issue() },
        actions: [{ type: "start-capabilities" }],
        reply: "done",
      };
    }
    case "disconnect": {
      if (phase === "disconnecting") return { next: state, actions: [], reply: "join-disconnect" };
      const ticket = issue();
      return {
        next: { phase: "disconnecting", disconnect: ticket },
        actions: [{ type: "stop-capabilities" }, { type: "start-disconnect", ticket }],
        reply: "wait-disconnect",
      };
    }
    case "tick":
    case "rejected": {
      if (phase !== "working") return drop(state);
      if (message.type === "tick" ? !message.due : message.ticket !== state.credential) {
        return drop(state);
      }
      const ticket = issue();
      return {
        next: { ...state, phase: "renewing", renewal: ticket },
        actions: [{ type: "start-renewal", ticket }],
        reply: "done",
      };
    }
    case "renewal-answer": {
      if (phase !== "renewing" || message.ticket !== state.renewal) return drop(state);
      // A renewal answer that cannot be saved is as if none came.
      const noAnswer: MachineState = { phase: "working", credential: state.credential };
      if (message.answer === "unavailable") return { next: noAnswer, actions: [], reply: "done" };
      if (message.answer === "renewed") {
        return {
          write: "save-credential",
          next: { phase: "working", credential: issue() },
          onWriteFailed: noAnswer,
          actions: [{ type: "start-capabilities" }],
          reply: "done",
        };
      }
      return {
        write: "save-broken",
        next: { phase: "broken", credential: state.credential },
        onWriteFailed: noAnswer,
        actions: [{ type: "stop-capabilities" }],
        reply: "done",
      };
    }
    case "rotated": {
      if (
        (phase !== "working" && phase !== "renewing" && phase !== "broken") ||
        message.ticket !== state.credential
      ) {
        return drop(state);
      }
      // Rotation ends a running renewal, whose answer would overwrite the new
      // material, but keeps the credential's ticket: the capability that
      // rotated keeps running on it. A grant broken by a renewal that raced
      // the rotation was wrong: the platform holds the rotated material, so
      // the grant works again and its capabilities start.
      return {
        write: "save-material",
        next: { phase: "working", credential: state.credential },
        actions: phase === "broken" ? [{ type: "start-capabilities" }] : [],
        reply: "done",
      };
    }
    case "disconnect-done": {
      if (phase !== "disconnecting" || message.ticket !== state.disconnect) return drop(state);
      // A delete that fails runs the disconnect again with the same ticket:
      // the kind's operation can be repeated.
      return {
        write: "delete",
        next: state,
        actions: [],
        afterWriteFailed: [{ type: "start-disconnect", ticket: message.ticket }],
        reply: "done",
      };
    }
  }
}

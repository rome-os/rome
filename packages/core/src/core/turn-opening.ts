// What a turn's input opens with beyond what its caller wrote. A Concierge
// turn in a chat on a connection opens with that chat's settings, as a
// dashboard Concierge chat's turns do (concierge/service.ts `turnHeader`),
// whichever way it runs: a platform's message, a task's report, a wake-up.
// The session puts it before what the turn catches up on, never inside the
// message of who wrote the prompt (SendTurnOptions.opening).

/** The opening of a turn in chat `romeSessionId`, or null for none. */
export type TurnOpening = (turn: {
  agentName: string;
  romeSessionId: string;
  /** The channel the turn's thread is on; absent for a turn with no thread. */
  channel: string | undefined;
}) => Promise<string | null>;

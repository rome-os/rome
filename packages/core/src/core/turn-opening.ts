// What a turn of a chat on a connection takes from that chat beyond what its
// caller wrote. A Concierge turn there opens with the chat's settings, as a
// dashboard Concierge chat's turns do (concierge/service.ts `turnHeader`), and
// runs the model Rome chose for the chat, whichever way it runs: a platform's
// message, a task's report, a wake-up. The session puts the opening before what
// the turn catches up on, never inside the message of who wrote the prompt
// (SendTurnOptions.opening).
import type { ModelSelectionId } from "../agent/index.js";

/** What a turn takes from its chat. */
export interface TurnSetup {
  /** The header blocks the turn's input opens with, or null for none. */
  opening: string | null;
  /** The model the turn runs; null to run by its agent's tier. */
  model: ModelSelectionId | null;
}

/** The setup of a turn in chat `romeSessionId`, or null to leave the turn as it is. */
export type TurnOpening = (turn: {
  agentName: string;
  romeSessionId: string;
  /** The channel the turn's thread is on; absent for a turn with no thread. */
  channel: string | undefined;
}) => Promise<TurnSetup | null>;

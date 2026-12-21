// Where connections come from: Rome's own, which Connections keeps, and
// others such as the services Composio connects. The Connections routes list
// every source's kinds and hand each kind or account id to the source that
// owns it, so they never name a source.

import type { KindEntry } from "@rome/api-types/connection-kinds";
import type { SetupState } from "../connections/setup/types.js";

export interface ConnectionSource {
  /** Whether a kind or account id is this source's. */
  owns(id: string): boolean;
  /** The source's kinds, each with its accounts. A source reached over the
   *  network answers none when it does not answer in time, so the list goes
   *  on without it. */
  kinds(): Promise<KindEntry[]>;
  /** Starts connecting what an owned id names: its connect flow's first step. */
  start(id: string, request: StartRequest): Promise<StartOutcome>;
  /** Disconnects an owned account. */
  disconnect(id: string): Promise<DisconnectOutcome>;
}

/** Who starts a connect, from where, and whether to start over. */
export interface StartRequest {
  /** Cancel a connect in progress and start a new one. */
  force: boolean;
  /** The Rome Cloud account of the person starting it, when they signed in there. */
  startedBy?: string;
  /** Where the platform's page sends the guardian back to. */
  returnOrigin?: string;
  /** Who starts it, and the chat whose connect card started it, for what Rome
   *  posts there once it is connected. */
  owner: string | null;
  fromChat?: string;
}

/** A connect flow's first step, with the setup to follow when it has one. */
export interface Started {
  status: "started";
  connectionKind?: string;
  /** The setup the flow's later steps are read from, when the source keeps one. */
  cid?: string;
  /** True when the start joined a connect already in progress. */
  reattached?: boolean;
  state: SetupState;
}

/** Why a source did nothing: the id names nothing it can act on (`unknown`),
 *  the request asks for what the id does not offer (`invalid`), it cannot act
 *  now (`conflict`), or the platform failed (`failed`). `error` is for the guardian. */
export interface Refused {
  status: "refused";
  reason: "unknown" | "invalid" | "conflict" | "failed";
  error: string;
}

export type StartOutcome = Started | Refused;
export type DisconnectOutcome = { status: "disconnected"; warning?: string } | Refused;

export const refused = (reason: Refused["reason"], error: string): Refused => ({
  status: "refused",
  reason,
  error,
});

/** The source that owns an id, if any does. */
export const sourceOwning = (
  sources: readonly ConnectionSource[] | undefined,
  id: string,
): ConnectionSource | undefined => sources?.find((source) => source.owns(id));

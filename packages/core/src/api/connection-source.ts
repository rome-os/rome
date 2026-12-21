// Where connections come from: Rome's own, which Connections keeps, and
// others such as the services Composio connects. The Connections routes list
// every source's kinds and hand each kind or account id to the source that
// owns it, so they never name a source.

import type { KindEntry } from "@rome/api-types/connection-kinds";
import type { Context } from "hono";

export interface ConnectionSource {
  /** Whether a kind or account id is this source's. */
  owns(id: string): boolean;
  /** The source's kinds, each with its accounts. A source reached over the
   *  network answers none when it does not answer in time, so the list goes
   *  on without it. */
  kinds(): Promise<KindEntry[]>;
  /** `POST /api/connections/:id/start` for an id the source owns: the
   *  connect flow's first step. */
  start(c: Context, id: string): Promise<Response>;
  /** `DELETE /api/connections/:id` for an id the source owns. */
  disconnect(c: Context, id: string): Promise<Response>;
}

/** The source that owns an id, if any does. */
export const sourceOwning = (
  sources: readonly ConnectionSource[] | undefined,
  id: string,
): ConnectionSource | undefined => sources?.find((source) => source.owns(id));

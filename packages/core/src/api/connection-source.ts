// Connections that Rome lists but Connections does not keep, such as the
// services Composio connects. The Connections routes list a source's kinds
// beside Rome's own and hand it every kind or account id it owns, so they
// never name the source.

import type { KindEntry } from "@rome/api-types/connection-kinds";
import type { Context } from "hono";

export interface ConnectionSource {
  /** Whether a kind or account id is this source's. */
  owns(id: string): boolean;
  /** The source's kinds, each with its accounts. None when the source does
   *  not answer in time, so the list goes on without it. */
  kinds(): Promise<KindEntry[]>;
  /** `POST /api/connections/:id/start` for an id the source owns. */
  start(c: Context, id: string): Promise<Response>;
  /** `DELETE /api/connections/:id` for an id the source owns. */
  disconnect(c: Context, id: string): Promise<Response>;
}

/** The source that owns an id, if any does. */
export const sourceOwning = (
  sources: readonly ConnectionSource[] | undefined,
  id: string,
): ConnectionSource | undefined => sources?.find((source) => source.owns(id));

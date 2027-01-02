import type { WebSocket } from "ws";

export interface LiveSource {
  /** Resolve only after interaction_ready. Refusal or a timed out handshake returns null. */
  open(owner: string): Promise<WebSocket | null>;
}

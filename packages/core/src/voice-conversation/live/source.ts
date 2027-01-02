import type { WebSocket } from "ws";

export interface LiveSource {
  open(owner: string): Promise<WebSocket | null>;
}

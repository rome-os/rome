// Delivers what the agent context tells Rome about each turn to everyone who
// listens: Rome's own listeners, then the apps' lifecycle hooks.

import type { AgentTurnFinishedEvent, AgentTurnStartedEvent } from "@rome-os/app-runtime";
import { createLogger } from "../../logger.js";
import type {
  AgentTurnFailedBeforeStart,
  TurnLifecycle,
  TurnLifecycleListener,
  TurnOrigin,
} from "../domain/turn-lifecycle.js";

const log = createLogger("agent-lifecycle");

/**
 * Rome's own listeners hear each call in the order they listened, and a
 * listener that throws is logged and skipped. A started or ended turn then
 * reaches the app hooks.
 */
export class TurnListeners implements TurnLifecycle {
  private readonly listeners = new Set<TurnLifecycleListener>();

  constructor(
    private readonly appHooks: Required<Pick<TurnLifecycleListener, "started" | "ended">>,
  ) {}

  /** Returns the call that stops listening. */
  listen(listener: TurnLifecycleListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  started(event: AgentTurnStartedEvent, origin: TurnOrigin): void {
    for (const listener of this.listeners) {
      if (!listener.started) continue;
      try {
        listener.started(event, origin);
      } catch (err) {
        log.warn("agent lifecycle started listener threw", {
          error: err instanceof Error ? err.message : String(err),
          sessionId: event.turn.sessionId,
          turnId: event.turn.turnId,
        });
      }
    }
    this.appHooks.started(event, origin);
  }

  ended(event: AgentTurnFinishedEvent, origin: TurnOrigin): void {
    for (const listener of this.listeners) {
      if (!listener.ended) continue;
      try {
        listener.ended(event, origin);
      } catch (err) {
        log.warn("agent lifecycle finished listener threw", {
          error: err instanceof Error ? err.message : String(err),
          sessionId: event.turn.sessionId,
          turnId: event.turn.turnId,
        });
      }
    }
    this.appHooks.ended(event, origin);
  }

  couldNotStart(event: AgentTurnFailedBeforeStart): void {
    for (const listener of this.listeners) {
      if (!listener.couldNotStart) continue;
      try {
        listener.couldNotStart(event);
      } catch (err) {
        log.warn("agent lifecycle failed-before-start listener threw", {
          error: err instanceof Error ? err.message : String(err),
          turnId: event.turn.turnId,
        });
      }
    }
  }
}

import { AsyncLocalStorage } from "node:async_hooks";
import {
  setCurrentActionContextResolver,
  setCurrentActionContextRunner,
  type CurrentActionContextPatch,
} from "@rome-os/app-runtime";
import type { ActionEngine } from "./engine.js";
import type { ActionRunObserver } from "./runtime-events.js";
import type { ThreadContext } from "../../core/types.js";
import { currentSessionActor, type SessionActor } from "../../access/session-actor.js";

export interface ActionExecutionStore {
  actionName?: string;
  executionId: string;
  rootExecutionId: string;
  parentExecutionId?: string;
  parentActionName?: string;
  initiator: string;
  /** Authenticated session identity accountable for this chain. Inherited from
   * root to every nested/detached hop, unlike `callerAppId`. */
  actor?: SessionActor;
  /** The app that directly invoked this action via its app-context `runAction`
   * (per-hop, never inherited). Undefined for agent / user / system calls. */
  callerAppId?: string;
  engine?: ActionEngine;
  channelContext?: ThreadContext;
  sharedContext?: Record<string, unknown>;
  sessionId?: string;
  turnId?: string;
  agentName?: string;
  channelThreadKey?: string;
  runtimeObserver?: ActionRunObserver;
}

export const actionExecutionContext = new AsyncLocalStorage<ActionExecutionStore>();

/** Who the running code acts for: the running action's actor, as the
 *  {@link ActionEngine} resolves it, else the request's. An agent's action
 *  call has no request actor, only the action's. */
export async function actingActor(): Promise<SessionActor | undefined> {
  return actionExecutionContext.getStore()?.actor ?? (await currentSessionActor());
}

setCurrentActionContextResolver(() => {
  const store = actionExecutionContext.getStore();
  if (!store) {
    return undefined;
  }

  return {
    initiator: store.initiator,
    // Apps know no community account: it counts as a member, whom they know
    // as a visitor.
    actorKind: store.actor?.kind === "community" ? "visitor" : store.actor?.kind,
    actionName: store.actionName,
    executionId: store.executionId,
    rootExecutionId: store.rootExecutionId,
    parentExecutionId: store.parentExecutionId,
    parentActionName: store.parentActionName,
    callerAppId: store.callerAppId,
    channelContext: store.channelContext,
    sessionId: store.sessionId,
    turnId: store.turnId,
    agentName: store.agentName,
    channelThreadKey: store.channelThreadKey,
    sharedContext: store.sharedContext,
  };
});

function mergeSharedContext(
  store: ActionExecutionStore,
  patch: CurrentActionContextPatch,
): Record<string, unknown> | undefined {
  if (patch.sharedContext === undefined) {
    return store.sharedContext;
  }

  return {
    ...(store.sharedContext ?? {}),
    ...patch.sharedContext,
  };
}

setCurrentActionContextRunner(async <T>(patch: CurrentActionContextPatch, fn: () => Promise<T>) => {
  const store = actionExecutionContext.getStore();
  if (!store) {
    return await fn();
  }

  return await actionExecutionContext.run(
    {
      ...store,
      sharedContext: mergeSharedContext(store, patch),
    },
    fn,
  );
});

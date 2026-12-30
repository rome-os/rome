// Rome's side of three ports behind a session's Rome tools: the actions an
// agent may call, scheduling a deferred wake, and the session's own tools.
// The agent context assembles the tool groups from them (`createRomeTools`).
// Vocabulary: docs/domains/agents.md#rome-tools.

import type { ThreadContext } from "@rome-os/app-runtime";
import {
  type AgentAction,
  type AgentActions,
  type DeferTool,
  type RomeTool,
  type SessionTools,
  type TurnFacts,
} from "../agent/index.js";
import type { ToolTurn } from "../apps/actions/agent-tool.js";
import type { ActionEngine } from "../apps/actions/engine.js";
import { OLDER_ACTIONS } from "../apps/actions/older-actions.js";
import {
  type Action,
  type ActionRegistry,
  type ActionResult,
  isMissingTool,
  onAccount,
} from "../apps/actions/types.js";
import { validateActionArgs } from "../apps/actions/validate-action-args.js";
import type { WebChatRepository } from "../webchat/repository.js";
import type { EventSources } from "../events/event-sources.js";
import { chatRoutineKeyForToolUse } from "../routines/chat-routine-key.js";
import type { CreateRoutineDeps } from "../routines/create.js";
import { runDefer } from "../routines/defer.js";
import type { ServiceEvents } from "../routines/event-source.js";
import {
  proposeRoutineTools,
  type RoutineActivationGate,
} from "../routines/propose-routine-tool.js";
import type { SessionToolContext, SessionToolsProvider, TaskInputSender } from "./session-tools.js";
import {
  CONNECT_SERVICE_TOOL,
  type ConnectServiceSources,
  connectServiceTools,
  deviceConnect,
} from "./connect-service-tool.js";
import { deviceKinds } from "../device-abilities/connect-card.js";
import type { Device } from "../devices/devices.js";
import { askingDeviceOf } from "../apps/actions/asking-device.js";
import { shareLocationTools } from "./share-location-tool.js";
import { showCardTools } from "./show-card-tool.js";
import { isPerson, withoutSessionActor, type SessionActor } from "../access/session-actor.js";
import { withTaskInputActor } from "../webchat/task-input-actor.js";
import { isLimitedTier, sameActor } from "../agent/index.js";
import {
  HISTORY_ACTION,
  historyReadRefusal,
  LIMITED_TIER_ACTIONS,
} from "../access/tier-actions.js";

export interface RomeToolPortsDeps {
  actionRegistry: ActionRegistry;
  actionEngine: ActionEngine;
  /** Whether a turn is shown action `name`, one its agent may call. When absent,
   *  it always is. */
  offeredTo?: (name: string, turn: ToolTurn) => boolean;
  /** The connected service whose tool action `name` is, as the turn in `thread` reads it. */
  connectedServiceOf?: (
    name: string,
    thread: ThreadContext | undefined,
  ) => AgentAction["connectedService"];
  /** App-declared event sources: an event `defer` subscribes through them.
   *  When absent, an event wait is created without any check. */
  eventSources?: EventSources;
  eventAccountFor?: CreateRoutineDeps["eventAccountFor"];
  /** Which event of a service a routine's trigger means. */
  eventMeant?: ServiceEvents["meant"];
  /** Whose a dashboard chat is, for a wake scheduled in one. */
  webchatRepo?: Pick<WebChatRepository, "getSession">;
  /** The tools Rome adds for an agent. When absent, a session carries none. */
  sessionTools?: SessionToolsProvider;
  /**
   * Whose task chat `chatId` is, or null when it is none, so a check names
   * only a task chat of its own chat's owner. When absent, no check names one.
   */
  taskOwner?: (chatId: string) => Promise<string | null>;
  /** The zone a repeating `defer` of owner `ownerKey` fires in, and whether it
   *  follows the owner's zone. When absent, UTC. */
  repeatZone?: (ownerKey: string | undefined) => Promise<{ tzid: string; floating: boolean }>;
  /** The guardian's devices, whose abilities `connect_service` connects. When absent, none. */
  devices?: {
    /** As its description names them, read on every turn. */
    described: () => Promise<readonly Device[]>;
    /** As they are now, which may take seconds, read by a call. */
    now: () => Promise<readonly Device[]>;
  };
  /** The guardian's language (`en`, `zh-CN`, `zh-TW`), which a device connect card's words follow. */
  guardianLanguage?: () => Promise<string | null>;
  /** Whether a connection of `kind` gives Rome access, working or broken. */
  connected?: (kind: string) => boolean;
  /** How the connections of `kind` stand: `broken` when one is, else `working` when one works, else null. */
  kindState?: (kind: string) => "working" | "broken" | null;
  /** `commit_credit`, for a session whose turns may commit for a team member.
   *  When absent, no session carries it. */
  commitCreditTools?: SessionToolsProvider;
}

export interface RomeToolPorts {
  actions: AgentActions;
  defer: Pick<DeferTool, "schedule">;
  sessionTools: SessionTools;
}

/** Rome's actions, routines and session tools, as the ports a session's Rome tools take. */
export function romeToolPorts(deps: RomeToolPortsDeps): RomeToolPorts {
  const { actionRegistry, actionEngine, eventSources } = deps;

  // A tool callback arrives in whatever async scope the model's process
  // delivers it in, never the request that admitted the turn, so the ambient
  // actor there belongs to someone else or to no one. The turn's own actor,
  // captured at admission, stands instead; a turn no person started acts for
  // no one. The webchat route puts a SessionActor there.
  const asTurnActor = <T>(turn: TurnFacts, fn: (actor: SessionActor | undefined) => T): T =>
    withoutSessionActor(() => fn(turn.actor() as SessionActor | undefined));

  // The registry's `getForAgent` is the single resolution point for what an
  // agent may call: its allow-list, or everything for "*". Both the
  // model-facing catalog and the execution gate derive from it, so they can't
  // disagree. It's consulted per request, so an action installed
  // mid-conversation by `system:app_management` is callable in the same session.
  // An agent of one app's visitors calls that app's own actions instead,
  // less those that need an approval, which a visitor has no way to give.
  const agentActions = (turn: TurnFacts): Action[] =>
    turn.app === undefined
      ? actionRegistry.getForAgent([...turn.actions])
      : actionRegistry.getForAgent(["*"]).filter((action) => {
          const owner = actionRegistry.getMetadata?.(action.config.name);
          return (
            turn.app !== null &&
            owner?.ownerType === "app" &&
            owner.ownerId === turn.app &&
            !action.config.requiresApproval
          );
        });
  // A turn with limited tools calls only its tier's few actions, of those its
  // agent may call (docs/design/access.md). Read per call, as the tier is
  // the running turn's.
  const permittedActions = (turn: TurnFacts): Action[] => {
    const tier = turn.tier();
    if (!isLimitedTier(tier)) return agentActions(turn);
    const limited = LIMITED_TIER_ACTIONS[tier];
    return agentActions(turn).filter((action) => limited.includes(action.config.name));
  };
  const findPermittedAction = (turn: TurnFacts, name: string): Action | undefined => {
    const requestedAction = actionRegistry.get(name);
    if (!requestedAction) throw new Error(`Unknown action: ${name}`);
    const permitted = permittedActions(turn).find(
      (action) => action.config.name === requestedAction.config.name,
    );
    if (permitted || !isMissingTool(requestedAction)) return permitted;
    // No list has it, so the turn's own rules decide who hears why.
    const wouldPermit =
      turn.app === undefined &&
      !isLimitedTier(turn.tier()) &&
      (turn.actions.includes("*") || turn.actions.includes(requestedAction.config.name));
    return wouldPermit ? requestedAction : undefined;
  };

  const canonicalOf = (name: string) => actionRegistry.getCanonicalName?.(name) ?? name;

  const described = async (turn: TurnFacts): Promise<AgentAction[]> => {
    const thread = turn.threadContext();
    const caller = { actor: turn.actor() as SessionActor | undefined, channelContext: thread };
    const offered = await Promise.all(
      permittedActions(turn).map(async (action) => {
        const { name } = action.config;
        if (deps.offeredTo && !deps.offeredTo(name, caller)) return [];
        const connectedService = deps.connectedServiceOf?.(name, thread);
        return [{ ...toAgentAction(action), ...(connectedService ? { connectedService } : {}) }];
      }),
    );
    return offered.flat();
  };

  const actions: AgentActions = {
    list: async (turn) => (await described(turn)).filter(({ name }) => !OLDER_ACTIONS.has(name)),
    find: async (turn, name) => {
      const canonical = canonicalOf(name);
      return (await described(turn)).find((action) => action.name === canonical);
    },
    appOf: (name) => {
      const metadata = actionRegistry.getMetadata?.(name);
      return metadata?.ownerType === "app" ? metadata.ownerId : undefined;
    },
    permits: (turn, name) =>
      permittedActions(turn).some(({ config }) => config.name === canonicalOf(name)),
    run: (turn, name, input, account) =>
      turn.inTurn(() =>
        asTurnActor(turn, async (actor) => {
          // Allow-list check is load-bearing for security: an agent yaml that
          // scopes `actions: [foo]` must not reach anything else in the registry.
          const action = findPermittedAction(turn, name);
          if (!action) throw new Error(`Unknown action: ${name}`);
          if (isLimitedTier(turn.tier()) && action.config.name === HISTORY_ACTION) {
            const refusal = historyReadRefusal(
              input as Record<string, unknown>,
              turn.threadContext(),
            );
            if (refusal) throw new Error(refusal);
          }
          return actionEngine.run(action.config.name, input as Record<string, unknown>, {
            initiator: `agent:${turn.agentName}`,
            account,
            ...(actor ? { actor } : {}),
            channelContext: turn.threadContext(),
            sharedContext: turn.sharedContext(),
            sessionId: turn.sessionId,
            agentName: turn.agentName,
            channelThreadKey: turn.continuityKey,
            turnId: turn.turnId(),
          });
        }),
      ),
  };

  // Actions `defer` runs on the agent's behalf are attributed to its turn.
  const agentRunContext = (turn: TurnFacts) => ({
    initiator: `agent:${turn.agentName}`,
    channelContext: turn.threadContext(),
    ...(turn.actor() ? { actor: turn.actor() as SessionActor } : {}),
    sessionId: turn.sessionId,
    agentName: turn.agentName,
    channelThreadKey: turn.continuityKey,
    turnId: turn.turnId(),
  });

  // `defer` creates its one-off through `system:create_routine` directly, not through
  // the agent's action allow-list: `defer` is a built-in.
  const defer: Pick<DeferTool, "schedule"> = {
    schedule: (turn, wakeUp) =>
      turn.inTurn(() =>
        asTurnActor(turn, async () => {
          const ownerKey = await dashboardChatOwner(deps.webchatRepo, turn.threadContext());
          // A check names only a task chat of the owner whose dashboard chat
          // schedules it. A chat on a connection is every member's, as its
          // task list is, so a check there names any task chat.
          const taskChatId = wakeUp.kind === "repeat" ? undefined : wakeUp.chatId;
          if (taskChatId) {
            const owner = (await deps.taskOwner?.(taskChatId)) ?? null;
            if (owner === null || (ownerKey !== undefined && owner !== ownerKey)) {
              throw new Error(`No task chat ${taskChatId}. Use chat_list to find it.`);
            }
          }
          return runDefer(wakeUp, {
            context: {
              agentName: turn.agentName,
              sessionId: turn.sessionId,
              channelContext: turn.threadContext(),
              ownerKey,
              turnId: turn.turnId(),
              scheduledAt: new Date(),
            },
            ...(deps.repeatZone ? { zoneOf: deps.repeatZone } : {}),
            createRoutine: async (createArgs) => {
              const result = await actionEngine.run(
                "system:create_routine",
                createArgs,
                agentRunContext(turn),
              );
              if (result.status === "error") throw new Error(result.error);
              if (result.status !== "ok") {
                throw new Error(`create_routine returned ${result.status}`);
              }
              return result.data;
            },
            prepareEventWait: eventSources
              ? (eventName, filter, account) =>
                  eventSources.prepareWait(
                    eventName,
                    filter,
                    (name, args) => actionEngine.run(name, args, agentRunContext(turn)),
                    account,
                  )
              : undefined,
          });
        }),
      ),
  };

  // `propose_routine` auto-enables only a routine the agent could already
  // create with `system:create_routine` itself (the same check, non-throwing), with
  // args that fit the target action's schema.
  const routineActivation = (turn: TurnFacts): RoutineActivationGate => ({
    canCallAction: (name) => {
      if (!actionRegistry.get(name)) return "unknown";
      return findPermittedAction(turn, name) ? "permitted" : "denied";
    },
    validateArgs: (actionName, args, account) => {
      const action = actionRegistry.get(actionName);
      if (!action) return null;
      const { inputSchema, refused } = onAccount(action, account);
      return refused ?? validateActionArgs(action.config.name, args, inputSchema);
    },
    accountToName: (actionName, args, account) =>
      actionRegistry.accountToName?.(actionName, args, account) ?? null,
    eventError: (trigger) => {
      const event = deps.eventMeant?.(trigger);
      if (event && "error" in event) return event.error;
      return deps.eventAccountFor?.(trigger.eventName, trigger.account).error ?? null;
    },
    // The live turn's id is the one the webchat drain sees on its handle.
    routineKeyFor: (toolUseId) => {
      const turnId = turn.turnId();
      return turnId ? chatRoutineKeyForToolUse(turnId, toolUseId) : undefined;
    },
  });

  const sessionTools: SessionTools = {
    async forTurn(turn, hasSpeaker) {
      // What `connect_service` reads, the Concierge's own included.
      const connectSources: ConnectServiceSources = {
        devices: deps.devices?.now,
        askingDeviceId: () => askingDeviceOf(turn.threadContext()),
        language: deps.guardianLanguage,
        connected: deps.connected,
        kindState: deps.kindState,
      };
      const describedKinds = deviceKinds((await deps.devices?.described()) ?? []);
      // A turn with no speaker is a fork's, which serves its source's session
      // tools and runs only its own `propose_routine` (`forkSessionTools`).
      const context: SessionToolContext | undefined = hasSpeaker
        ? {
            agentName: turn.agentName,
            channelThreadKey: turn.continuityKey,
            sessionId: turn.sessionId,
            isSubagent: turn.isSubagent,
            widgets: turn.widgets,
            getTurnId: turn.turnId,
            getTurnSharedContext: () => turn.turnSharedContext?.(),
            getThreadContext: turn.threadContext,
            getTurnPushLevel: turn.pushLevel,
            getTurnReportedTask: turn.reportedTask,
            getTurnActor: () => turn.actor() as SessionActor | undefined,
            getTurnTier: turn.tier,
            connectDevice: deviceConnect(describedKinds, connectSources, turn.widgets === "card"),
            connectDeviceKinds: describedKinds,
            captureTaskInput: () => {
              if (turn.live?.() === false) throw new Error("Task input source is not live");
              const thread = turn.threadContext();
              const turnId = turn.turnId();
              const admitted = turn.actor() as SessionActor | undefined;
              const actor = admitted ? Object.freeze({ ...admitted }) : undefined;
              const sourceChatId = thread?.threadId;
              const channel = thread?.channel;
              const threadType = thread?.threadType;
              const sameSource = () => {
                const live = turn.threadContext();
                return (
                  turn.turnId() === turnId &&
                  sameActor(turn.actor(), actor) &&
                  live?.channel === channel &&
                  live?.threadType === threadType &&
                  live?.threadId === sourceChatId
                );
              };
              const sourceCurrent =
                turn.captureTaskInputLiveness?.() ?? (() => turn.live?.() === true && sameSource());
              const source =
                turn.live?.() === true &&
                actor &&
                isPerson(actor) &&
                turn.agentName === "core:concierge" &&
                !turn.isSubagent &&
                turnId &&
                channel === "webchat" &&
                threadType === "private" &&
                sourceChatId
                  ? {
                      agentName: turn.agentName,
                      chatId: sourceChatId,
                      turnId,
                      actor,
                      isCurrent: sourceCurrent,
                    }
                  : undefined;
              const sender: TaskInputSender = async (chatId, body, send) =>
                turn.inTurn(() => {
                  if (source && !source.isCurrent()) {
                    throw new Error("Task input source changed before delivery; it was not sent");
                  }
                  return withoutSessionActor(() => withTaskInputActor(source, chatId, body, send));
                });
              return Object.assign(sender, { isCurrent: () => !source || source.isCurrent() });
            },
          }
        : undefined;
      const provided = context ? ((await deps.sessionTools?.(context)) ?? []) : [];
      const commitCredit = context ? ((await deps.commitCreditTools?.(context)) ?? []) : [];
      return [
        ...provided,
        ...commitCredit,
        // With no speaker the handler refuses, since nothing would mount its card.
        ...proposeRoutineTools({
          widgets: turn.widgets,
          hasSpeaker,
          gate: routineActivation(turn),
          runAction: (name: string, input: unknown): Promise<ActionResult> =>
            actions.run(turn, name, input),
        }),
        // A session whose own tools carry `connect_service` (the
        // Concierge's, which shows its own card and reaches device kinds
        // through `connectDevice`) keeps that one, so there is one tool.
        ...(provided.some((tool) => tool.name === CONNECT_SERVICE_TOOL)
          ? []
          : connectServiceTools({
              widgets: turn.widgets,
              hasSpeaker,
              describedKinds,
              ...connectSources,
            })),
        ...shareLocationTools({
          turn,
          widgets: turn.widgets,
          hasSpeaker,
        }),
        // A session whose own tools already show an agent card (the
        // Concierge's `show_card`) keeps that one.
        ...(provided.some((tool) => tool.name === "show_card")
          ? []
          : showCardTools({ widgets: turn.widgets, hasSpeaker })),
      ];
    },
  };

  return { actions, defer, sessionTools };
}

function toAgentAction(a: Action): AgentAction {
  return {
    name: a.config.name,
    description: a.config.description,
    type: a.config.type,
    complexity: a.config.complexity,
    speed: a.config.speed,
    reliability: a.config.reliability,
    sideEffects: a.config.sideEffects,
    requiresApproval: !!a.config.requiresApproval,
    cancellable: !!a.config.cancellable,
    inputSchema: a.inputSchema!,
  };
}

/** Whose a dashboard chat is, for work scheduled in it; undefined for any other thread. */
async function dashboardChatOwner(
  webchatRepo: Pick<WebChatRepository, "getSession"> | undefined,
  thread: ThreadContext | undefined,
): Promise<string | undefined> {
  if (thread?.channel !== "webchat" || !thread.threadId || !webchatRepo) return undefined;
  const chat = await webchatRepo.getSession(thread.threadId);
  return chat ? (chat.ownerKey ?? "guardian") : undefined;
}

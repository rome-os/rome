// Long-lived, serialized agent sessions. Session model: docs/concepts/sessions.md.

import { mkdir, stat } from "node:fs/promises";
import { Mutex } from "async-mutex";
import {
  AgentInputQueue,
  type AgentInputReceipt,
  SUPERSEDED_INTERRUPT_REASON,
  type SubmitOptions,
} from "./agent-input-queue.js";
import { afterLanding, isQueueInput } from "../domain/input-queue.js";
import { v4 as uuidv4, v7 as uuidv7 } from "uuid";
import {
  requireAgent,
  type Agent,
  type AgentCatalog,
  type AgentDefinition,
} from "../domain/agent-definition.js";
import { storeForkParent } from "../domain/session-parent.js";
import { turnStatus, type TurnEnding } from "../domain/turn-end.js";
import { createTurn, type Turn, type TurnWriter } from "../domain/turn.js";
import {
  endedTurn,
  type AgentTurnFailedBeforeStart,
  type TurnLifecycle,
  type TurnOrigin,
} from "../domain/turn-lifecycle.js";
import type { TurnMiddleware } from "../domain/turn-middleware.js";
import { shapedResult, type AnswerShape, type ReadAnswerShape } from "../domain/answer-shape.js";
import { type TurnAttribution, type TurnUsageReporting } from "../domain/turn-usage-reporting.js";
import { type SessionSettings, restoresSavedSelection } from "../domain/session-settings.js";
import { evaluateProviderSessionReset } from "../domain/session-reset.js";
import { setupChanged, setupFingerprint } from "../domain/session-setup.js";
import { ROME_TOOL_GROUPS } from "../domain/rome-tools.js";
import { type AgentFolders, projectPath } from "../domain/agent-folders.js";
import { CATCH_UP_LIMIT, catchUpPrompt } from "../domain/catch-up.js";
import {
  handoffSections,
  HANDOFF_RECENT_TOKENS,
  recentWithin,
  LIGHT_HANDOFF,
  RECENT_HANDOFF,
  lightHandoffCap,
  type RenewalHandoffs,
  replayTokens,
} from "../domain/session-handoff.js";
import { writeRenewalHandoff } from "./session-handoff.js";
import type { PromptFacts } from "../domain/prompt-facts.js";
import { type AgentLog } from "../domain/agent-log.js";
import { type DeferTool } from "./ask-user-tools.js";
import {
  ROUTINE_PROPOSAL_TOOL,
  type SessionTools,
  forkSessionTools,
} from "../domain/session-tools.js";
import { type ForkOpening, type ForkRequest, keepsFork, openFork } from "../domain/fork.js";
import {
  type TurnFacts,
  type PushLevel,
  type TurnActor,
  type TurnActsEvent,
  sameActor,
} from "../domain/turn-facts.js";
import {
  isLimitedTier,
  memoryTurnTiers,
  sameTools,
  tierOf,
  turnTierBlock,
  type TierSource,
  type TurnTier,
  type TurnTierRecords,
} from "../domain/turn-tier.js";
import { limitedBuiltinRefusal } from "./limited-builtins.js";
import {
  NO_ROME_TOOLS,
  type RomeTool,
  type RomeToolDefinition,
  type RomeTools,
  type ModelToolCallContext,
} from "../domain/rome-tools.js";
import { Session, type SessionKind } from "../domain/session.js";
import {
  type ModelSessionEvent,
  type ModelContextCompactedEvent,
  type ModelTurnStartedEvent,
  type ModelPosition,
  type ModelProvider,
  type ThreadStart,
  type McpServerConfig,
  type ModelSession,
  type ModelSessionParams,
  type BuiltinToolGate,
  type ModelReasoningEffort,
  type ProviderId,
} from "../domain/model-port.js";
import { type SessionRepository } from "../domain/session-repository.js";
import { type Skill, type SkillCatalog } from "../domain/skill.js";
import { type SystemPrompts } from "./system-prompts.js";
import {
  buildContinuationBlock,
  buildDeviceFolderBlock,
  buildThreadContextBlock,
  FETCH_CHANNEL_HISTORY_ACTION,
  type SentHeaders,
  withoutRepeatedHeaders,
} from "../domain/prompt.js";
import { type AgentPolicy, resolveAgentPolicy } from "../domain/agent-policy.js";
import { createRomeTools } from "./rome-tools.js";
import { appSkills } from "./skill-tools.js";
import { showsWidgets, widgetDrawingFor, type WidgetDrawing } from "../domain/widget-drawing.js";
import { type AgentAction, type AgentActions } from "../domain/agent-action.js";
import { type WakeUp } from "../domain/defer.js";
import { subagentToolName, type Subagent, type Subagents } from "../domain/subagent.js";
import { type ModelTier } from "../domain/model-tier.js";
import type { AccountedProviderId } from "../domain/model-account-report.js";
import { modelResolutionRequest, type ModelResolutionRequest } from "../domain/model-resolution.js";
import {
  toModelResolutionErrorPayload,
  type ModelResolution,
  type ModelResolutionErrorPayload,
  type ModelResolver,
} from "./model-resolver.js";
import { type ModelLoginKind } from "../domain/model-login.js";
import { openCodeCandidate } from "@rome/api-types/models";
import type { ModelSelectionId } from "../domain/model-selection.js";
import { isTerminalEvent, isTransientDelta } from "../domain/turn-events.js";
import {
  buildRequiredTiming,
  createAgentTurnRef,
  type AgentTurnParentRef,
} from "../domain/turn-ref.js";
import type {
  AgentEvent,
  ThreadContext,
  AgentTurnStatus,
  TurnErrorEvent,
  MessageReplyReference,
  TurnResultEvent,
  RomeSessionRef,
  RomeSessionType,
  StreamAgentEvent,
  ProviderSessionResetPolicy,
  SessionRenewal,
} from "@rome-os/app-runtime";
import { createNullModelSession } from "./null-model-session.js";
import type { SessionTracing } from "./session-tracing.js";
import {
  context,
  SpanStatusCode,
  trace,
  type Attributes,
  type Context,
  type Link,
  type Span,
} from "@opentelemetry/api";
import { subagentRequest } from "../domain/subagent.js";
import type {
  SubagentCall,
  SubagentCallKey,
  SubagentCalls,
  SubagentSessions,
} from "./subagent-calls.js";
import { translateTurnSpans, type CapturedEvent } from "./turn-spans.js";
import { createTurnsById, type TurnsById } from "./turns-by-id.js";

export interface AgentSessionKey {
  agentName: string;
  /** e.g. `webchat:<id>`, `telegram:<chatId>`. */
  channelThreadKey: string;
}

/** What an opener states about the session it opens, fixed for the session's life
 *  unless a field says otherwise. */
export interface SessionOpening {
  /**
   * What the session serves: a conversation, or an action. Absent, a session
   * opened with a thread context serves a conversation and any other an
   * action. A subagent's and a fork's session are their own kinds.
   */
  kind?: Extract<SessionKind, "conversation" | "action">;
  workingDir?: string;
  threadContext?: ThreadContext;
  sharedContext?: Record<string, unknown>;
  /**
   * Set by `AgentSessionBridge` for runs that reach the top-level manager over
   * the worker→main RPC — i.e. an action spawning an agent (blocking `system:summon`),
   * which is a nested subagent run by construction. Used only for the
   * `rome.session.acquire` metric's `is_subagent` label; it does NOT change
   * session behavior (login-notice gating, defer, etc. still key off the
   * manager-level `isSubagent`, which is false for the top-level manager).
   */
  isSubagent?: boolean;
  /** Appended to the system prompt at open time. */
  contextSuffix?: string;
  /**
   * Optional exact model selection, used by the WebChat model selector. On a
   * session that is already open, a value replaces its selection from the next
   * turn and null clears it; undefined leaves it as it is.
   */
  selectionId?: ModelSelectionId | null;
  /** Recheck a connection's pick after the reset policy and resume lookup. */
  verifySelection?: () => Promise<void>;
  reasoningEffort?: ModelReasoningEffort;
  /**
   * The reset policy of the chat whose message this acquire answers, which
   * the opener read from Chat settings. Given, a session that is due for a
   * reset under it is replaced before it opens.
   */
  resetPolicy?: ProviderSessionResetPolicy;
  /**
   * The conversation the session opens in shows interactive cards, so its
   * agent may pause on one for a human reply. Fixed for the session's life,
   * since it shapes the cached system prompt. Absent, it shows none.
   */
  drawsCards?: boolean;
  /**
   * A wake-up can be scheduled back into the session's conversation. Absent,
   * it cannot.
   */
  takesWakeUps?: boolean;
  /**
   * The app the conversation is with, when it is an app's chat. An agent
   * whose policy is `appOnly` calls only this app's actions and reads only
   * its skills; any other agent ignores it.
   */
  appId?: string;
  /**
   * Name-value pairs the model session's tools run with; a name given no
   * value is cleared. The session passes them through. Absent, the tools run
   * with Rome's own environment, so every opener states it.
   */
  toolEnv?: Record<string, string | undefined>;
  /** Attributes stamped on the spans of every turn. The session passes them through. */
  spanAttributes?: Attributes;
}

/** What a resume states. It carries no reset policy, since a session named by
 *  id is resumed as it is. */
export type ResumeOpening = Omit<SessionOpening, "resetPolicy">;

/** An open as `Sessions` serves it: what the opener states, and the stored
 *  session it names by id, if any. */
type OpenRequest = SessionOpening & { resumeSessionId?: string; handoffSignal?: AbortSignal };

/** The platform threads a model thread was shown, by the chat id a read of
 *  each takes, each with the id of the last message there it was shown. */
type ThreadsRead = ReadonlyMap<string, number | undefined>;

export interface AgentTurnInput {
  inputId?: string;
  prompt: string;
  /** Absolute local paths of images attached to the turn (providers without image-input support ignore them). */
  images?: string[];
  reasoningEffort?: ModelReasoningEffort;
}

/** A forked turn: what it says, and what the fork asks of its source (see `openFork`). */
export interface ForkedAgentTurnInput extends AgentTurnInput, ForkRequest {
  /** Source route at admission. Null means a Claude or GPT thread. */
  expectedOpenCodeRoute?: string | null;
  /** Optional capability tier override for the forked turn. */
  tier?: ModelTier;
  /** Who the forked turn acts for: the person who asked for the fork. Absent, no one. */
  actor?: TurnActor;
  /** Where the forked turn's tier comes from, as for any turn (SendTurnOptions.tierSource). */
  tierSource?: TierSource;
}

export type AgentSessionStatus = "idle" | "running" | "closed";

/** A turn the session started, with the trace context its spans run in. */
export interface AgentTurnHandle extends Turn {
  /**
   * OTel context carrying the per-turn `agent:*` span. Callers doing
   * post-turn work outside `runOneTurn` can wrap it in
   * `context.with(handle.turnContext, …)` so their spans land on the
   * same trace as the agent run.
   */
  turnContext: Context;
}

/** A message refused before admission must not return through chat history. */
export class ChatRouteChanged extends Error {
  constructor() {
    super("The chat model changed before this input started. Send it again.");
  }
}

/** Refused synchronously, before the platform can record a receipt. */
export class OpenCodeInputRefused extends Error {
  constructor() {
    super("Unsupported OpenCode input");
  }
}

export interface SendTurnOptions {
  /** Stamped by submit. Never steer, combine or re-route a queued OpenCode input. */
  openCodeRoute?: string;
  /** A platform prompt runs outside the input queue and owns its own turn link. */
  onPlatformInput?: (
    turnId: string,
    state: import("@rome-os/app-runtime").AgentInputState | "ended",
    model?: string,
  ) => Promise<void>;
  /** Recovery carries user work even when its system prompt has no message ID. */
  recoveringInput?: true;
  /** Fired only after the recovery has passed admission, never for a synthetic start. */
  onRecoveryStart?: () => void;
  /**
   * OTel span links to attach to the per-turn `agent:*` root span. Used by
   * the webchat HTTP handler to tie a turn back to its originating POST
   * request without making the POST a parent (the POST span ends long
   * before the turn does).
   */
  links?: Link[];
  /** Turn-scoped parent ref used when this turn is launched as a subagent. */
  lifecycleParent?: AgentTurnParentRef;
  threadContext?: ThreadContext;
  sharedContext?: Record<string, unknown>;
  /**
   * The dashboard chat the turn records in, when it is not the one minted
   * under the session's own id. The opener names it with each turn while
   * each turn picks its own chat (ZHA-157); it is the one exception to the
   * agent context asking Chats nothing.
   */
  romeSessionId?: string;
  /** Platform message referenced by the current ordinary reply. */
  replyTo?: MessageReplyReference;
  /** The platform thread the turn's message was said in, by the chat id a
   *  read of it takes, where the session's chat is the thread's conversation.
   *  The session reads the thread's earlier messages once. */
  inThread?: string;
  /** The id of the message `replyTo` names, as Rome holds it where the turn's
   *  session stands, or null when Rome holds none. Read with `promptFacts`
   *  when the turn runs. */
  quotedId?: number | null;
  /** The id of the message the turn answers, as Rome holds it where the turn's
   *  session stands, or null when Rome holds none. Read with `promptFacts`
   *  when the turn runs, so who said it is current then. */
  currentId?: number | null;
  initiatedBy?: "user" | "system";
  /** Pushes the messages said in the turn at this level (RunParams.pushLevel). */
  pushLevel?: PushLevel;
  /**
   * Who the turn acts for, captured when its input was admitted. Every action
   * the turn calls runs as this person, however late its tool callback
   * arrives. Absent, the turn acts for no one.
   */
  actor?: TurnActor;
  /**
   * Where the turn's tier comes from (docs/design/access.md). Absent, it is
   * `actor`: the person who asked, and with no person Rome's own work. A
   * caller where outside text enters names `event`.
   */
  tierSource?: TierSource;
  /** The turn's tier, once settled from `actor` and `tierSource`, or by the
   *  input queue from several inputs. */
  tier?: TurnTier;
  /** The turn holds inputs of more than one person, so it acts for no one of
   *  them; `actor` is then a community account's, or absent. */
  severalPeople?: true;
  /** The Concierge task the turn reports on, which no message of the owner started (TurnFacts.reportedTask). */
  reportedTask?: string;
  /**
   * Header blocks the turn's input opens with, which its opener reads from
   * the chat rather than from anyone's words, such as a chat on a
   * connection's settings (core/turn-opening.ts). They go before what the
   * turn catches up on, never inside the message of who wrote the prompt,
   * and a sticky one the thread already read is left out.
   */
  opening?: string;
  /**
   * The guardian asked for this turn just now, with a message or a card's
   * Retry: it may run to check a usage limit the account could not confirm
   * (ModelResolutionRequest.unconfirmedLimit).
   */
  askedByGuardian?: true;
}

export interface AgentSessionStatusEvent {
  key: AgentSessionKey;
  sessionId: string;
  status: AgentSessionStatus;
  turnId?: string;
}

export type AgentSessionStatusListener = (event: AgentSessionStatusEvent) => void;

export interface AgentSession {
  readonly key: AgentSessionKey;
  readonly sessionId: string;
  readonly status: AgentSessionStatus;
  /** The turn the session is running, until it ends. */
  readonly runningTurn?: Turn;
  /** The provider its model session runs on. */
  readonly providerId?: ProviderId;
  /** The model its model session runs, a failed turn's included. */
  readonly runningModel?: string;
  /**
   * Submits an input, by default `next`. The receipt says where it landed and
   * resolves with the turn it lands in once that turn has started. An `after`
   * input starts a turn of its own behind the running one, so its turn is
   * there when `submit` returns.
   */
  submit(input: AgentTurnInput, options?: SubmitOptions): AgentInputReceipt;
  selectModel(selectionId: ModelSelectionId | null): void;
  /**
   * Clears the selection and forgets the session model pin, saved, so the
   * next turn, live or after a cold resume, resolves its model as a new
   * session's first turn would. A turn running now does not pin its model.
   */
  forgetModel?(only?: "opencode"): Promise<void>;
  /**
   * The next turn runs `selectionId`, and the turn after it resolves as
   * before: a model overload swap lasts one turn.
   */
  selectModelForOneTurn?(selectionId: ModelSelectionId): void;
  /**
   * Whether a fork can branch from `position`. It cannot once the session's
   * thread was replaced, or once the model its next turn resolves to is on
   * another provider: the position is on a thread the session no longer runs.
   * Rejects when model resolution fails (for example, no provider can serve the next turn).
   */
  canForkAt?(position: { provider: string; modelThreadId: string }): Promise<boolean>;
  fork(input: ForkedAgentTurnInput): AsyncIterable<StreamAgentEvent>;
  onStatusChange(listener: AgentSessionStatusListener): () => void;
  /** Stops the session's running turn, if it has one, and the subagent calls it waits on. */
  stop(reason?: string): Promise<void>;
  /**
   * Lets go of the session an `open` or `resume` handed out, when the caller
   * submits no turn after all, as on an error before its submit. `submit`
   * lets go of it itself. docs/concepts/sessions.md#session-in-use
   */
  release(): void;
  close(reason: "idle" | "shutdown" | "error" | "user"): Promise<void>;
}

/** A stored session to reopen by its id, which may have no continuity key of its own to open by. */
export interface SessionById {
  id: string;
  agent: string;
}

export interface Sessions {
  /** The open session for this continuity key and agent, opening it when none is open. */
  open(continuityKey: AgentSessionKey, opening?: SessionOpening): Promise<AgentSession>;
  /**
   * The stored session with this id, reopened when it is not open. Fails when
   * no stored session has the id or the session cannot be resumed.
   */
  resume(session: SessionById, opening?: ResumeOpening): Promise<AgentSession>;
  /** The open session for this continuity key and agent. Never opens one. */
  find(continuityKey: AgentSessionKey): AgentSession | undefined;
  /**
   * Working directory of the open session with this runtime id, searching this
   * manager's sessions and the subagent sessions they own. Undefined when no
   * open session has the id. Never opens a session.
   */
  findWorkingDirBySessionId(sessionId: string): string | undefined;
  /**
   * The turn with this id, started by one of this manager's sessions or by a
   * subagent or forked session they opened. Found from its start until 30 s
   * after it ends.
   */
  turn(id: string): Turn | undefined;
  shutdown(): Promise<void>;
}

/** The turn tiers a manager no database backs keeps, as tests build one. */
const MEMORY_TURN_TIERS = memoryTurnTiers();

interface ManagerDeps {
  agentLoader: AgentCatalog;
  sessionRepository: SessionRepository;
  systemPrompts: SystemPrompts;
  modelResolver: ModelResolver;
  /** The actions each agent may call, run for the turn that calls them. */
  actions: AgentActions;
  /** Schedules a deferred wake back into a turn's thread. */
  defer: Pick<DeferTool, "schedule">;
  /** Where each session's own tools come from. */
  sessionTools: SessionTools;
  /** The MCP servers found on the network, served to an agent whose
   *  definition asks for network discovery. */
  networkMcpServers: () => Record<string, McpServerConfig>;
  skillCatalog: SkillCatalog;
  turnLifecycle: TurnLifecycle;
  /** Reads the answer shape an agent declares in its `outputSchema`. */
  readAnswerShape: ReadAnswerShape;
  /** What was said where each session stands that it has not seen, which a
   *  wake's catch-up reads and marks. Absent, a channel session catches up on
   *  nothing. */
  promptFacts?: PromptFacts;
  /** Answers the subagent calls a turn makes. */
  subagentCalls?: SubagentCalls;
  /** Where a calling session's subagent sessions open: its session manager,
   *  under its stored parent link, with its tools' environment and span
   *  attributes. */
  subagentSessions?: (
    manager: Sessions,
    parentLink: string,
    inherited: Pick<SessionOpening, "toolEnv" | "spanAttributes">,
  ) => SubagentSessions;
  /** The middleware apps put around a turn's reply. Absent, the model replies directly. */
  turnMiddleware?: TurnMiddleware;
  /**
   * Told who each turn of a session acts for, with the session's tools'
   * environment, before the model hears the turn, and again when another
   * person's input joins it. A subagent's turns, which act for their caller's,
   * are not told. Absent, no one is told.
   */
  turnActs?: (event: TurnActsEvent) => Promise<void>;
  /**
   * The environment an exact fork's tools run with: its source's, with what
   * a fork changes because it acts for its own person. Absent, the source's.
   * A failure fails the fork.
   */
  forkToolEnv?: (input: {
    toolEnv: Readonly<Record<string, string | undefined>>;
    forkSessionId: string;
    actor?: TurnActor;
  }) => Promise<Record<string, string | undefined>>;
  /** What each chat set for its sessions. Absent, no saved model or effort is restored. */
  sessionSettings?: SessionSettings;
  /**
   * What the conversation a session serves adds to its context: text for the
   * end of its system prompt, or null. Every open and resume of a
   * conversation session asks, so a cold continuation holds it too. Absent,
   * nothing is added.
   */
  chatInstructions?: (thread: ThreadContext | undefined) => Promise<string | null>;
  /** The name of Rome's account behind a connection, as a mention of it shows
   *  in a message, or null when the connection reports none. Absent, the
   *  thread context names no account. */
  ownAccountName?: (connectionId: string) => Promise<string | null>;
  /** The platform the chat a channel opened is on, such as `slack` or
   *  `dashboard`. Absent, the thread context names no platform. */
  platformOfChannel?: (channel: string) => string | null;
  /** Where agents work: the default working directory and the projects folder. */
  folders: AgentFolders;
  /** Where the session logs. */
  log: AgentLog;
  /**
   * Whether something outside the session waits to resume it by its id in
   * the middle of a turn, such as an approval still pending or running. A
   * session held this way is not replaced, whatever its reset says, until
   * the hold ends. Absent, nothing holds a session.
   */
  heldMidTurn?: (sessionId: string) => Promise<boolean>;
  /**
   * The header blocks an input may open with, by element name, that a thread
   * reads only when they changed since its last input. Absent, every input
   * keeps its headers.
   */
  stickyHeaders?: readonly string[];
  /**
   * Header blocks a conversation turn of `agentName` opens with, before what
   * its chat opens with, such as the services Rome is connected to. Read on
   * every such turn that is not a subagent's, and again, with `steered`, as an
   * input goes into one that runs. A `limited` turn, a community account's or
   * an outside event's, may not read what Rome is connected to. Absent or
   * null, none.
   */
  turnHeaders?: (turn: {
    agentName: string;
    romeSessionId: string;
    steered: boolean;
    limited: boolean;
  }) => Promise<string | null>;
  /**
   * Writes a renewal's handoff when the retired session cannot, says the chat
   * is tidying up while one is written, and reads what the successor's first
   * turn shows beside it. Absent, no renewal writes a handoff.
   */
  handoffs?: RenewalHandoffs;
  /**
   * Whether every chat runs on Rome credits now, an instance-wide choice.
   * Read at open and before each turn. Absent, none does.
   */
  onRomeCredits?: () => boolean;
  /**
   * The folder the files people send in a chat are saved in, which a turn
   * with limited tools may still read (docs/design/access.md). Absent,
   * such a turn reads no file.
   */
  chatAttachmentDir?: (thread: ThreadContext | undefined) => string | undefined;
  /**
   * The tier each turn ran at, which a retry or a reminder reads for the turn
   * it carries on (docs/design/access.md). Absent, they are kept in memory.
   */
  turnTiers?: TurnTierRecords;
  /**
   * The provider a session is held on, by its channelThreadKey: the guardian
   * changed the default without moving existing chats, or kept one chat on a
   * card. A subagent's or a fork's key is read through its root. Read at open
   * and before each turn. Absent, or undefined, the session follows the default.
   */
  heldProvider?: (channelThreadKey: string) => AccountedProviderId | undefined;
  /** Hears how sessions are served and how every turn goes, forked turns included. */
  turnUsage: TurnUsageReporting;
  /** Stamps the session id on the spans a session starts and binds it for logs. */
  sessionTracing: SessionTracing;
}

interface ManagerOptions {
  /** When true, sessions stay alive across turns (Phase 4). Default false. */
  keepAliveAcrossTurns?: boolean;
  /** Idle TTL for kept-alive sessions (defaults to 30 minutes). */
  idleTtlMs?: number;
  /**
   * True for managers that hand out subagent sessions (created via
   * `AgentSessionImpl.childManager`). Subagent runs block the parent turn and
   * only the main agent receives the next user turn, so subagents must not
   * expose tools that pause for a human reply (e.g. `propose_routine`, or an
   * action that renders an inline component).
   */
  isSubagent?: boolean;
  /** The turns of the manager that opened this one, so one lookup finds both. */
  turns?: TurnsById;
  /**
   * How long a chat must be quiet before a context handoff that a message
   * dropped is written again. Defaults to a minute.
   */
  contextRetryQuietMs?: number;
}

/** How long a context renewal waits for the ending turn's own cleanup. */
const CONTEXT_RENEWAL_SETTLE_MS = 5_000;

/**
 * How long a chat must be quiet before a dropped context handoff is written
 * again. Each attempt is a full-context model call that a message throws
 * away, so a chat in a back-and-forth does not pay for one per exchange.
 */
const CONTEXT_RETRY_QUIET_MS = 60_000;

/** Resolves after `ms`, or as soon as `signal` aborts. */
function quietFor(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

async function waitUntilQuiescent(session: AgentSessionImpl, timeoutMs?: number): Promise<void> {
  if (session.status === "closed" || session.isQuiescentForRotation) return;
  await new Promise<void>((resolve) => {
    let unsubscribe = () => {};
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            unsubscribe();
            resolve();
          }, timeoutMs);
    const done = () => {
      if (session.status !== "closed" && !session.isQuiescentForRotation) return;
      if (timer) clearTimeout(timer);
      unsubscribe();
      resolve();
    };
    unsubscribe = session.onStatusChange(done);
    done();
  });
}

export function createSessions(
  deps: ManagerDeps,
  options: ManagerOptions = {},
): Sessions & {
  pickModel(key: AgentSessionKey, selection: ModelSelectionId | null): void;
} {
  const { log } = deps;
  const sessions = new Map<string, AgentSessionImpl>();
  // Picks apply throughout acquisition, including waits before the cold-open lock.
  const openingPicks = new Map<string, Set<(id: ModelSelectionId | null) => void>>();
  const acquireLocks = new Map<string, Promise<AgentSessionImpl>>();
  const keepAlive = options.keepAliveAcrossTurns === true;
  const idleTtlMs = options.idleTtlMs ?? 30 * 60 * 1000;
  const isSubagent = options.isSubagent === true;
  const turns = options.turns ?? createTurnsById();

  const keyOf = (k: AgentSessionKey) => `${k.agentName}::${k.channelThreadKey}`;
  const canonicalizeKey = (key: AgentSessionKey): AgentSessionKey => ({
    ...key,
    agentName: requireAgent(deps.agentLoader, key.agentName).name,
  });

  let sweeperTimer: ReturnType<typeof setInterval> | null = null;
  let shutDown = false;
  if (keepAlive) {
    sweeperTimer =
      setInterval(
        () => {
          const cutoff = Date.now() - idleTtlMs;
          for (const session of [...sessions.values()]) {
            // A session writing its handoff for a full context stays open:
            // its renewal closes it.
            if (contextHandoffs.get(keyOf(session.key))?.session === session) continue;
            if (session.isQuiescentForRotation && session.lastActiveAt < cutoff) {
              void session.close("idle").catch(() => {
                // best-effort sweeper
              });
            }
          }
        },
        Math.min(60_000, idleTtlMs),
      ).unref?.() ?? null;
  }

  // What each closed session's thread had read of the sticky headers, so a
  // reopen that resumes the thread does not send them again. In memory: a
  // restart sends them once more.
  const sentHeaders = new Map<string, SentHeaders>();
  // Likewise the platform threads each closed session's thread was shown, so
  // a reopen that resumes it reads a thread only from the last message shown.
  const threadsRead = new Map<string, ThreadsRead>();
  // The closed sessions whose thread still owes a device folder's rules file
  // a compaction dropped, so a reopen that resumes it sends the file again.
  const deviceRulesOwed = new Set<string>();
  const writtenHandoffs = new Map<string, string>();
  const onSessionClosed = (sess: AgentSessionImpl) => {
    const k = keyOf(sess.key);
    // A late close must not evict a newer live session under the same key.
    if (sessions.get(k) !== sess) return;
    sessions.delete(k);
    if (sess.owesDeviceRules) {
      if (deviceRulesOwed.size >= 1_000) deviceRulesOwed.clear();
      deviceRulesOwed.add(sess.sessionId);
    } else deviceRulesOwed.delete(sess.sessionId);
    if (sess.readThreads.size === 0) threadsRead.delete(sess.sessionId);
    else {
      if (threadsRead.size >= 1_000) threadsRead.clear();
      threadsRead.set(sess.sessionId, sess.readThreads);
    }
    // A thread that read none, such as one just compacted, must send them all
    // on its reopen, so an earlier snapshot of the same session goes too.
    if (sess.readHeaders.size === 0) {
      sentHeaders.delete(sess.sessionId);
      return;
    }
    if (sentHeaders.size >= 1_000) sentHeaders.clear();
    sentHeaders.set(sess.sessionId, sess.readHeaders);
  };

  // A renewal for a full context (docs/concepts/sessions.md#handoff), by key.
  // While its handoff is written the session stays live, and a message that
  // comes meanwhile goes to it at once and drops the handoff as stale: the
  // turn's end, still past the limit, writes it again. Only a session past
  // the hard limit makes that message wait. Once a handoff is written with
  // no turn since, the session is closed and its successor stored; an open of
  // the same key waits for that commit, and opens the successor.
  const contextHandoffs = new Map<
    string,
    {
      session: AgentSessionImpl;
      abort: AbortController;
      /** Ends the quiet wait before a retry, for a message that waits for it. */
      hurry: AbortController;
      done: Promise<void>;
    }
  >();
  const contextRenewals = new Map<string, Promise<void>>();
  // Sessions whose context handoff a message dropped: the next one waits for
  // the chat to be quiet a while.
  const droppedHandoffs = new WeakSet<AgentSessionImpl>();
  const retryQuietMs = options.contextRetryQuietMs ?? CONTEXT_RETRY_QUIET_MS;
  const onContextFull = (sess: AgentSessionImpl) => {
    const k = keyOf(sess.key);
    const handoffs = deps.handoffs;
    // A handoff dropped as stale may still be winding down: this one replaces it.
    const writing = contextHandoffs.get(k);
    if (!handoffs || (writing && !writing.abort.signal.aborted) || contextRenewals.has(k)) return;
    if (shutDown) return;
    const abort = new AbortController();
    const hurry = new AbortController();
    abort.signal.addEventListener("abort", () => hurry.abort(), { once: true });
    const stillCurrent = () =>
      !abort.signal.aborted &&
      sessions.get(k) === sess &&
      !sess.closing &&
      sess.status !== "closed";
    const done = (async () => {
      try {
        // Only the ending turn's own cleanup is waited for. A session still in
        // use after it (a caller, a queued input, an approval) is left alone,
        // and the next turn end past the limit tries again.
        await waitUntilQuiescent(sess, CONTEXT_RENEWAL_SETTLE_MS);
        if (!stillCurrent() || !sess.isQuiescentForRotation) return;
        // A message dropped the last one: wait until the chat is quiet, and a
        // message meanwhile drops this wait, at no model call's cost.
        if (droppedHandoffs.has(sess)) await quietFor(retryQuietMs, hurry.signal);
        if (!stillCurrent() || !sess.isQuiescentForRotation) return;
        if (await deps.heldMidTurn?.(sess.sessionId)) return;
        if (!stillCurrent()) return;
        // OpenCode renews from the transcript, without an extra model request.
        const transcriptOnly = sess.providerId === "opencode";
        const handoff = transcriptOnly
          ? null
          : await sess.writeContextHandoff(handoffs, abort.signal);
        if ((!handoff && !transcriptOnly) || !stillCurrent()) return;
        if (await deps.heldMidTurn?.(sess.sessionId)) return;
        // Nothing awaits between this check and the close, so no caller gets
        // the session in between.
        if (!stillCurrent() || !sess.isQuiescentForRotation) return;
        const commit = (async () => {
          await sess.close("idle");
          await storeContextSuccessor(deps, sess, handoff);
        })();
        contextRenewals.set(k, commit);
        try {
          await commit;
        } finally {
          contextRenewals.delete(k);
        }
      } catch (err) {
        log.warn("provider_session.context_renewal_failed", {
          agentName: sess.key.agentName,
          sessionId: sess.sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        if (contextHandoffs.get(k)?.abort === abort) contextHandoffs.delete(k);
      }
    })();
    contextHandoffs.set(k, { session: sess, abort, hurry, done });
  };

  /**
   * An open meets a renewal for a full context. While its handoff is written,
   * the live session answers, and the handoff is dropped, unless its context
   * is past the hard limit: then the open waits for the renewal, under the
   * chat's tidying activity. An open during the commit waits for it.
   */
  const meetContextRenewal = async (k: string): Promise<void> => {
    const writing = contextHandoffs.get(k);
    if (writing) {
      const hard = deps.handoffs?.hardContextLimitTokens;
      const used = writing.session.contextTokens;
      if (deps.handoffs && hard !== undefined && used !== undefined && used >= hard) {
        writing.hurry.abort();
        await deps.handoffs.tidying(writing.session.chatId, () => writing.done);
      } else {
        writing.abort.abort();
        droppedHandoffs.add(writing.session);
        log.info("session_handoff.dropped", {
          agentName: writing.session.key.agentName,
          sessionId: writing.session.sessionId,
          contextTokens: used,
        });
      }
    }
    // A renewal that failed leaves the session current: this open finds it.
    const renewal = contextRenewals.get(k);
    if (renewal) await renewal.catch(() => undefined);
  };

  const acquireInner = async (
    key: AgentSessionKey,
    span: Span,
    init?: OpenRequest,
  ): Promise<AgentSessionImpl> => {
    const k = keyOf(key);
    await meetContextRenewal(k);
    // `reopen` distinguishes a cold open (no live session for this key — the
    // summon case, where a fresh random channelThreadKey never hits the cache)
    // from a reopen (a live session existed but was torn down for TTL/auth). The
    // `rome.session.acquire` counter exposes the reuse hit-rate that the 15s
    // keep-alive is supposed to buy but summon defeats by not passing a stable key.
    let reopen = false;
    // Prefer the per-call marker (the summon call-site threads `isSubagent`
    // through the RPC init) over the manager-wide default: the top-level
    // manager that serves blocking summons is created with `isSubagent=false`,
    // so labelling off the manager alone would mislabel every summon open.
    const isSubagentForMetric = init?.isSubagent ?? isSubagent;
    const recordAcquire = (outcome: "reuse" | "cold" | "reopen" | "coalesced") => {
      span.setAttribute("outcome", outcome);
      deps.turnUsage.sessionServed(outcome, {
        agentName: key.agentName,
        isSubagent: isSubagentForMetric,
      });
    };
    let existing = sessions.get(k);
    // A session whose close has begun is never handed out: the next turn
    // opens cold once that close has finished.
    if (existing?.closing) {
      await existing.closeSettled();
      existing = undefined;
    }
    let explicitResume = init?.resumeSessionId;
    // A cold open renewed the chat since the resume named its session: a
    // superseded id resumes the live one, which is the chat's current.
    if (explicitResume && existing && !existing.closing) {
      if (explicitResume !== existing.sessionId) {
        const named = await deps.sessionRepository.session(explicitResume);
        if (named?.supersededBy) explicitResume = existing.sessionId;
      }
    }
    if (existing && !existing.closing) {
      // A fork deliberately leaves the source's public status idle: it runs in
      // an isolated provider session and must not make the source chat look as
      // though it has a normal turn in flight. It still leases the source,
      // though, so neither explicit replacement nor reuse-timeout eviction may
      // close it until every fork has drained.
      const existingIsQuiescent = existing.isQuiescentForRotation;
      if (explicitResume && existing.sessionId !== explicitResume) {
        if (!existingIsQuiescent) {
          throw new Error(
            `Agent session "${explicitResume}" cannot be resumed while another session is running on this thread`,
          );
        }
        reopen = true;
        await existing.close("idle");
      } else if (
        explicitResume &&
        !keepAlive &&
        existing.status === "idle" &&
        !existingIsQuiescent
      ) {
        // A consumer can finish draining turn_end while runOneTurn is still in
        // its final cleanup. With close-on-turn-boundary sessions, returning
        // that instance would enqueue the continuation behind a close that is
        // already inevitable. Let cleanup finish, then cold-resume the exact
        // persisted generation instead.
        await waitUntilQuiescent(existing);
        await existing.close("idle");
        reopen = true;
      } else if (explicitResume && !keepAlive && existingIsQuiescent) {
        await existing.close("idle");
      } else {
        // Provider/model changes are resolved at the serialized turn boundary.
        // Reusing the Rome session here preserves its turn queue and lets the
        // session swap only the model backend when needed. A selection made
        // in the open chat applies from the next turn.
        if (init?.selectionId !== undefined) existing.selectModel(init.selectionId);
        recordAcquire("reuse");
        existing.lease();
        return existing;
      }
    }
    const current = sessions.get(k);
    if (current?.closing) await current.closeSettled();
    if (current && !current.closing) {
      if (init?.selectionId !== undefined) current.selectModel(init.selectionId);
      recordAcquire("reuse");
      current.lease();
      return current;
    }
    const inflight = acquireLocks.get(k);
    if (inflight) {
      recordAcquire("coalesced");
      const shared = await inflight;
      // A selection made since the shared open began applies from the next turn, as on reuse.
      if (init?.selectionId !== undefined) shared.selectModel(init.selectionId);
      shared.lease();
      return shared;
    }
    recordAcquire(reopen ? "reopen" : "cold");
    const promise = (async () => {
      const sess = await openSession(deps, key, init ?? {}, {
        keepAlive,
        onClosed: onSessionClosed,
        onContextFull,
        sentHeaders,
        threadsRead,
        deviceRulesOwed,
        writtenHandoffs,
        isSubagent,
        turns,
      });
      // A shutdown that finished while this open ran closed every session it
      // knew; this one must not reach a turn either.
      if (shutDown) {
        await sess.close("shutdown").catch(() => undefined);
        throw new Error("Agent sessions are shut down");
      }
      sessions.set(k, sess);
      return sess;
    })();
    acquireLocks.set(k, promise);
    try {
      const opened = await promise;
      opened.lease();
      return opened;
    } finally {
      acquireLocks.delete(k);
    }
  };

  // Wrap each acquire in a `session.acquire` span so the reuse decision and any
  // cold `model.session.open` it triggers surface as a distinct phase in the
  // summon waterfall (the open nests under it via the active-span context). The
  // outcome (reuse/cold/reopen/coalesced) is stamped on the span by
  // `recordAcquire`, mirroring the `rome.session.acquire` counter.
  const acquire = (key: AgentSessionKey, init?: OpenRequest): Promise<AgentSession> => {
    const canonicalKey = canonicalizeKey(key);
    return deps.sessionTracing.withSpan(
      "session.acquire",
      { "agent.name": canonicalKey.agentName, is_subagent: init?.isSubagent ?? isSubagent },
      async (span) => {
        const k = keyOf(canonicalKey);
        const pending = openingPicks.get(k) ?? new Set();
        const handoff = new AbortController();
        const opening = { ...init, handoffSignal: handoff.signal };
        let picked: ModelSelectionId | null | undefined;
        const update = (id: ModelSelectionId | null) => {
          opening.selectionId = picked = id;
          if (openCodeCandidate(id)) handoff.abort();
        };
        pending.add(update);
        openingPicks.set(k, pending);
        try {
          // Register for later picks before rechecking the earlier snapshot.
          if (opening.verifySelection) await opening.verifySelection();
          const opened = await acquireInner(canonicalKey, span, opening);
          if (picked !== undefined) opened.pickModel(picked);
          // Auto may have cleared the retired row before the opening
          // renewal stored its successor. Clear that copy as well.
          if (picked === null) {
            try {
              await opened.forgetModel("opencode");
            } catch (error) {
              opened.release();
              throw error;
            }
          }
          return opened;
        } finally {
          pending.delete(update);
          if (!pending.size) openingPicks.delete(k);
        }
      },
    );
  };

  const acquireBySessionId = async (
    sessionId: string,
    requestedAgent: string,
    opening?: ResumeOpening,
  ): Promise<AgentSession> => {
    const agentName = deps.agentLoader.find(requestedAgent)?.name;
    const named = await deps.sessionRepository.session(sessionId);
    if (!agentName || !named?.continuityKey || named.agentName !== agentName) {
      throw new Error(`Agent session "${sessionId}" was not found or cannot be resumed`);
    }
    // A session a reset replaced is resumed as its chat's current session.
    const session = await currentSuccessor(deps, sessionId, agentName);
    if (!session?.continuityKey) {
      throw new Error(`Agent session "${sessionId}" was not found or cannot be resumed`);
    }
    const redirected = session.id !== sessionId;
    if (redirected) {
      log.info("provider_session.resume_redirected", {
        agentName,
        requestedSessionId: sessionId,
        sessionId: session.id,
      });
    }
    const resumed = await acquire(
      { agentName, channelThreadKey: session.continuityKey },
      { ...(opening ?? {}), resumeSessionId: session.id },
    );
    // What resumes the superseded session expects the context it had
    // there, so the turn says the chat's earlier messages are not in this one.
    if (redirected && resumed instanceof AgentSessionImpl) resumed.continuesElsewhere();
    return resumed;
  };

  return {
    open: (continuityKey, opening) => acquire(continuityKey, opening),
    resume: (session, opening) => acquireBySessionId(session.id, session.agent, opening),
    pickModel(key, selection) {
      let k: string;
      try {
        k = keyOf(canonicalizeKey(key));
      } catch {
        return;
      }
      if (openCodeCandidate(selection)) contextHandoffs.get(k)?.abort.abort();
      for (const update of openingPicks.get(k) ?? []) update(selection);
      const live = sessions.get(k);
      if (live && !live.closing) live.pickModel(selection);
    },
    find(continuityKey) {
      let canonicalKey: AgentSessionKey;
      try {
        canonicalKey = canonicalizeKey(continuityKey);
      } catch {
        return undefined;
      }
      const sess = sessions.get(keyOf(canonicalKey));
      return sess && !sess.closing ? sess : undefined;
    },
    findWorkingDirBySessionId(sessionId) {
      for (const sess of sessions.values()) {
        if (sess.status === "closed") continue;
        if (sess.sessionId === sessionId || sess.hasActiveFork(sessionId)) {
          return sess.workingDirectory;
        }
        const nested = sess.openedChildManager?.findWorkingDirBySessionId(sessionId);
        if (nested) return nested;
      }
      return undefined;
    },
    turn: (id) => turns.find(id),
    async shutdown() {
      shutDown = true;
      if (sweeperTimer) clearInterval(sweeperTimer);
      const all = [...sessions.values()];
      sessions.clear();
      await Promise.all(all.map((s) => s.close("shutdown").catch(() => undefined)));
    },
  };
}

interface OpenOptions {
  keepAlive: boolean;
  onClosed: (s: AgentSessionImpl) => void;
  /** A turn of the session ended with its context past the handoff limit. */
  onContextFull?: (s: AgentSessionImpl) => void;
  /** The header blocks each session's thread had read when it last closed, by session id. */
  sentHeaders?: ReadonlyMap<string, SentHeaders>;
  /** The platform threads each session's thread had been shown when it last closed, by session id. */
  threadsRead?: ReadonlyMap<string, ThreadsRead>;
  /** The sessions whose thread owed a device folder's rules file when it last closed. */
  deviceRulesOwed?: ReadonlySet<string>;
  /**
   * Handoffs written for a renewal whose fresh session has not opened yet, by
   * the retired session's id, so a retry after a failed open reuses one.
   */
  writtenHandoffs?: Map<string, string>;
  isSubagent: boolean;
  turns: TurnsById;
}

/**
 * Identity + routing for tool executions on one logical turn owner. openSession
 * builds the execute callbacks (actions, subagents, defer)
 * through these refs so one set of semantics serves two owners: the live
 * session (refs bound to the impl's current turn) and each exact-mode forked
 * turn (refs bound to the fork's own session/turn ids and outbound stream —
 * fork tool calls are attributed to the fork, not the source).
 */
interface TurnExecRefs {
  sessionId: string;
  getRomeSessionId: () => string;
  getTurnId: () => string | undefined;
  getThreadContext: () => ThreadContext | undefined;
  getSharedContext: () => Record<string, unknown> | undefined;
  /**
   * Manager that owns this owner's subagent child sessions. The live session
   * hands out its own child manager; each exact fork gets a fork-owned manager
   * (disposed with the fork) so a fork's subagent turns never append to — or
   * create — a child session the source's turns reuse.
   */
  getChildManager: () => Sessions;
  /**
   * channelThreadKey under which this owner's children are acquired. Forks
   * namespace it with the fork session id: splitting the in-memory manager
   * alone would not stop the fork child's open from resuming the *source*
   * child's persisted session (`SessionRepository.current` matches on this
   * key), which would contaminate the same model thread the source resumes
   * later.
   */
  childChannelThreadKey: string;
  /** Attach the subagent call to this owner's provider tool call. */
  attachSubagentCall: (toolUseId: string, call: SubagentCall) => void;
  /** Bind an async tool callback into the owner's OTel context. */
  bindTurnCtx: <T>(fn: () => T) => T;
  /** Who the running turn acts for; its subagents' turns act for the same person. */
  getActor: () => TurnActor | undefined;
  /** The running turn's tier; its subagents' turns run at the same one. */
  getTier: () => TurnTier;
  /** The environment this owner's tools, and its subagents', run with, when
   *  not the session's own (an exact fork's). */
  toolEnv?: Record<string, string | undefined>;
  isLive?: () => boolean;
  captureTaskInputLiveness?: () => () => boolean;
}

/** Per-fork identity handed to `buildForkOpenParams` by `fork`. */
interface ForkTurnContext {
  opening: ForkOpening;
  forkSessionId: string;
  forkTurnId: string;
  /** Who the forked turn acts for. */
  actor?: TurnActor;
  /** The forked turn's tier, settled when it starts. */
  tier: TurnTier;
  /** Model id the fork opens with (caller-resolved tier override, else the source's live model). */
  model: string;
  /**
   * Interleave an out-of-band message into the forked turn's stream.
   */
  emit: (msg: StreamAgentEvent) => void;
}

/**
 * What the open-params factory hands back to `fork`.
 */
interface ForkOpen {
  params: ModelSessionParams;
  /** Replace provider-generic subagent tool events with semantic ones. */
  projectProviderMessage: (msg: StreamAgentEvent) => Promise<StreamAgentEvent[]>;
  /**
   * Close fork-owned resources (the per-fork subagent child manager, if the
   * fork ran any subagents). `fork` calls this from its finally, so
   * fork children never outlive the forked turn.
   */
  dispose: () => Promise<void>;
}

type BuildForkOpenParams = (fork: ForkTurnContext) => Promise<ForkOpen>;

/** The default working directory, made when it is missing. */
async function ensureDefaultWorkingDir(folders: AgentFolders): Promise<string> {
  await mkdir(folders.defaultWorkingDir, { recursive: true });
  return folders.defaultWorkingDir;
}

/** The recorded dir when it still exists, else undefined. The default project is recreated. */
async function reachableRecordedWorkingDir(
  folders: AgentFolders,
  recorded: string,
): Promise<string | undefined> {
  if (recorded === folders.defaultWorkingDir) return await ensureDefaultWorkingDir(folders);
  const isDirectory = await stat(recorded).then(
    (entry) => entry.isDirectory(),
    () => false,
  );
  return isDirectory ? recorded : undefined;
}

/** How many renewals a resume follows that land while it resolves. */
const SUCCESSOR_READS = 8;

/**
 * The session an explicit id names, while it is active, or, when a reset
 * superseded it, its chat's current session: the active one under the same
 * continuity key, however many resets came between. A session completed any
 * other way is not resumable, nor is one without a continuity key or of
 * another agent. An older duplicate beside a newer active session stays
 * resumable by its id, as it was.
 *
 * Each answer is judged on the very row it read, never on a second read a
 * renewal could supersede in between. A row read as superseded is followed
 * to its chat's current session, a bounded number of times.
 */
async function currentSuccessor(
  deps: ManagerDeps,
  sessionId: string,
  agentName: string,
): Promise<Session | undefined> {
  const resumable = (session: Session | null | undefined): boolean =>
    !!session &&
    session.status === "active" &&
    session.continuityKey !== null &&
    session.agentName === agentName;
  let named = await deps.sessionRepository.session(sessionId);
  for (let read = 0; read < SUCCESSOR_READS; read++) {
    if (!named) return undefined;
    if (resumable(named)) return named;
    if (!named.supersededBy || named.continuityKey === null) return undefined;
    const current = await deps.sessionRepository.current(named.continuityKey, agentName);
    if (current && resumable(current)) return current;
    // No active session under the key at that instant: read the successor
    // the superseded row names, and judge that.
    named = await deps.sessionRepository.session(named.supersededBy);
  }
  return undefined;
}

/**
 * What a session of an agent opens with, from one place, so the session and
 * the fingerprint of its setup cannot drift apart: the system prompt, the
 * provider's tools the agent declares, its actions, subagents and MCP
 * servers, whether it may `defer`, and Rome's tools for a turn.
 */
interface SessionSetupSource {
  /** The agent's definition this setup was built from. Every provider-visible
   *  field of a session's backend reads it, never one captured at open. */
  definition: AgentDefinition;
  widgets: WidgetDrawing;
  /** The full system prompt, memory and the opener's context suffix included. */
  systemPrompt(): string;
  allowList: readonly string[];
  subagents: Subagent[];
  /** The tool names the subagents are called by. */
  subagentToolNames: Set<string>;
  externalMcpServers: Record<string, McpServerConfig> | undefined;
  /** Checks an answer against the definition's output schema. Throws when
   *  the schema itself is invalid. */
  answerShape(): AnswerShape | undefined;
  /** The `defer` tool, or undefined for a session that may not wake itself. */
  deferTool: DeferTool | undefined;
  romeTools(
    turn: TurnFacts,
    run: Subagents["run"],
    session: { hasSpeaker: boolean; sessionTools: readonly RomeTool[]; defers: boolean },
  ): RomeTools;
  /**
   * The fingerprint of the setup, or undefined when the agent's policy keeps
   * a session through setup changes. It leaves out memory and the opener's
   * context suffix (the guardian's profile), which the agent itself writes.
   */
  fingerprint(key: AgentSessionKey, init: SessionOpening): Promise<string | undefined>;
}

function sessionSetupOf(
  deps: ManagerDeps,
  agent: Agent,
  init: SessionOpening,
  isSubagent: boolean,
): SessionSetupSource {
  const config = agent.definition;
  const promptAgent = { ...config, name: agent.localName, owner: agent.ownerType };
  const policy = resolveAgentPolicy({ name: agent.localName, policy: config.policy });
  // Interactive inline UI (`propose_routine` cards, app components) pauses the
  // agent for a human reply. That only works when (a) the channel's surface can
  // render it, and (b) this session will actually receive the next user turn.
  // Subagents fail (b): the parent turn blocks on the child, and the next user
  // turn always routes to the main agent — so a suspended subagent call would
  // hang forever. Where this is false, an action that returns `renderComponent`
  // falls back to relaying its `promptText` as prose; see `actionToolOutput`.
  // The answer feeds the cached system prompt, so the opener states it for
  // the session's life.
  const widgets = widgetDrawingFor({ placeDrawsCards: init.drawsCards === true, isSubagent });
  const allowList = config.actions ?? [];
  const subagents = subagentsOf(deps.agentLoader, config);
  let externalMcpServers: Record<string, McpServerConfig> | undefined;
  if (config.networkDiscovery) {
    const discovered = deps.networkMcpServers();
    if (Object.keys(discovered).length > 0) {
      externalMcpServers = { ...config.mcpServers, ...discovered };
    }
  }
  // `defer` schedules a one-off wakeup back into this same thread. Only wired
  // for threads that take wake-ups, with a real `channelThreadKey` to wake;
  // keyless/synthetic runs (e.g. ad-hoc triage) and subagents (which reuse
  // the parent's thread key) get no defer tool — a wakeup is a top-level
  // conversation primitive.
  // An agent of one app's visitors schedules nothing on the guardian's Rome.
  const deferTool: DeferTool | undefined =
    init.takesWakeUps === true && !isSubagent && !policy.appOnly
      ? {
          schedule: (turn, wakeUp) => deps.defer.schedule(turn, wakeUp),
          finalText: policy.finalText,
          taskChecks: policy.taskChecks,
        }
      : undefined;
  const romeTools: SessionSetupSource["romeTools"] = (turn, run, session) =>
    createRomeTools({
      turn,
      actions: deps.actions,
      skills: policy.appOnly ? appSkills(deps.skillCatalog, init.appId) : deps.skillCatalog,
      subagents: { list: () => subagents, run },
      // Without a speaker, action results that hand back a widget take their
      // plain-text forms. Otherwise the tool result claims a card was shown
      // while nothing mounted and the fork dead-ends.
      widgetsShow: showsWidgets(widgets, session.hasSpeaker),
      // An app's own interactive card answers through routes its visitors
      // cannot reach yet, so it shows them its text.
      ...(policy.appOnly ? { actionWidgetsShow: false } : {}),
      log: deps.log,
      defer: session.defers ? deferTool : undefined,
      sessionTools: session.sessionTools,
      repliesTo: policy.delegatesWork,
    });
  let answerShape: { shape: AnswerShape | undefined } | undefined;
  return {
    definition: config,
    widgets,
    // The opener's context is the guardian's profile, which an agent of one
    // app's visitors does not carry.
    systemPrompt: () =>
      deps.systemPrompts.build(promptAgent, {
        contextSuffix: policy.appOnly ? undefined : init.contextSuffix,
        widgets,
      }),
    allowList,
    subagents,
    subagentToolNames: new Set(subagents.map((subagent) => subagentToolName(subagent.name))),
    externalMcpServers,
    answerShape() {
      if (!answerShape) {
        try {
          answerShape = {
            shape: config.outputSchema ? deps.readAnswerShape(config.outputSchema) : undefined,
          };
        } catch (err) {
          throw new Error(
            `Agent ${agent.name} declares an invalid outputSchema: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
      return answerShape.shape;
    },
    deferTool,
    romeTools,
    async fingerprint(key, opening) {
      if (isSubagent || !policy.freshSessionOnSetupChange) return undefined;
      // Facts of no turn: the tools only list their names and schemas here.
      const turn: TurnFacts = {
        agentName: key.agentName,
        continuityKey: key.channelThreadKey,
        sessionId: "",
        isSubagent,
        actions: allowList,
        ...(policy.appOnly ? { app: init.appId ?? null } : {}),
        widgets,
        turnId: () => undefined,
        threadContext: () => opening.threadContext,
        sharedContext: () => opening.sharedContext,
        pushLevel: () => undefined,
        actor: () => undefined,
        tier: () => "rome",
        reportedTask: () => undefined,
        inTurn: (fn) => fn(),
      };
      const tools = romeTools(
        turn,
        async () => {
          throw new Error("Not a turn");
        },
        {
          hasSpeaker: true,
          sessionTools: await sessionToolsOf(deps, policy)(turn, true),
          defers: true,
        },
      );
      return setupFingerprint({
        systemPrompt: deps.systemPrompts.setup(promptAgent, { widgets }),
        builtinTools: config.tools,
        // Each declared server's whole config, by name: a changed command or
        // argument is a changed tool. Only the fingerprint's hash is kept,
        // so an argument that carries a secret is never stored or logged.
        mcpServers: Object.entries(config.mcpServers ?? {})
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([name, server]) => ({ name, command: server.command, args: [...server.args] })),
        outputSchema: config.outputSchema ?? null,
        tools: Object.fromEntries(
          ROME_TOOL_GROUPS.map((group) => [group, tools.listTools(group)]),
        ) as Record<(typeof ROME_TOOL_GROUPS)[number], ReturnType<typeof tools.listTools>>,
      });
    },
  };
}

/**
 * One setup of a session, prepared from its agent's definition as it is at
 * one moment: the source every provider-visible field of the backend is
 * built from, and the fingerprint of that same source.
 */
interface PreparedSetup {
  source: SessionSetupSource;
  /** Undefined when the agent's policy keeps a session through setup changes. */
  fingerprint: string | undefined;
  /** The system prompt, built once, so every reopen of this setup sends the same. */
  systemPrompt(): string;
}

async function prepareSetup(
  deps: ManagerDeps,
  agent: Agent,
  key: AgentSessionKey,
  init: SessionOpening,
  isSubagent: boolean,
): Promise<PreparedSetup> {
  // The chat adds to the opener's context on every path that opens its
  // session. The fingerprint leaves the context suffix out, so this renews
  // no session.
  const added =
    init.kind === "conversation" && !isSubagent
      ? await deps.chatInstructions?.(init.threadContext)
      : null;
  const source = sessionSetupOf(
    deps,
    agent,
    added
      ? { ...init, contextSuffix: [init.contextSuffix, added].filter(Boolean).join("\n\n") }
      : init,
    isSubagent,
  );
  let prompt: string | undefined;
  return {
    source,
    fingerprint: await source.fingerprint(key, init),
    systemPrompt: () => {
      prompt ??= source.systemPrompt();
      return prompt;
    },
  };
}

async function isTranscriptSuccessor(
  repository: SessionRepository,
  session: Session,
  selection?: ModelSelectionId | null,
): Promise<boolean> {
  // A run of setup renewals with no note can still depend on the
  // original transcript after the chat has moved back to Claude or GPT.
  const seen = new Set<string>();
  let current = session;
  while (!seen.has(current.id)) {
    seen.add(current.id);
    const previous = await repository.predecessorOf(current.id);
    if (!previous) return false;
    if (
      previous.provider === "opencode" ||
      current.provider === "opencode" ||
      openCodeCandidate(selection)
    )
      return true;
    if (current.handoff || previous.supersededFor !== "setup") return false;
    current = previous;
  }
  return false;
}

/**
 * What session `retired` held: the handoff it started from, if any, and the
 * chat's messages since it opened. One renewed lightly held what its own
 * predecessor did, so a run of light renewals counts as one session.
 */
async function heldBy(
  repository: SessionRepository,
  retired: Session,
): Promise<{ handoff: string | null; since: Date }> {
  let held = retired;
  let recentOnly: Date | undefined;
  const seen = new Set<string>();
  while (held.handoff === LIGHT_HANDOFF && !seen.has(held.id)) {
    seen.add(held.id);
    const before = await repository.predecessorOf(held.id);
    if (!before) break;
    // Follow inherited notes across resets, but without a note bound the
    // replay to the latest reset. A recent-only marker ends the walk.
    const reason = before.supersededFor ?? "reset";
    if (reason === "idle" || reason === "daily" || reason === "reset") {
      recentOnly ??= held.createdAt;
    }
    held = before;
  }
  const handoff = held.handoff?.trim() || null;
  return { handoff, since: handoff ? held.createdAt : (recentOnly ?? held.createdAt) };
}

/**
 * Whether what a light handoff from `retired` would carry is past its cap. A
 * read that fails says no, as a light handoff is still the better guess.
 */
async function lightReplayTooLarge(
  deps: ManagerDeps,
  retired: Session,
  chatId: string | undefined,
  transcript: boolean,
): Promise<boolean> {
  const limit = deps.handoffs?.contextLimitTokens;
  if (!deps.handoffs || (!limit && !transcript) || !chatId) return false;
  try {
    const held = await heldBy(deps.sessionRepository, retired);
    const context = await deps.handoffs.context(chatId, "", held.since);
    const tokens = replayTokens(held.handoff, context.recent);
    const lightCap = limit ? lightHandoffCap(limit) : Infinity;
    const cap = transcript ? Math.min(HANDOFF_RECENT_TOKENS, lightCap) : lightCap;
    if (tokens <= cap) {
      if (!transcript) return false;
      // Short turns can fit the token budget but span more than one page.
      const page = await deps.handoffs.context(chatId, "", { recentSince: held.since });
      // The rendered page also shortens individual assistant replies.
      const { shown } = recentWithin(page.recent, cap);
      return (
        shown.length !== context.recent.length ||
        shown.some((m, i) => m.text !== context.recent[i]?.text)
      );
    }
    deps.log.info("session_handoff.light_too_large", {
      oldSessionId: retired.id,
      tokens,
      cap,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Renews the chat of a session just closed for a full context, with the
 * handoff it wrote while live: its successor is stored with it, on no thread
 * yet, for the chat's next open to start (docs/concepts/sessions.md#handoff).
 */
async function storeContextSuccessor(
  deps: ManagerDeps,
  closed: AgentSessionImpl,
  handoff: string | null,
): Promise<void> {
  const { log } = deps;
  const { key } = closed;
  if (!key.channelThreadKey) return;
  // Something else renewed the chat meanwhile: its session stays.
  const still = await deps.sessionRepository.current(key.channelThreadKey, key.agentName);
  if (!still || still.id !== closed.sessionId) return;
  const successor = still.replace({
    setup: still.setup ?? undefined,
    reason: "context",
    workingDir: still.workingDir ?? undefined,
    // A copied note would appear to cover everything through this rotation.
    // Inherit its original boundary so later setup changes keep the gap.
    handoff:
      handoff ??
      ((await heldBy(deps.sessionRepository, still)).handoff ? LIGHT_HANDOFF : undefined),
  });
  await deps.sessionRepository.replace(still, successor);
  log.info("provider_session.rotated", {
    chatId: closed.chatId,
    agentName: key.agentName,
    provider: still.provider ?? undefined,
    oldSessionId: still.id,
    newSessionId: successor.id,
    resetReason: "context",
    contextTokens: still.contextTokens ?? undefined,
    result: "succeeded",
  });
}

/**
 * The session tools of an agent of one app's visitors: it talks and shows
 * cards as the Concierge does. Every other one starts work, connects the
 * guardian's accounts, follows, reads where the guardian is, or asks of
 * the guardian's chats.
 */
const APP_ONLY_SESSION_TOOLS: ReadonlySet<string> = new Set(["say", "react", "show_card"]);

/**
 * Where an agent's session tools come from: an agent that hands its work to
 * other chats proposes no routine, so its sessions carry no `propose_routine`.
 * An agent of one app's visitors carries only {@link APP_ONLY_SESSION_TOOLS}.
 */
function sessionToolsOf(
  deps: ManagerDeps,
  policy: Pick<AgentPolicy, "delegatesWork" | "appOnly">,
): SessionTools["forTurn"] {
  return async (turn, hasSpeaker) => {
    const tools = await deps.sessionTools.forTurn(turn, hasSpeaker);
    if (policy.appOnly) return tools.filter((tool) => APP_ONLY_SESSION_TOOLS.has(tool.name));
    return policy.delegatesWork
      ? tools.filter((tool) => tool.name !== ROUTINE_PROPOSAL_TOOL)
      : tools;
  };
}

async function openSession(
  deps: ManagerDeps,
  key: AgentSessionKey,
  init: OpenRequest,
  opts: OpenOptions,
): Promise<AgentSessionImpl> {
  const { log } = deps;
  const agent = requireAgent(deps.agentLoader, key.agentName);
  const config = agent.definition;
  const policy = resolveAgentPolicy({ name: agent.localName, policy: config.policy });
  const owningAppId = agent.ownerType === "app" ? agent.ownerId : undefined;
  const sessionToolsFor = sessionToolsOf(deps, policy);

  // Try to resume an existing SDK session through the stable channelThreadKey.
  // Scoping by agentName is load-bearing: subagents reuse the parent's key, so
  // without the agent filter a subagent could inherit its parent's provider
  // thread and system prompt/history.
  // What the session opens with, and its fingerprint, which a session this
  // open creates records and a later cold open compares.
  const active = await prepareSetup(deps, agent, key, init, !!opts.isSubagent);
  const setupNow = active.fingerprint;
  // The session the working-dir check below writes in place of the stored one.
  let prepared: Session | undefined;
  let resumed: Session | undefined;
  if (prepared) {
    // The reset already wrote this fresh session. Keep `resumed` empty so
    // provider open and prompt framing use new-session semantics while
    // retaining the id the reset allocated.
  } else if (init.resumeSessionId) {
    // A session renewed since the resume named it resumes as its chat's
    // current session.
    resumed = await currentSuccessor(deps, init.resumeSessionId, key.agentName);
    if (!resumed) {
      throw new Error(`Agent session "${init.resumeSessionId}" was not found or cannot be resumed`);
    }
    if (resumed.continuityKey !== key.channelThreadKey) {
      throw new Error(`Agent session "${init.resumeSessionId}" does not match this session key`);
    }
  } else if (key.channelThreadKey) {
    resumed =
      (await deps.sessionRepository.current(key.channelThreadKey, key.agentName)) ?? undefined;
  }

  // The provider keeps a transcript per cwd, so a resumed session reopens
  // where it was written unless the caller names a dir. Legacy rows record none.
  let recordedWorkingDir: string | undefined;
  if (init.workingDir === undefined && resumed?.workingDir) {
    recordedWorkingDir = await reachableRecordedWorkingDir(deps.folders, resumed.workingDir);
    if (!recordedWorkingDir) {
      // The transcript is unreachable. An explicit resume names that exact
      // conversation, so it fails. An implicit reuse by channel-thread key
      // retires the row and starts a fresh generation, so the thread keeps working.
      if (init.resumeSessionId) {
        throw new Error(
          `Agent session "${resumed.id}" ran in "${resumed.workingDir}", which no ` +
            "longer exists; it cannot be resumed there",
        );
      }
      log.warn("agent session working dir is gone; starting a fresh generation", {
        sessionId: resumed.id,
        agentName: key.agentName,
        channelThreadKey: key.channelThreadKey,
        workingDir: resumed.workingDir,
      });
      prepared = resumed.replace({ setup: setupNow, reason: "working_dir" });
      await deps.sessionRepository.replace(resumed, prepared);
      resumed = undefined;
    }
  }

  const workingDir =
    init.workingDir ?? recordedWorkingDir ?? (await ensureDefaultWorkingDir(deps.folders));

  // The one place a session is renewed (docs/concepts/sessions.md#renewal):
  // a cold open by continuity key, when the setup changed since the stored
  // session opened or the chat's reset policy says a reset is due, and no
  // approval holds it. A live session is never renewed; it takes the new
  // setup on its next cold open. A resume by id resumes what it names.
  const changed =
    resumed !== undefined && setupNow !== undefined && setupChanged(resumed.setup, setupNow);
  const resetDecision =
    resumed && !init.resumeSessionId && !opts.isSubagent && init.resetPolicy
      ? evaluateProviderSessionReset(init.resetPolicy, resumed, new Date())
      : undefined;
  let replayTranscript = false;
  let renewing: { retired: Session; successor: Session; reason: string } | undefined;
  if (
    resumed &&
    !init.resumeSessionId &&
    !opts.isSubagent &&
    !resumed.modelThreadId &&
    (!resetDecision?.due || policy.handoffOnRenewal) &&
    ((changed && resumed.handoff !== null) ||
      (await isTranscriptSuccessor(deps.sessionRepository, resumed, init.selectionId)))
  ) {
    // No turn ran on this handoff or transcript-only successor, so there is no
    // thread to hand off from: it takes the new setup in place, and keeps the
    // handoff and the renewal it came from.
    // A no-handoff reset still has to retire the transcript this successor would read.
    if (changed) {
      resumed.adoptSetup(setupNow!);
      await deps.sessionRepository.save(resumed);
    }
  } else if (resumed && !init.resumeSessionId && !opts.isSubagent) {
    // A reset its chat's policy says is due renews with a handoff the retired
    // session writes. Otherwise a setup change renews with a light handoff: no
    // turn writes a note, and the successor reads what the retired session
    // held, its handoff and the chat's messages since.
    // A due reset goes first: its fresh session takes the new setup anyway,
    // and a light handoff would carry over what the reset is meant to drop.
    let reason: string | undefined = resetDecision?.due ? resetDecision.reason : undefined;
    if (!reason && changed) reason = "setup";
    if (reason && (await deps.heldMidTurn?.(resumed.id))) {
      log.info("provider_session.reset_held", {
        agentName: key.agentName,
        oldSessionId: resumed.id,
        resetReason: reason,
      });
      reason = undefined;
    }
    const handsOff = !!deps.handoffs && !config.codeBacked && policy.handoffOnRenewal;
    // A transcript-only successor can reuse recent history until its own
    // Claude or GPT thread grows beyond what that replay would preserve.
    const transcript =
      reason === "setup" &&
      handsOff &&
      !resumed.handoff?.trim() &&
      (await isTranscriptSuccessor(deps.sessionRepository, resumed, init.selectionId)) &&
      // The empty marker inherits the first actual note in a light chain.
      (resumed.handoff === null ||
        (await heldBy(deps.sessionRepository, resumed)).handoff === null);
    const needsNote =
      reason === "setup" &&
      handsOff &&
      !openCodeCandidate(init.selectionId) &&
      resumed.provider !== "opencode" &&
      (await lightReplayTooLarge(deps, resumed, init.threadContext?.romeSessionId, transcript));
    replayTranscript = transcript && !needsNote;
    const light = reason === "setup" && !replayTranscript && !needsNote;
    if (reason) {
      // Written at send time, before the fresh session opens, so the message
      // that caused the cold open is answered by a session that has read it.
      const written = opts.writtenHandoffs?.get(resumed.id);
      const openCodePick = openCodeCandidate(init.selectionId);
      const handoff =
        written ??
        (!light && !replayTranscript && handsOff && !openCodePick && deps.handoffs
          ? await writeRenewalHandoff(
              {
                retired: resumed,
                signal: init.handoffSignal,
                agentName: key.agentName,
                chatId: init.threadContext?.romeSessionId,
                systemPrompt: active.systemPrompt(),
                workingDir,
                env: { ...init.toolEnv },
              },
              {
                handoffs: deps.handoffs,
                modelResolver: deps.modelResolver,
                turnUsage: deps.turnUsage,
                log,
              },
            )
          : null);
      if (handoff && !written && opts.writtenHandoffs) {
        if (opts.writtenHandoffs.size >= 100) opts.writtenHandoffs.clear();
        opts.writtenHandoffs.set(resumed.id, handoff);
      }
      // Only in memory until the fresh backend opens: a failed open writes
      // nothing, and the next cold open tries again.
      // Null on a reset means start fresh. An unsuccessful note still
      // carries recent history, even if another provider opens it later.
      const withoutNote = handsOff && reason !== "setup" && !handoff;
      const inherit = withoutNote && (resumed.provider === "opencode" || !!openCodePick);
      const successor = resumed.replace({
        setup: setupNow ?? resumed.setup ?? undefined,
        reason,
        workingDir,
        handoff:
          light || inherit ? LIGHT_HANDOFF : withoutNote ? RECENT_HANDOFF : (handoff ?? undefined),
      });
      renewing = { retired: resumed, successor, reason };
      resumed = undefined;
    }
  }

  const session =
    prepared ??
    renewing?.successor ??
    resumed ??
    Session.create(key.agentName, {
      continuityKey: key.channelThreadKey || undefined,
      workingDir,
      setup: setupNow,
    });
  const sessionId = session.id;
  const isNewSession = !resumed;
  // A session that replaced one of an agent renewed on setup changes
  // continues its chat with none of it in context, until a turn of its own
  // succeeds and records its thread. A failed open keeps that true for the
  // next one.
  // A session this open just created has no predecessor to look up.
  const predecessor = renewing
    ? {
        supersededFor: renewing.reason,
        provider: renewing.retired.provider,
      }
    : session.modelThreadId || (!prepared && !resumed)
      ? null
      : await deps.sessionRepository.predecessorOf(sessionId);
  // The chat shows where its session changed, on this session's first turn.
  const renewal: SessionRenewal | undefined = predecessor
    ? { reason: predecessor.supersededFor ?? "reset", sessionId }
    : undefined;
  const modelThreadId = resumed?.modelThreadId ?? undefined;
  // The session model pin records the model that produced this history.
  // Precedence: docs/concepts/sessions.md#model-pin.
  const sessionPin =
    session.provider && session.model
      ? { providerId: session.provider as ProviderId, model: session.model }
      : undefined;
  // A cold resume restores the model the session's web chat saved. Only a web
  // chat's own session has one; the web chat side decides which that is.
  const persistedSelection =
    init.resumeSessionId &&
    restoresSavedSelection(config, { pinned: !!sessionPin, selected: !!init.selectionId })
      ? await deps.sessionSettings?.savedModelSelection(sessionId)
      : undefined;
  const selectionId = init.selectionId ?? persistedSelection?.id;
  const continuesChat =
    renewing !== undefined ||
    (session.setup !== null && predecessor !== null) ||
    (predecessor !== null &&
      (predecessor.provider === "opencode" ||
        session.provider === "opencode" ||
        !!openCodeCandidate(selectionId)));
  // A cold reopen of the same unstarted setup successor.
  if (
    continuesChat &&
    predecessor instanceof Session &&
    predecessor.supersededFor === "setup" &&
    session.handoff === null &&
    policy.handoffOnRenewal
  ) {
    replayTranscript = await isTranscriptSuccessor(deps.sessionRepository, predecessor);
  }
  const credits = deps.onRomeCredits?.() === true;
  // A cold resume runs at the effort its web chat saved when the open names
  // none, as a message to that chat does; a turn that names one still wins.
  const savedEffort =
    init.resumeSessionId && init.reasoningEffort === undefined
      ? await deps.sessionSettings?.savedReasoningEffort(sessionId)
      : undefined;
  const openedEffort = init.reasoningEffort ?? savedEffort ?? undefined;

  if (prepared) {
    prepared.moveTo(workingDir);
    await deps.sessionRepository.save(prepared);
  } else if (!resumed && !renewing) {
    await deps.sessionRepository.add(session);
  }

  const structuredOutputValidator = active.source.answerShape();
  // How a turn's widgets draw depends on the opening alone, not the definition.
  const { widgets } = active.source;

  // We hold the AgentSessionImpl handle in a closure so the action
  // callback can route channel-context / shared-context from the right place.
  let impl!: AgentSessionImpl;

  // Re-bind into the current turn's OTel context so `action:*` spans land
  // under the agent span even when the SDK invokes this callback async.
  // The original `context.with(turnCtx, sendUserInput)` block is no longer
  // active by the time MCP tool callbacks fire.
  const inCurrentTurnCtx = <T>(fn: () => T): T => {
    const ctx = impl.currentTurnCtxRef ?? context.active();
    return context.with(ctx, fn);
  };

  // The execute callbacks are built through TurnExecRefs so one set of
  // semantics serves two owners: the live session (refs bound to the impl's
  // current turn, below) and each exact-mode forked turn (refs bound to the
  // fork's own session/turn ids and outbound stream — see buildForkOpenParams).
  const sessionExecRefs: TurnExecRefs = {
    sessionId,
    getRomeSessionId: () => impl.currentTurnRomeSessionIdRef,
    getTurnId: () => impl.currentTurnId,
    // The session's tools are built while it first opens, before `impl`
    // exists, and read the place it opens in then.
    getThreadContext: () =>
      impl === undefined ? init.threadContext : impl.currentTurnThreadContextRef,
    getSharedContext: () => impl.currentTurnSharedContextRef,
    getChildManager: () => impl.childManager,
    childChannelThreadKey: key.channelThreadKey,
    attachSubagentCall: (toolUseId, call) => impl.addSubagentCall(toolUseId, call),
    bindTurnCtx: inCurrentTurnCtx,
    getActor: () => impl.currentTurnActorRef,
    getTier: () => impl.currentTurnTierRef,
    isLive: () => impl.currentTurnLiveRef,
    captureTaskInputLiveness: () => impl.captureTaskInputLiveness(),
  };

  // The facts the ports behind the Rome tools read, for the turns the refs run.
  const turnFacts = (
    refs: TurnExecRefs,
    pushLevel: () => PushLevel | undefined = () => undefined,
    reportedTask: () => string | undefined = () => undefined,
  ): TurnFacts => ({
    agentName: key.agentName,
    continuityKey: key.channelThreadKey,
    get sessionId() {
      return refs.sessionId;
    },
    isSubagent: opts.isSubagent === true,
    // Read on every call, so a grant or a revoke applies from the next turn
    // in the same session. An agent whose definition omits its actions, or
    // that the catalog no longer holds, may call none: never the list it
    // had when the session opened.
    get actions() {
      return deps.agentLoader.find(key.agentName)?.definition.actions ?? [];
    },
    ...(policy.appOnly ? { app: init.appId ?? null } : {}),
    widgets,
    turnId: refs.getTurnId,
    threadContext: refs.getThreadContext,
    sharedContext: refs.getSharedContext,
    pushLevel,
    actor: refs.getActor,
    tier: refs.getTier,
    live: () => refs.isLive?.() === true,
    captureTaskInputLiveness: refs.captureTaskInputLiveness,
    reportedTask,
    inTurn: refs.bindTurnCtx,
  });
  const liveTurn = turnFacts(
    sessionExecRefs,
    () => impl.currentTurnPushLevelRef,
    () => impl.currentTurnReportedTaskRef,
  );
  liveTurn.turnSharedContext = () => impl.currentTurnOnlySharedContextRef;

  const makeExecuteSubagent =
    (refs: TurnExecRefs) =>
    async (name: string, input: unknown, toolContext: ModelToolCallContext): Promise<unknown> =>
      refs.bindTurnCtx(async () => {
        const parentTurnId = refs.getTurnId();
        if (!parentTurnId) {
          throw new Error("execute_subagent called outside an active Parent turn");
        }
        if (!deps.subagentCalls || !deps.subagentSessions) {
          throw new Error("SubagentCalls is not configured");
        }
        const call = await deps.subagentCalls.call(name, subagentRequest(input), {
          key: {
            parentSessionId: refs.sessionId,
            turnId: parentTurnId,
            toolUseId: toolContext.toolUseId,
          },
          chat: refs.getRomeSessionId(),
          agentName: key.agentName,
          agentSessionId: refs.sessionId,
          sessions: deps.subagentSessions(refs.getChildManager(), refs.childChannelThreadKey, {
            toolEnv: refs.toolEnv ?? init.toolEnv,
            spanAttributes: init.spanAttributes,
          }),
          at: {
            workingDir,
            threadContext: refs.getThreadContext(),
            sharedContext: refs.getSharedContext(),
          },
          actor: refs.getActor(),
          tier: refs.getTier(),
        });
        try {
          refs.attachSubagentCall(toolContext.toolUseId, call);
        } catch (err) {
          deps.subagentCalls.forget({
            parentSessionId: refs.sessionId,
            turnId: parentTurnId,
            toolUseId: toolContext.toolUseId,
          });
          await call.cancel("Parent turn ended before Child attachment").catch(() => undefined);
          throw err;
        }
        return { ...(await call.outcome), sessionId: call.sessionId, turnId: call.turnId };
      });

  const reasoningEffortOf = (setup: PreparedSetup) =>
    openedEffort ?? setup.source.definition.reasoningEffort;

  // The Rome tools a session serves, bound to the refs that run them. The live
  // session has a speaker; a fork has none and may have no `defer`, and its
  // session tools are its source's (`forkSessionTools`).
  const romeTools = (
    refs: TurnExecRefs,
    session: { hasSpeaker: boolean; sessionTools: readonly RomeTool[]; defers: boolean },
    turn: TurnFacts = turnFacts(refs),
    setup: PreparedSetup = active,
  ) => setup.source.romeTools(turn, makeExecuteSubagent(refs), session);
  const liveRomeTools = (sessionTools: readonly RomeTool[], setup: PreparedSetup = active) =>
    romeTools(sessionExecRefs, { hasSpeaker: true, sessionTools, defers: true }, liveTurn, setup);

  // Whether the session stands in a chat on a connection, where a community
  // account's turns may run.
  const onConnection = (init.threadContext?.channel ?? "webchat") !== "webchat";

  // A turn a community account or an outside event started runs with limited
  // builtins, whichever provider runs it (docs/design/access.md). Each gate
  // reads the tier and place of the turns it serves: the live session's, or
  // a fork's own.
  const gateFor = (
    tier: () => TurnTier,
    thread: () => ThreadContext | undefined,
  ): BuiltinToolGate => {
    const gate: BuiltinToolGate = {
      limited: () => isLimitedTier(tier()),
      refusal: async (tool, input) =>
        gate.limited()
          ? limitedBuiltinRefusal(tool, input, {
              attachmentDir: deps.chatAttachmentDir?.(thread()),
            })
          : null,
    };
    return gate;
  };
  const builtinGate = gateFor(
    () => (impl === undefined ? "rome" : impl.currentTurnTierRef),
    () => impl?.currentTurnThreadContextRef,
  );

  // The one builder of a backend's params, for an open and a renewal alike:
  // every provider-visible field reads `setup`, the same object its
  // fingerprint came from.
  const buildSessionParams = (
    setup: PreparedSetup,
    resolution: ModelResolution,
    tools: RomeTools,
    resumeProviderId?: string | null,
    resumeThreadId?: string,
  ): ModelSessionParams => ({
    config: {
      model: resolution.model,
      systemPrompt: setup.systemPrompt(),
      builtinTools: setup.source.definition.tools.filter((name) =>
        resolution.modelProvider.builtinTools.has(name),
      ),
      // The Concierge reads pages with its shell, so it skips hundreds of app
      // tools on every turn. A visitor's agent must not reach the guardian's
      // ChatGPT-linked accounts.
      // A chat on a connection runs a community account's turns, whose tools
      // are limited, in the same session, and ChatGPT's apps reach the
      // guardian's linked accounts past Rome's checks.
      ...(skipsChatgptApps(setup.source.definition) || onConnection
        ? { chatgptApps: false as const }
        : {}),
      // The Concierge runs alert and brief turns with limited tools in the
      // same session, and so does a chat on a connection a community account's.
      ...(setup.source.definition.policy?.delegatesWork || onConnection
        ? { imageReader: false as const }
        : {}),
      // OpenCode uses the upstream default, not the agent's Claude/Codex
      // effort. A live switch leaves the old opening effort behind.
      // Explicit per-turn effort still reaches sendUserInput and fails.
      reasoningEffort:
        resolution.modelProvider.id === "opencode"
          ? impl
            ? undefined
            : init.reasoningEffort
          : reasoningEffortOf(setup),
      outputSchema: setup.source.definition.outputSchema,
      workingDir: impl ? impl.workingDirectory : workingDir,
      externalMcpServers: setup.source.externalMcpServers,
      env: { ...init.toolEnv },
      maxTurns: setup.source.definition.maxTurns,
    },
    tools,
    builtinGate,
    // A thread resumes only on the provider that named it; another provider
    // starts a new one.
    thread:
      resumeThreadId !== undefined && resumeProviderId === resolution.modelProvider.id
        ? { kind: "resume", modelThreadId: resumeThreadId }
        : { kind: "new" },
  });

  // Captured on every successful open (including reopens) so exact-mode forks
  // can mirror the live session's provider-visible surface field-for-field —
  // identity by construction: a field added to ModelSessionParams flows into
  // exact forks without a second hand-maintained list.
  let lastOpenParams: ModelSessionParams | undefined;
  // The session tools the live session last opened with. A fork's are these
  // (`forkSessionTools`); the run carries them until a session's tools are stored.
  let sourceSessionTools: readonly RomeToolDefinition[] = [];

  const openModelSession = async (
    resolution: ModelResolution,
    resumeProviderId?: string | null,
    resumeThreadId?: string,
    setup: PreparedSetup = active,
  ): Promise<ModelSession> => {
    const sessionTools = await sessionToolsFor(liveTurn, true);
    const params = buildSessionParams(
      setup,
      resolution,
      liveRomeTools(sessionTools, setup),
      resumeProviderId,
      resumeThreadId,
    );
    const resumed = params.thread.kind === "resume";
    const openStartMs = Date.now();
    const session = await deps.sessionTracing.withSpan(
      "model.session.open",
      {
        provider: resolution.modelProvider.id,
        resumed,
        "agent.name": key.agentName,
        is_subagent: opts.isSubagent,
      },
      () => resolution.modelProvider.openSession(params),
    );
    deps.turnUsage.modelSessionOpened({
      provider: resolution.modelProvider.id,
      resumed,
      durationMs: Date.now() - openStartMs,
    });
    lastOpenParams = params;
    sourceSessionTools = sessionTools;
    return session;
  };

  /**
   * Open-params factory for forked turns (see `fork`). Both modes
   * inherit the source conversation's transcript; the mode decides the tool
   * surface the fork's session opens with:
   *
   * - "isolated": an empty tool surface — the fork can only read the inherited
   *   conversation and answer.
   * - "exact": spreads the live session's actual open params, so the
   *   model-visible prefix (system prompt + tool catalog) is identical to the
   *   source conversation by construction, and tool calls execute for real —
   *   through fresh callbacks attributed to the fork's own session/turn ids
   *, never the source's per-turn closures. The model stays the
   *   caller's choice (`tier` override allowed); callers who want provider
   *   prompt-cache reuse keep the source's model.
   */
  const buildForkOpenParams: BuildForkOpenParams = async (fork) => {
    const { opening } = fork;
    // A continuable fork's model thread is its own; a one-shot one is closed after its turn.
    const thread: ThreadStart = {
      kind: "branch",
      at: opening.sourceTurn,
      lifetime: opening.oneShot ? "ephemeral" : "kept",
    };
    if (opening.mode !== "exact") {
      return {
        params: {
          config: {
            model: fork.model,
            systemPrompt: active.systemPrompt(),
            builtinTools: [],
            reasoningEffort: reasoningEffortOf(active),
            outputSchema: active.source.definition.outputSchema,
            workingDir: impl.workingDirectory,
            // A fork's tools run with its source's.
            env: { ...init.toolEnv },
          },
          thread,
          tools: NO_ROME_TOOLS,
        },
        projectProviderMessage: async (msg) => [msg],
        dispose: async () => {},
      };
    }
    if (!lastOpenParams) {
      // Only reachable for sessions that never opened a provider query
      // (code-backed) — and those refuse fork() before this factory runs.
      throw new Error("Exact fork requires a live provider session");
    }
    // The thread/shared context fall back to the session's
    // open-time values — NOT the impl's current-turn refs, which could belong
    // to an unrelated source turn running concurrently with the fork.
    // Fork-owned children: a fork's subagent must never append to (or create)
    // the child session the source's turns reuse — the child transcript is
    // state the source observably depends on, so sharing it breaks the "fork
    // never mutates the source" invariant. The separate manager isolates the
    // in-memory map; the namespaced thread key isolates session-store reuse
    // (`SessionRepository.current` would otherwise resume the source child's
    // model thread). keepAlive gives one forked turn child continuity across
    // repeated calls to the same subagent; `fork` disposes the manager
    // when the fork ends, so fork children never outlive the fork.
    let forkChildManager: Sessions | undefined;
    const forkSubagentCalls = new Map<string, { key: SubagentCallKey; call: SubagentCall }>();
    const forkPendingSubagentUses = new Map<string, Extract<AgentEvent, { type: "tool_use" }>>();
    const forkEmittedSubagentStarts = new Set<string>();
    const maybeEmitForkSubagentStart = (toolUseId: string): void => {
      if (forkEmittedSubagentStarts.has(toolUseId)) return;
      const use = forkPendingSubagentUses.get(toolUseId);
      const linked = forkSubagentCalls.get(toolUseId);
      if (!use || !linked) return;
      forkEmittedSubagentStarts.add(toolUseId);
      forkPendingSubagentUses.delete(toolUseId);
      fork.emit({
        type: "subagent_start",
        toolUseId,
        agentName: linked.call.subagent,
        input: use.input,
        sessionId: linked.call.sessionId,
        turnId: linked.call.turnId,
        ...(use.startedAt ? { startedAt: use.startedAt } : {}),
      });
    };
    // An exact fork's shell acts for the fork's own person, not whoever the
    // source's turns act for.
    const forkEnv = deps.forkToolEnv
      ? await deps.forkToolEnv({
          toolEnv: init.toolEnv ?? {},
          forkSessionId: fork.forkSessionId,
          ...(fork.actor ? { actor: fork.actor } : {}),
        })
      : { ...init.toolEnv };
    const refs: TurnExecRefs = {
      sessionId: fork.forkSessionId,
      toolEnv: forkEnv,
      getRomeSessionId: () => fork.forkSessionId,
      getTurnId: () => fork.forkTurnId,
      getThreadContext: () => opening.threadContext,
      getSharedContext: () => init.sharedContext,
      getChildManager: () => {
        if (!forkChildManager) {
          forkChildManager = createSessions(deps, {
            keepAliveAcrossTurns: true,
            isSubagent: true,
            turns: opts.turns,
          });
        }
        return forkChildManager;
      },
      childChannelThreadKey: storeForkParent(key.channelThreadKey, fork.forkSessionId),
      attachSubagentCall: (toolUseId, call) => {
        forkSubagentCalls.set(toolUseId, {
          key: { parentSessionId: fork.forkSessionId, turnId: fork.forkTurnId, toolUseId },
          call,
        });
        maybeEmitForkSubagentStart(toolUseId);
      },
      // Forked turns open no agent span; run tool callbacks on the ambient
      // OTel context instead of re-binding into a source turn's span.
      bindTurnCtx: (fn) => fn(),
      getActor: () => fork.actor,
      getTier: () => fork.tier,
    };
    const liveOpenParams = lastOpenParams;
    return {
      params: {
        ...liveOpenParams,
        thread,
        config: { ...liveOpenParams.config, model: fork.model, env: { ...forkEnv } },
        // The fork's own tier and place, never the source's running turn.
        builtinGate: gateFor(
          () => fork.tier,
          () => opening.threadContext,
        ),
        // The same catalog as the live session, run through fresh fork-bound
        // callbacks, never the source's per-turn closures.
        tools: romeTools(refs, {
          hasSpeaker: false,
          sessionTools: forkSessionTools(
            sourceSessionTools,
            await sessionToolsFor(turnFacts(refs), false),
          ),
          // A continuable fork holds no scheduled wake-ups: its wake-up would
          // resume the fork session while delivering under the thread context
          // this turn inherited, which is still the source's.
          defers: opening.oneShot,
        }),
      },
      projectProviderMessage: async (msg) => {
        if (msg.type === "tool_input_delta" && active.source.subagentToolNames.has(msg.tool)) {
          return [];
        }
        if (msg.type === "tool_use" && active.source.subagentToolNames.has(msg.tool)) {
          forkPendingSubagentUses.set(msg.id, msg);
          maybeEmitForkSubagentStart(msg.id);
          return [];
        }
        if (msg.type !== "tool_result") return [msg];
        const linked = forkSubagentCalls.get(msg.toolUseId);
        if (linked) {
          const completion = await linked.call.outcome;
          deps.subagentCalls?.forget(linked.key);
          const common = {
            type: "subagent_result" as const,
            toolUseId: msg.toolUseId,
            agentName: linked.call.subagent,
            sessionId: linked.call.sessionId,
            turnId: linked.call.turnId,
            ...(msg.endedAt ? { endedAt: msg.endedAt } : {}),
          };
          return [
            completion.status === "completed"
              ? { ...common, status: completion.status, output: completion.output }
              : { ...common, status: completion.status, error: completion.error },
          ];
        }
        const pendingUse = forkPendingSubagentUses.get(msg.toolUseId);
        if (!pendingUse) return [msg];
        forkPendingSubagentUses.delete(msg.toolUseId);
        return [pendingUse, msg];
      },
      dispose: async () => {
        await Promise.allSettled(
          [...forkSubagentCalls.values()].map(({ call }) =>
            call.cancel("Forked Parent turn ended"),
          ),
        );
        for (const { key } of forkSubagentCalls.values()) {
          deps.subagentCalls?.forget(key);
        }
        if (forkChildManager) await forkChildManager.shutdown();
      },
    };
  };
  // A code-backed agent opens no provider query — its turns are
  // always produced by a turn-middleware. This both saves a needless model
  // session and avoids the resume-on-reuse error a never-used provider session
  // would raise on the second turn (there is no SDK conversation to resume).
  let modelSession: ModelSession;
  let initialResolution: ModelResolution | undefined;
  // Whether the provider continues a thread it already has, rather than
  // starting one that has seen nothing of this chat.
  let threadResumed = false;
  // Whether the recorded thread can take no more turns, such as one that
  // belongs to another login of its provider.
  let threadRetired = false;
  if (config.codeBacked) {
    modelSession = createNullModelSession({
      ...buildSessionParams(
        active,
        {
          modelProvider: {
            id: "mock",
            builtinTools: new Set(),
            openSession: async () => {
              throw new Error("Code-backed agents do not open model sessions");
            },
          },
          model: "code-backed",
        },
        liveRomeTools(await sessionToolsFor(liveTurn, true)),
      ),
    });
  } else {
    initialResolution = await deps.modelResolver.resolve({
      ...modelResolutionRequest(
        selectionId,
        sessionPin,
        config,
        credits,
        deps.heldProvider?.(key.channelThreadKey),
      ),
      // Opening runs no turn: each turn resolves again, and only one the
      // guardian asked for gets past a limit the account cannot confirm.
      unconfirmedLimit: "pass",
    });
    modelSession = await openModelSession(initialResolution, resumed?.provider, modelThreadId);
    threadRetired = modelSession.needsNewThread === true;
    if (threadRetired) {
      await modelSession.close();
      modelSession = await openModelSession(initialResolution);
    }
    threadResumed =
      modelThreadId !== undefined &&
      resumed?.provider === initialResolution.modelProvider.id &&
      !threadRetired;
  }
  if (renewing) {
    // The fresh backend opened: only now is the successor written and the
    // retired session marked superseded.
    try {
      await deps.sessionRepository.replace(renewing.retired, renewing.successor);
    } catch (err) {
      await modelSession.close().catch(() => undefined);
      throw err;
    }
    opts.writtenHandoffs?.delete(renewing.retired.id);
    log.info("provider_session.rotated", {
      chatId: init.threadContext?.romeSessionId,
      agentName: key.agentName,
      provider: renewing.retired.provider ?? undefined,
      oldSessionId: renewing.retired.id,
      newSessionId: renewing.successor.id,
      resetReason: renewing.reason,
      policyMode: init.resetPolicy?.mode,
      result: "succeeded",
    });
  }
  // A resume the caller moved to another dir now writes its transcript there,
  // so the row follows it once the provider has opened.
  if (resumed && resumed.workingDir !== workingDir) {
    resumed.moveTo(workingDir);
    await deps.sessionRepository.save(resumed);
  }

  // A reset without handoff starts fresh, regardless of provider.
  const reset =
    renewal?.reason === "daily" || renewal?.reason === "idle" || renewal?.reason === "reset";
  // Renewing on the same provider must not undo an earlier reset.
  const sameProvider = predecessor?.provider === modelSession.providerId;
  const transcriptOnly =
    continuesChat &&
    (policy.handoffOnRenewal || (!reset && !sameProvider)) &&
    (replayTranscript ||
      predecessor?.provider === "opencode" ||
      modelSession.providerId === "opencode");
  impl = new AgentSessionImpl({
    key,
    toolEnv: init.toolEnv,
    session,
    modelSession,
    deps,
    config: active.source.definition,
    structuredOutputValidator,
    systemPrompt: active.systemPrompt(),
    workingDir,
    buildForkOpenParams,
    liveTurn,
    turns: opts.turns,
    owningAppId,
    threadContext: init.threadContext,
    sharedContext: init.sharedContext,
    spanAttributes: init.spanAttributes,
    isNewSession,
    isSubagent: opts.isSubagent,
    kind: opts.isSubagent
      ? "subagent"
      : (init.kind ?? (init.threadContext ? "conversation" : "action")),
    selectionId,
    sessionPin,
    threadResumed,
    // The row recorded a thread this open does not resume: another provider
    // or login now runs the chat, and its new thread has seen none of it.
    replacedThread: (!threadResumed && !!resumed?.modelThreadId) || continuesChat,
    renewal,
    // Shown with the continuation notice until a turn of this session succeeds.
    handoff: continuesChat ? session.handoff?.trim() || undefined : undefined,
    // A successor of an agent that renews with a handoff reads the chat's
    // open tasks and its messages, whether or not a handoff was written: all
    // its predecessor held after a setup change, else the recent ones.
    carriesMessages:
      continuesChat &&
      !opts.isSubagent &&
      !config.codeBacked &&
      (policy.handoffOnRenewal || transcriptOnly)
        ? policy.handoffOnRenewal && session.handoff === LIGHT_HANDOFF
          ? "held"
          : "recent"
        : undefined,
    carriesActions: transcriptOnly,
    previousModel: resumed?.model ?? undefined,
    openModelSession,
    modelProvider: initialResolution?.modelProvider,
    toolCount:
      (initialResolution
        ? active.source.definition.tools.filter((name) =>
            initialResolution.modelProvider.builtinTools.has(name),
          ).length
        : 0) + active.source.subagents.length,
    subagentToolNames: active.source.subagentToolNames,
    keepAlive: opts.keepAlive,
    onClosed: () => opts.onClosed(impl),
    // Past this size a turn's end renews the session with a handoff
    // (docs/concepts/sessions.md#handoff).
    contextLimitTokens:
      !opts.isSubagent && !config.codeBacked && policy.handoffOnRenewal
        ? deps.handoffs?.contextLimitTokens
        : undefined,
    onContextFull: opts.onContextFull ? () => opts.onContextFull?.(impl) : undefined,
    // A thread this open resumes already read what it read before the close.
    sentHeaders: threadResumed ? opts.sentHeaders?.get(sessionId) : undefined,
    threadsRead: threadResumed ? opts.threadsRead?.get(sessionId) : undefined,
    deviceRulesOwed: threadResumed && (opts.deviceRulesOwed?.has(sessionId) ?? false),
  });

  impl.startModelSessionEvents();
  // The session reopened on another provider or login than its recorded
  // thread: the new thread's first turn carries the chat.
  if (!threadResumed && resumed?.modelThreadId && !continuesChat) {
    await impl.carryChatAcrossProviders({ threadRetired }, init.handoffSignal);
  }

  log.info("agent session opened", {
    agentName: key.agentName,
    sessionId,
    isNewSession,
    channelThreadKey: key.channelThreadKey,
  });

  return impl;
}

interface ImplArgs {
  key: AgentSessionKey;
  /** The environment the session's tools run with (SessionOpening.toolEnv). */
  toolEnv?: Record<string, string | undefined>;
  /** The facts the session's own turns hand the ports behind its tools. */
  liveTurn: TurnFacts;
  /** Where the session's turns are found by id. */
  turns: TurnsById;
  /** What the opener stamps on every turn's spans. */
  spanAttributes?: Attributes;
  session: Session;
  modelSession: ModelSession;
  /** The provider of the session the run opened. Unset for a code-backed agent. */
  modelProvider?: ModelProvider;
  deps: ManagerDeps;
  config: AgentDefinition;
  structuredOutputValidator?: AnswerShape;
  systemPrompt: string;
  workingDir: string;
  /** Builds the open params for a forked turn's session (mode-aware). */
  buildForkOpenParams: BuildForkOpenParams;
  /** The app that owns the agent, when an app does. */
  owningAppId?: string;
  threadContext?: ThreadContext;
  sharedContext?: Record<string, unknown>;
  /** Whether the underlying SDK session was freshly minted (vs resumed). */
  isNewSession: boolean;
  /** Subagent sessions get no thread-context block (they get no contextSuffix today either). */
  isSubagent: boolean;
  kind: SessionKind;
  selectionId?: ModelSelectionId;
  /** Session model pin from the resumed row, when one exists. */
  sessionPin?: { providerId: ProviderId; model: string };
  /** The opened provider session continues a thread the row recorded. */
  threadResumed: boolean;
  /** The opened provider session starts a new thread in place of the row's. */
  replacedThread: boolean;
  /** Set when a reset replaced the chat's earlier session with this one and
   *  no turn of it has succeeded: the first turn_start announces it. */
  renewal?: SessionRenewal;
  /** The handoff the session started from, while no turn of it has succeeded. */
  handoff?: string;
  /**
   * Its first turns carry the chat's open tasks and messages, with the
   * handoff if any: what the session it replaced held (`held`), or the
   * latest ones (`recent`).
   */
  carriesMessages?: "held" | "recent";
  carriesActions?: boolean;
  /** The model the row's thread ran on. */
  previousModel?: string;
  openModelSession: (
    resolution: ModelResolution,
    resumeProviderId?: string | null,
    resumeThreadId?: string,
  ) => Promise<ModelSession>;
  /** Tools advertised to the model: builtin SDK tools + subagent tools. */
  toolCount: number;
  subagentToolNames: Set<string>;
  keepAlive: boolean;
  onClosed: () => void;
  /** The context size past which a turn's end calls `onContextFull`. */
  contextLimitTokens?: number;
  onContextFull?: () => void;
  /** The header blocks the resumed thread already read. */
  sentHeaders?: SentHeaders;
  /** The platform threads the resumed thread was already shown. */
  threadsRead?: ThreadsRead;
  /** The resumed thread still owes a device folder's rules file a compaction dropped. */
  deviceRulesOwed?: boolean;
}

const originOf = (sink: Pick<TurnSink, "actor" | "tier">): TurnOrigin => ({
  ...(sink.actor ? { actor: sink.actor } : {}),
  tier: sink.tier,
});

interface TurnSink {
  /** A platform prompt uses its turn id to correlate delivery, outside the input queue. */
  platformReceipt?: SendTurnOptions["onPlatformInput"];
  turnId: string;
  /** The turn's prompt carries the `<continuation>` notice, which stays due
   *  until the turn returns a result. */
  carriesContinuation?: boolean;
  /** The notice carries the session's handoff, which goes with it. */
  carriesHandoff?: boolean;
  /** The headers the thread has read once this turn returns a result. */
  sentHeaders?: Map<string, string>;
  /** How many times the provider compacted the thread while the turn ran. */
  contextCompactions?: number;
  /** The turn carries a device folder's rules file that a compaction dropped. */
  carriesDeviceRules?: boolean;
  /** Prompt that opened the turn; carried on the turn_start event. */
  userPrompt: string;
  /** Guards the one-turn_start-per-stream invariant across error paths. */
  turnStartEmitted: boolean;
  /** The turn's own record of what it said and how it ended. */
  writer: TurnWriter;
  /** The first result or error the turn said, which its ending carries. */
  saidTerminal?: TurnResultEvent | TurnErrorEvent;
  done: boolean;
  /**
   * Captured block stream for this turn — every AgentEvent yielded by
   * `modelSession.events` on this turn, with the wall-clock ts we observed
   * it at. Drained at terminal time by `translateTurnSpans` to emit
   * `tool` spans + thinking/text events under `model.turn`. Includes blocks
   * the sink itself drops (e.g. subagent tool_results) so per-tool spans
   * are reconstructed for subagent dispatch from the parent's view.
   */
  blocks: CapturedEvent[];
  /** Captured at turn start; used as the floor for tool startedAt values. */
  modelTurnStartMs: number;
  /**
   * Set once the first streamed event of the turn is observed, so the
   * `rome.model.turn.ttft` histogram (time-to-first-token) is recorded exactly
   * once even though the events loop sees many messages per turn.
   */
  ttftRecorded: boolean;
  /**
   * Identifying attrs (agent.name, session.id, turn.id, channel.*) computed
   * once in startTurn and stamped on every span this turn creates. Carried
   * here rather than via OTel baggage so they don't leak into outbound
   * HTTP/gRPC headers via the default propagator.
   */
  romeAttrs: Attributes;
  lifecycleStartedAt?: string;
  lifecycleStartedAtMs?: number;
  lifecycleParent?: AgentTurnParentRef;
  threadContext?: ThreadContext;
  sharedContext?: Record<string, unknown>;
  romeSessionId: string;
  replyTo?: MessageReplyReference;
  inThread?: string;
  quotedId?: number | null;
  currentId?: number | null;
  initiatedBy?: "user" | "system";
  pushLevel?: PushLevel;
  actor?: TurnActor;
  /** The turn's tier, settled when it starts. */
  tier: TurnTier;
  /** SendTurnOptions.severalPeople, and set once another person's input joins. */
  severalPeople?: true;
  reportedTask?: string;
  /** SendTurnOptions.opening. */
  opening?: string;
  askedByGuardian?: true;
  /** Ends the check of an unconfirmed usage limit this turn runs, if it runs one. */
  endLimitCheck?: () => void;
  lifecycleFinishDispatched: boolean;
  lifecycleInterrupted: boolean;
  /** The guardian stopped the turn, not a `now` input superseding it. Its
   *  read inputs are then done with: the next turn hands none of them on. */
  stoppedByGuardian: boolean;
  taskInputContinues: boolean;
  subagentCallsByToolUse: Map<string, { key: SubagentCallKey; call: SubagentCall }>;
  pendingSubagentToolUses: Map<string, Extract<AgentEvent, { type: "tool_use" }>>;
  emittedSubagentStarts: Set<string>;
  subagentLinksCleared: boolean;
  /** A schema-bound turn is terminal-only and cannot be resumed after a parked action. */
  outputSchemaSuspended: boolean;
  /** The id the provider named the turn with, if it did. */
  modelTurnId?: string;
  /** The login kind of the provider session that executes this turn. */
  loginKind?: ModelLoginKind;
  usageRecorded: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * True when a tool result parked the turn on a pending interaction or an
 * approval. Tool results may reach us directly, JSON-encoded, or wrapped
 * in an MCP text-content array, so normalize all three shapes.
 */
function toolResultSuspendsTurn(output: unknown): boolean {
  let value: unknown = output;
  if (isRecord(value) && Array.isArray(value.content)) value = value.content;
  if (Array.isArray(value)) {
    const textBlock = value.find(
      (block): block is { type: "text"; text: string } =>
        isRecord(block) && block.type === "text" && typeof block.text === "string",
    );
    value = textBlock?.text;
  }
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return false;
    }
  }
  return (
    isRecord(value) &&
    (value.pendingInteraction === true ||
      value.pendingApproval === true ||
      // A card described as data that the agent waits on.
      (value.showWidget === true && value.waits === true))
  );
}

/**
 * Take the provider's facts off a model event. They stay in the run and never
 * reach the wire, the trace or app hooks.
 */
function splitProviderFacts(
  event: Exclude<ModelSessionEvent, ModelTurnStartedEvent | ModelContextCompactedEvent>,
): {
  msg: AgentEvent;
  reasoningEffort?: string;
  position?: ModelPosition;
} {
  if (event.type === "result") {
    const { reasoningEffort, position, ...msg } = event;
    return { msg, reasoningEffort, position };
  }
  return { msg: event };
}

function validateProviderStructuredResult(
  message: AgentEvent,
  shape: AnswerShape | undefined,
  suspended = false,
): AgentEvent {
  if (!shape || message.type !== "result") return message;
  return shapedResult(message, shape, suspended);
}

/**
 * Serialized outbound stream for one forked turn. The provider-event pump and
 * out-of-band emitters (for example exact-mode subagent relays) push
 * concurrently; `fork` drains in arrival order. Pushes after `end()`
 * are dropped; anything pushed after the drain loop stops at the terminal
 * block is buffered but never read.
 */
class ForkStreamQueue implements AsyncIterable<StreamAgentEvent> {
  private buffer: StreamAgentEvent[] = [];
  private resolvers: Array<(item: IteratorResult<StreamAgentEvent>) => void> = [];
  private ended = false;

  push(msg: StreamAgentEvent): void {
    if (this.ended) return;
    const resolver = this.resolvers.shift();
    if (resolver) {
      resolver({ value: msg, done: false });
    } else {
      this.buffer.push(msg);
    }
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    while (this.resolvers.length > 0) {
      this.resolvers.shift()!({ value: undefined as never, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<StreamAgentEvent> {
    return {
      next: async (): Promise<IteratorResult<StreamAgentEvent>> => {
        if (this.buffer.length > 0) {
          return { value: this.buffer.shift()!, done: false };
        }
        if (this.ended) return { value: undefined as never, done: true };
        return await new Promise((resolve) => {
          this.resolvers.push(resolve);
        });
      },
    };
  }
}

class AgentSessionImpl implements AgentSession {
  readonly key: AgentSessionKey;
  /** The stored session's id. */
  readonly sessionId: string;
  /** The stored session this one runs, which each turn and touch is
   *  recorded on. */
  private readonly session: Session;
  status: AgentSessionStatus = "idle";
  currentTurnId?: string;
  get runningTurn(): Turn | undefined {
    return this.currentTurnId ? this.turns.find(this.currentTurnId) : undefined;
  }
  lastActiveAt = Date.now();
  private activeForkedTurnCount = 0;
  // Forks run in this session's working dir; actions they call carry the fork's id.
  private activeForkSessionIds = new Set<string>();
  // Manager built lazily for subagent runs; keeps subagents owned by this session.
  private _childManager?: Sessions;
  private modelSession: ModelSession;
  private modelProvider?: ModelProvider;
  /** Where the latest turn left the thread, if it did. A fork with no checkpoint branches here. */
  private lastPosition?: ModelPosition;
  private deps: ManagerDeps;
  private get log(): AgentLog {
    return this.deps.log;
  }
  private config: AgentDefinition;
  private structuredOutputValidator?: AnswerShape;
  private systemPrompt: string;
  private workingDir: string;
  private buildForkOpenParams: BuildForkOpenParams;
  private readonly liveTurn: TurnFacts;
  private readonly turns: TurnsById;
  private attribution: TurnAttribution;
  private threadContext?: ThreadContext;
  private sharedContext?: Record<string, unknown>;
  private statusListeners = new Map<string, AgentSessionStatusListener>();
  private currentSink: TurnSink | null = null;
  private taskInputEpoch = 0;
  private taskInputScope?: Pick<TurnSink, "actor" | "threadContext">;
  // Spans for the current turn. Both are opened in runOneTurn and closed in
  // runEventsLoop when the terminal `result`/`error` message lands, so the
  // trace contract is complete by the time the sink closes (i.e. before
  // consumer for-await loops drain). runOneTurn's finally is idempotent.
  private currentAgentSpan: Span | null = null;
  private currentModelSpan: Span | null = null;
  // Active OTel context for the current turn, set in runOneTurn after the
  // agent span is created. The action and subagent callbacks re-bind into it
  // so `action:*` and child `agent:*` spans land under the current agent
  // span even when the model SDK invokes the MCP callback asynchronously
  // after the original `context.with(turnCtx, sendUserInput)` call has
  // returned.
  private currentTurnCtx: Context | null = null;
  // Per-turn counters stamped on the agent span at turn boundary.
  private currentTurnToolCallCount = 0;
  private currentTurnSkillWritten = false;
  private currentTurnStartMs = 0;
  // Captured at session open; passed through to per-turn span attrs.
  private isNewSession: boolean;
  private isSubagent: boolean;
  private readonly toolEnv: Readonly<Record<string, string | undefined>>;
  /** What the session serves, fixed for its life. */
  readonly kind: SessionKind;
  private readonly spanAttributes: Attributes;
  // One-shot guard: the `<thread_context>` block is prepended to the FIRST user
  // turn of a fresh session only. Flipped the first time runOneTurn considers it
  // so it never reappears on later turns of the same session.
  private threadContextInjected = false;
  /** A compaction may have dropped the device folder's rules file the thread
   *  read, so the next turn carries it again. */
  private deviceRulesDropped = false;
  /** The platform threads whose earlier messages the model thread has read,
   *  by the chat id a read of each takes, each with the id of the last
   *  message there the model was shown. */
  private threadsRead = new Map<string, number | undefined>();
  /**
   * The current model thread started in this session rather than resuming
   * one, so its first turn carries the `<thread_context>` block.
   */
  private threadFresh: boolean;
  /**
   * The current thread replaced one that held this chat, so its turns carry a
   * `<continuation>` notice to read the earlier messages until one returns a
   * result: a turn that fails may never have reached the thread.
   */
  private continuationPending: boolean;
  /** Announced on the next turn_start, then cleared. */
  private renewalPending?: SessionRenewal;
  /** The renewal's handoff, carried by the continuation notice until a turn succeeds. */
  private handoff?: string;
  /** The continuation notice carries the chat's open tasks and messages until a turn succeeds. */
  private carriesMessages?: "held" | "recent";
  /**
   * The thread moved off a provider that cannot run any more: its first turn
   * also carries what the latest turns did, so the new model does not redo it.
   */
  private carriesActions = false;
  /** The header blocks the current thread has read, by name (`stickyHeaders`). */
  private sentHeaders: SentHeaders = new Map();
  /** Steers the provider kept past their turn, which it never takes again. */
  private readonly keptSteers = new Set<string>();
  /** The context the last turn that reported one left the thread at. */
  private lastContextTokens?: number;
  /** The model the chat ran on before the current thread started. */
  private previousModel?: string;
  private selectionId?: ModelSelectionId;
  /** A model the next turn runs instead, once: an overload swap. */
  private oneTurnSelection?: ModelSelectionId;
  /** The running turn runs a one-turn selection: its model does not become the pin. */
  private runsOneTurnSelection = false;
  /**
   * The session model pin: the concrete model this session's history
   * was produced on. Seeded from the resumed row at open and refreshed after
   * every successful pin persist, so per-turn re-resolution requests exactly
   * this model (never a tier re-map) once a pin exists.
   */
  private sessionPin?: { providerId: ProviderId; model: string };
  /** The pin was forgotten while a turn ran: that turn's model does not pin the session. */
  private pinForgotten = false;
  private autoPicked = false;
  private switchingHandoff?: AbortController;
  private openModelSession: ImplArgs["openModelSession"];
  private modelEventsLoop: Promise<void> | null = null;
  private modelSessionAvailable = true;
  private replacingModelSession: ModelSession | null = null;
  private toolCount: number;
  private subagentToolNames: Set<string>;
  private readonly turnMutex = new Mutex();
  private readonly inputs: AgentInputQueue = new AgentInputQueue(
    (input, options) => this.startTurn(input, options),
    () => this.steering(),
    (error) =>
      this.log.warn("conversational input dispatch failed", {
        sessionId: this.sessionId,
        error: error instanceof Error ? error.message : String(error),
      }),
    (turnId, actor) => {
      if (this.currentSink?.turnId === turnId) {
        this.taskInputEpoch++;
        this.currentSink.actor = actor;
        this.currentSink.severalPeople = true;
        const sink = this.currentSink;
        // A turn whose commits cannot follow the person who joined it stops,
        // and the input that joined waits for a turn of its own.
        return this.tellTurnActs(sink).catch((error: unknown) => {
          this.log.warn("stopped a turn: could not tell who it acts for", {
            sessionId: this.sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
          void this.stopRunning("commit-author-unwritable", sink.turnId);
          throw error;
        });
      }
      return undefined;
    },
    // A system turn, such as an `after` input's, runs outside the queue.
    (): boolean => {
      const sink = this.currentSink;
      return !!sink && !sink.done && !this.inputs.owns(sink.turnId);
    },
  );
  private keepAlive: boolean;
  private onClosed: () => void;
  private contextLimitTokens?: number;
  private onContextFull?: () => void;
  private closingPromise?: Promise<void>;

  constructor(args: ImplArgs) {
    this.key = args.key;
    this.session = args.session;
    this.sessionId = args.session.id;
    this.modelSession = args.modelSession;
    this.modelProvider = args.modelProvider;
    this.deps = args.deps;
    this.config = args.config;
    this.structuredOutputValidator = args.structuredOutputValidator;
    this.systemPrompt = args.systemPrompt;
    this.workingDir = args.workingDir;
    this.buildForkOpenParams = args.buildForkOpenParams;
    this.liveTurn = args.liveTurn;
    this.turns = args.turns;
    this.attribution = { agentName: args.key.agentName, owningAppId: args.owningAppId };
    this.threadContext = args.threadContext;
    this.sharedContext = args.sharedContext;
    this.isNewSession = args.isNewSession;
    this.isSubagent = args.isSubagent;
    this.toolEnv = args.toolEnv ?? {};
    this.kind = args.kind;
    this.spanAttributes = args.spanAttributes ?? {};
    this.selectionId = args.selectionId;
    this.sessionPin = args.sessionPin;
    this.threadFresh = !args.threadResumed;
    this.continuationPending = args.replacedThread;
    this.renewalPending = args.renewal;
    this.handoff = args.handoff;
    this.carriesMessages = args.carriesMessages;
    this.carriesActions = args.carriesActions === true;
    this.previousModel = args.previousModel;
    this.openModelSession = args.openModelSession;
    this.toolCount = args.toolCount;
    this.subagentToolNames = args.subagentToolNames;
    this.keepAlive = args.keepAlive;
    this.onClosed = args.onClosed;
    this.contextLimitTokens = args.contextLimitTokens;
    this.onContextFull = args.onContextFull;
    if (args.sentHeaders) this.sentHeaders = args.sentHeaders;
    if (args.threadsRead) this.threadsRead = new Map(args.threadsRead);
    if (args.deviceRulesOwed) this.deviceRulesDropped = true;
    // A resumed thread is where its row's last turn left it.
    if (args.threadResumed) this.lastContextTokens = args.session.contextTokens ?? undefined;
  }

  /** The header blocks the current thread has read, by name. */
  /**
   * The model session as steering reaches it. A steered input opens with
   * Rome's headers as they are when it leaves. It goes to the provider whole,
   * and may yet be put back for a later turn, so the record of what the
   * thread read goes as it leaves.
   */
  private steering(): Pick<ModelSession, "steerUserInput"> {
    const session = this.modelSession;
    // A queued model switch must go through resolution, not into the running provider.
    const openCodePick = () => openCodeCandidate(this.selectionId);
    if (!session.steerUserInput || session.providerId === "opencode" || openCodePick()) return {};
    return {
      steerUserInput: async (input) => {
        const sink = this.currentSink;
        const headers = sink ? await this.romeHeaders(sink, true) : null;
        // The turn ended while its headers were read: the input waits for the next.
        if (this.currentSink !== sink || openCodePick()) return "deferred";
        this.sentHeaders = new Map();
        if (sink) sink.sentHeaders = new Map();
        return session.steerUserInput!(
          headers ? { ...input, text: `${headers}\n\n${input.text}` } : input,
        );
      },
    };
  }

  /** The headers Rome opens `sink`'s turn with, or an input `steered` into it. */
  private async romeHeaders(sink: TurnSink, steered: boolean): Promise<string | null> {
    if (this.kind !== "conversation" || this.isSubagent || !this.deps.turnHeaders) return null;
    return await this.deps
      .turnHeaders({
        agentName: this.key.agentName,
        romeSessionId: sink.romeSessionId,
        steered,
        limited: !!sink.tier && isLimitedTier(sink.tier),
      })
      // A header that cannot be read leaves the input as it was.
      .catch(() => null);
  }

  /** Whether the thread owes a device folder's rules file a compaction dropped. */
  get owesDeviceRules(): boolean {
    return this.deviceRulesDropped;
  }

  get readHeaders(): SentHeaders {
    return this.sentHeaders;
  }

  /** The platform threads the current model thread was shown. */
  get readThreads(): ThreadsRead {
    return this.threadsRead;
  }

  /** The chat the session serves, when it serves one. */
  get chatId(): string | undefined {
    return this.threadContext?.romeSessionId;
  }

  /** The system prompt the session opened with. */
  get openedSystemPrompt(): string {
    return this.systemPrompt;
  }

  /** Current per-turn OTel context, exposed for closures that need to bind
   * SDK-async callbacks back into the agent span. */
  get currentTurnCtxRef(): Context | null {
    return this.currentTurnCtx;
  }

  get providerId(): ProviderId {
    return this.modelSession.providerId;
  }

  get runningModel(): string {
    return this.modelSession.model;
  }

  get currentTurnThreadContextRef(): ThreadContext | undefined {
    return this.currentSink?.threadContext ?? this.threadContext;
  }

  get currentTurnPushLevelRef(): PushLevel | undefined {
    return this.currentSink?.pushLevel;
  }

  get currentTurnActorRef(): TurnActor | undefined {
    return this.currentSink?.actor;
  }

  /** The running turn's tier, or `rome` between turns. */
  get currentTurnTierRef(): TurnTier {
    return this.currentSink?.tier ?? "rome";
  }

  /** The record each turn's tier is kept in, which continuations read. */
  private get turnTiers(): TurnTierRecords {
    return this.deps.turnTiers ?? MEMORY_TURN_TIERS;
  }

  get currentTurnLiveRef(): boolean {
    return (
      !!this.currentSink &&
      !this.currentSink.done &&
      !this.currentSink.lifecycleInterrupted &&
      !this.closing
    );
  }

  captureTaskInputLiveness(): () => boolean {
    const sink = this.currentSink;
    const epoch = this.taskInputEpoch;
    if (!sink || !this.currentTurnLiveRef) return () => false;
    return () =>
      this.taskInputEpoch === epoch &&
      !this.closing &&
      !sink.stoppedByGuardian &&
      (sink.taskInputContinues || (!sink.done && !sink.lifecycleInterrupted));
  }

  private observeTaskInputScope(options?: SendTurnOptions): boolean {
    const thread = options?.threadContext ?? this.threadContext;
    const previous = this.taskInputScope;
    const same =
      !!previous &&
      sameActor(previous.actor, options?.actor) &&
      previous.threadContext?.channel === thread?.channel &&
      previous.threadContext?.threadId === thread?.threadId &&
      previous.threadContext?.threadType === thread?.threadType;
    if (!same) this.taskInputEpoch++;
    this.taskInputScope = {
      actor: options?.actor ? { ...options.actor } : undefined,
      threadContext: thread ? { ...thread } : undefined,
    };
    return same;
  }

  /** The next turn resumes what an earlier session of the chat started, so
   *  it carries the `<continuation>` notice. */
  continuesElsewhere(): void {
    this.continuationPending = true;
    this.sentHeaders = new Map();
  }

  get currentTurnReportedTaskRef(): string | undefined {
    return this.currentSink?.reportedTask;
  }

  get currentTurnOnlySharedContextRef(): Record<string, unknown> | undefined {
    return this.currentSink?.sharedContext;
  }

  get currentTurnSharedContextRef(): Record<string, unknown> | undefined {
    return this.currentSink?.sharedContext ?? this.sharedContext;
  }

  get currentTurnRomeSessionIdRef(): string {
    return this.currentSink?.romeSessionId ?? this.sessionId;
  }

  /**
   * Forks keep the source provider session alive without changing the source
   * chat's user-facing idle/running status. The manager consults this lease
   * before applying its short in-memory idle-eviction window.
   */
  get hasActiveForkedTurns(): boolean {
    return this.activeForkedTurnCount > 0;
  }

  /**
   * Callers that acquired the session and have neither submitted their turn
   * nor let it go. While any holds it, the session is in use: no reset,
   * idle eviction or replacement closes it. docs/concepts/sessions.md#session-in-use
   */
  private leases = 0;
  /** Turns submitted and not yet ended, queued behind the lock or running. */
  private admitted = 0;

  /** Taken by `Sessions` when it hands the session to a caller. */
  lease(): void {
    this.leases += 1;
  }

  release(): void {
    if (this.leases === 0) return;
    this.leases -= 1;
    // Whoever waits for the session to go quiet hears it.
    if (this.leases === 0) this.emitStatus();
  }

  /** In use: a caller holds it, a turn runs or waits, or a forked turn runs,
   *  as opposed to only finishing the cleanup of a turn that has ended. */
  get hasTurnInProgress(): boolean {
    return (
      this.leases > 0 ||
      this.admitted > 0 ||
      this.status !== "idle" ||
      this.inputs.busy ||
      this.hasActiveForkedTurns
    );
  }

  get isQuiescentForRotation(): boolean {
    return (
      this.leases === 0 &&
      this.admitted === 0 &&
      this.status === "idle" &&
      !this.turnMutex.isLocked() &&
      !this.hasActiveForkedTurns &&
      !this.inputs.busy
    );
  }

  get workingDirectory(): string {
    return this.workingDir;
  }

  hasActiveFork(forkSessionId: string): boolean {
    return this.activeForkSessionIds.has(forkSessionId);
  }

  /** The subagent manager, or undefined when this session never ran a subagent. */
  get openedChildManager(): Sessions | undefined {
    return this._childManager;
  }

  get childManager(): Sessions {
    if (!this._childManager) {
      // Children share the same dep wiring + keepAlive setting. Flag the
      // child manager as subagent-only so widgets (propose_routine, inline
      // components) stay off on these sessions even when the parent's place draws
      // cards: see `widgetDrawingFor`.
      this._childManager = createSessions(this.deps, {
        keepAliveAcrossTurns: this.keepAlive,
        isSubagent: true,
        turns: this.turns,
      });
    }
    return this._childManager;
  }

  // Per-session events loop: pumps every SDK AgentEvent into the active
  // turn sink. Turn boundaries are detected by `result` / `error`.

  startModelSessionEvents(): void {
    const session = this.modelSession;
    this.modelEventsLoop = this.runEventsLoop(session);
  }

  /**
   * The guardian picked a model in the open chat. The next turn resolves it
   * ahead of the pin, and its successful turn re-pins the session. Null clears
   * the selection, so the pin decides again.
   */
  selectModel(selectionId: ModelSelectionId | null): void {
    if (selectionId) this.autoPicked = false;
    if (openCodeCandidate(selectionId)) {
      this.oneTurnSelection = undefined;
      this.switchingHandoff?.abort();
    }
    this.selectionId = selectionId ?? undefined;
  }

  // A send without a selection can be a pin-only fork, not an Auto pick.
  pickModel(selectionId: ModelSelectionId | null): void {
    this.selectModel(selectionId);
    this.autoPicked = selectionId === null;
    if (this.autoPicked && this.sessionPin?.providerId === "opencode") this.sessionPin = undefined;
  }

  async forgetModel(only?: "opencode"): Promise<void> {
    if (only && this.session.provider !== only) return;
    if (!only) this.selectionId = undefined;
    this.sessionPin = undefined;
    if (this.runningTurn && !only) this.pinForgotten = true;
    this.session.forgetModel();
    await this.deps.sessionRepository.save(this.session);
  }

  selectModelForOneTurn(selectionId: ModelSelectionId): void {
    if (!this.selectedOpenCodeModel()) this.oneTurnSelection = selectionId;
  }

  private modelRequest(oneTurn?: ModelSelectionId): ModelResolutionRequest {
    return modelResolutionRequest(
      oneTurn ?? this.selectionId,
      this.sessionPin,
      this.config,
      this.deps.onRomeCredits?.() === true,
      this.deps.heldProvider?.(this.key.channelThreadKey),
    );
  }

  /**
   * `turn` marks a turn of the session's own, which takes up a one-turn
   * selection. Its sink carries whether the guardian asked for it, and takes
   * the end of a usage-limit check it runs.
   */
  private async ensureModelSessionForTurn(turn = false, sink?: TurnSink): Promise<void> {
    if (this.config.codeBacked) return;
    // Overload recovery can finish after a model pick. Check at consumption
    // so neither a queued nor a late swap overrides an exact OpenCode route.
    const exactOpenCode = this.selectedOpenCodeModel();
    const oneTurn = turn && !exactOpenCode ? this.oneTurnSelection : undefined;
    if (turn) {
      this.oneTurnSelection = undefined;
      this.runsOneTurnSelection = oneTurn !== undefined;
    }
    const request = this.modelRequest(oneTurn);
    const resolution = await this.deps.modelResolver.resolve(
      sink?.askedByGuardian ? { ...request, unconfirmedLimit: "check" } : request,
    );
    if (sink && resolution.endLimitCheck) sink.endLimitCheck = resolution.endLimitCheck;
    if (
      this.modelSessionAvailable &&
      resolution.modelProvider.id === this.modelSession.providerId &&
      resolution.model === this.modelSession.model &&
      !this.modelSession.needsNewThread
    ) {
      return;
    }

    const previous = this.modelSession;
    const sameProvider = previous.providerId === resolution.modelProvider.id;
    const threadRetired = sameProvider && previous.needsNewThread === true;
    const resumeThreadId = sameProvider && !threadRetired ? previous.modelThreadId : undefined;
    await this.retireBackend();
    this.modelProvider = resolution.modelProvider;
    const next = await this.openModelSession(
      resolution,
      sameProvider ? previous.providerId : undefined,
      resumeThreadId,
    );
    this.modelSession = next;
    this.modelSessionAvailable = true;
    if (resumeThreadId === undefined) {
      // Another provider, or a retired thread: the new one has seen nothing of this chat.
      this.threadFresh = true;
      this.threadContextInjected = false;
      this.threadsRead = new Map();
      this.sentHeaders = new Map();
      this.lastContextTokens = undefined;
      this.lastPosition = undefined;
      if (previous.modelThreadId !== undefined) {
        this.continuationPending = true;
        this.previousModel = previous.model;
        await this.carryChatAcrossProviders({ threadRetired, outgoing: previous.providerId });
      }
    }
    this.toolCount =
      this.config.tools.filter((name) => resolution.modelProvider.builtinTools.has(name)).length +
      subagentsOf(this.deps.agentLoader, this.config).length;
    this.startModelSessionEvents();
  }

  private async retireBackend(): Promise<void> {
    this.replacingModelSession = this.modelSession;
    this.modelSessionAvailable = false;
    try {
      await this.modelSession.close();
      await this.modelEventsLoop;
    } finally {
      this.replacingModelSession = null;
    }
  }

  private async platformConsumed(sink: TurnSink) {
    const receipt = sink.platformReceipt;
    if (!receipt) return;
    await receipt(sink.turnId, "consumed").catch(() => {
      this.log.warn("platform prompt receipt not recorded", { turnId: sink.turnId });
    });
  }

  private async runEventsLoop(session: ModelSession): Promise<void> {
    let failure: string | undefined;
    try {
      this.deps.sessionTracing.enterSession(this.sessionId);
      for await (const event of session.events) {
        const sink = this.currentSink;
        if (!sink) {
          // No active turn — log and drop. Should not happen because
          // startTurn allocates the sink before sendUserInput.
          this.log.warn("agent session received event with no active turn", {
            type: event.type,
            sessionId: this.sessionId,
          });
          continue;
        }
        if (event.type === "model_turn_started") {
          sink.modelTurnId = event.modelTurnId;
          await this.recordReplacedThread(session);
          continue;
        }
        if (event.type === "model_context_compacted") {
          sink.contextCompactions = (sink.contextCompactions ?? 0) + 1;
          // Owed even when the turn then fails: the thread stays compacted.
          this.deviceRulesDropped = true;
          // A compaction before the turn's first model request comes with no
          // size from Codex: the thread is still where its last turn left it.
          const beforeTokens = event.beforeTokens ?? this.lastContextTokens;
          this.logCompaction(
            beforeTokens === undefined ? event : { ...event, beforeTokens },
            session,
            this.sessionId,
            sink.turnId,
          );
          continue;
        }
        const { msg, reasoningEffort, position } = splitProviderFacts(event);
        if (msg.type === "input_status") {
          if (sink.platformReceipt && msg.inputId === sink.turnId) {
            if (msg.state === "consumed") await this.platformConsumed(sink);
            continue;
          }
          if (msg.state === "queued") this.keptSteers.add(msg.inputId);
          await this.inputs.observe(msg, sink.turnId);
          this.publishOutbound(sink, { ...msg, turnId: sink.turnId });
          continue;
        }
        if (msg.type === "result" || msg.type === "error") {
          this.deps.turnUsage.modelTurnAccounted(msg.accounting, this.attribution);
          await this.inputs.seal(sink.turnId);
        }
        // Time-to-first-token: the first *text* event of the turn (a text_delta
        // or a completed text block) marks when the model started
        // producing visible output. Gate strictly to text — thinking/tool_use
        // can precede any token (Codex emits tool_use before agentMessageDelta),
        // and counting those would make tool-first turns look artificially fast.
        // For a cold summon this is dominated by uncached first-turn prompt
        // processing, so it isolates that cost from the whole-turn duration
        // `modelTurnDurationMetric` already records.
        if (
          !sink.ttftRecorded &&
          sink.modelTurnStartMs > 0 &&
          (msg.type === "text_delta" || msg.type === "text")
        ) {
          sink.ttftRecorded = true;
          const ttftMs = Date.now() - sink.modelTurnStartMs;
          this.deps.turnUsage.firstTextProduced({
            model: this.modelSession.model,
            agentName: this.key.agentName,
            isSubagent: this.isSubagent,
            afterMs: ttftMs,
          });
          this.currentModelSpan?.setAttribute("ttft_ms", ttftMs);
        }
        // Deltas are transient increments of an in-flight block; the complete
        // block still follows. Fast-path them straight to the sink: no
        // span-translator capture, no per-delta DB touch, no metrics.
        if (isTransientDelta(msg)) {
          // A subagent call publishes `subagent_start` instead of its
          // `tool_use`, so its input preview would reference nothing.
          if (msg.type === "tool_input_delta" && this.subagentToolNames.has(msg.tool)) {
            continue;
          }
          this.publishOutbound(sink, msg);
          continue;
        }
        // Capture every block (including subagent tool_results we'll drop
        // from the sink below) for the per-turn span translator. The
        // translator runs on terminal and needs the full block stream to
        // reconstruct rounds and tool pairs.
        sink.blocks.push({ block: msg, tsMs: Date.now() });
        if (
          this.structuredOutputValidator &&
          msg.type === "tool_result" &&
          toolResultSuspendsTurn(msg.output)
        ) {
          sink.outputSchemaSuspended = true;
        }
        this.trackTurnMetrics(msg);
        await this.touchSession();

        if (msg.type === "tool_use" && this.subagentToolNames.has(msg.tool)) {
          sink.pendingSubagentToolUses.set(msg.id, msg);
          this.maybePublishSubagentStart(sink, msg.id);
          continue;
        }
        if (msg.type === "tool_result") {
          const linked = sink.subagentCallsByToolUse.get(msg.toolUseId);
          if (linked) {
            const completion = await linked.call.outcome;
            const common = {
              type: "subagent_result" as const,
              toolUseId: msg.toolUseId,
              agentName: linked.call.subagent,
              sessionId: linked.call.sessionId,
              turnId: linked.call.turnId,
              ...(msg.endedAt ? { endedAt: msg.endedAt } : {}),
            };
            this.publishOutbound(
              sink,
              completion.status === "completed"
                ? { ...common, status: completion.status, output: completion.output }
                : { ...common, status: completion.status, error: completion.error },
            );
            continue;
          }
          const pendingUse = sink.pendingSubagentToolUses.get(msg.toolUseId);
          if (pendingUse) {
            sink.pendingSubagentToolUses.delete(msg.toolUseId);
            this.publishOutbound(sink, pendingUse);
          }
        }
        let outbound: AgentEvent = validateProviderStructuredResult(
          msg,
          this.structuredOutputValidator,
          sink.outputSchemaSuspended,
        );

        if (outbound.type === "error" && outbound.code === "auth_revoked") {
          // The provider process/session may have cached the rejected
          // credential. Even after the guardian signs in again, never send a
          // later turn through this backend; reopen it with fresh auth state.
          this.modelSessionAvailable = false;
          if (session.providerId === "openai" || session.providerId === "anthropic") {
            outbound = { ...outbound, provider: session.providerId };
          }
        }

        this.publishOutbound(sink, outbound);

        if (isTerminalEvent(outbound)) {
          // The branch action becomes available when turn_end is published.
          // Persist the provider-native anchor first so an immediate click can
          // never fall back to (or race with) a later model-thread head.
          if (outbound.type === "result") {
            const interrupted =
              turnStatus({ terminal: outbound, stoppedByRome: sink.lifecycleInterrupted }) ===
              "interrupted";
            if (!interrupted && sink.platformReceipt && session.providerId !== "opencode")
              await this.platformConsumed(sink);
            if (!interrupted) this.lastPosition = position;
            await this.persistTurn(
              session,
              sink.turnId,
              reasoningEffort,
              interrupted ? undefined : position,
              outbound.accounting?.context?.usedTokens,
            );
            if (sink.carriesContinuation) this.continuationPending = false;
            if (sink.carriesDeviceRules) this.deviceRulesDropped = false;
            if (sink.carriesHandoff) {
              this.handoff = undefined;
              this.carriesMessages = undefined;
              this.carriesActions = false;
            }
            if (sink.sentHeaders) this.sentHeaders = sink.sentHeaders;
            const used = outbound.accounting?.context?.usedTokens;
            // A compaction, which the provider reports, or less context than
            // the turn before, may have dropped the headers the thread read.
            const shrank =
              used !== undefined &&
              this.lastContextTokens !== undefined &&
              used < this.lastContextTokens;
            if (sink.contextCompactions || shrank) {
              this.sentHeaders = new Map();
              this.deviceRulesDropped = true;
            }
            if (used !== undefined) this.lastContextTokens = used;
            if (this.contextLimitTokens && used !== undefined && used >= this.contextLimitTokens) {
              this.onContextFull?.();
            }
          }
          // Use `outbound` (not `msg`) so provider-output validation is
          // reflected in span status and the turn_end bracket. The turn_end
          // bracket ships after the spans close, so the trace contract is
          // complete by the time consumers observe the end of the turn.
          this.finalizeTurn(sink, outbound);
        }
      }
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
      this.log.warn("agent session events loop ended", {
        sessionId: this.sessionId,
        provider: session.providerId,
        error: failure,
      });
    } finally {
      if (this.replacingModelSession === session || this.modelSession !== session) return;
      const sink = this.currentSink;
      this.inputs.close();
      // The loop died on an error while nobody is closing the session: the
      // provider process would otherwise keep running with no owner.
      if (failure !== undefined && !this.closing) {
        session.close().catch((err) => {
          this.log.warn("modelSession close after events loop failure threw", {
            sessionId: this.sessionId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
      if (sink && !sink.done) {
        this.failTurn(sink, failure ?? "session closed mid-turn");
      }
      this.status = "closed";
      this.emitStatus();
      this.onClosed();
    }
  }

  private logCompaction(
    event: ModelContextCompactedEvent,
    session: Pick<ModelSession, "providerId" | "model">,
    sessionId: string,
    turnId: string,
  ): void {
    this.log.info("provider_session.compacted", {
      sessionId,
      agentName: this.key.agentName,
      turnId,
      provider: session.providerId,
      model: session.model,
      ...(event.beforeTokens !== undefined ? { beforeTokens: event.beforeTokens } : {}),
      ...(event.afterTokens !== undefined ? { afterTokens: event.afterTokens } : {}),
    });
  }

  /** The context the thread was left at by the last turn that reported one. */
  get contextTokens(): number | undefined {
    return this.lastContextTokens;
  }

  /**
   * The handoff of a renewal for a full context, written while the session
   * stays live and answers what comes: on a branch of its thread at the
   * latest turn, so the thread never reads the request, or by the fallback
   * when no turn left a place to branch at. Null when none was written, or
   * `signal` dropped it as stale. docs/concepts/sessions.md#handoff
   */
  async writeContextHandoff(
    handoffs: RenewalHandoffs,
    signal: AbortSignal,
  ): Promise<string | null> {
    if (signal.aborted || openCodeCandidate(this.selectionId)) return null;
    const at = this.lastPosition;
    return await writeRenewalHandoff(
      {
        retired: this.session,
        agentName: this.key.agentName,
        chatId: this.chatId,
        systemPrompt: this.systemPrompt,
        workingDir: this.workingDir,
        env: {},
        thread: at ? { kind: "branch", at, lifetime: "ephemeral" } : null,
        background: true,
        signal,
      },
      {
        handoffs,
        modelResolver: this.deps.modelResolver,
        turnUsage: this.deps.turnUsage,
        log: this.log,
      },
    );
  }

  // Setup, context and folder renewals may follow a reset. A change
  // of provider must not read across the generation that reset started.
  private async lastReset(): Promise<Date | undefined> {
    let current = this.session;
    const seen = new Set<string>();
    while (!seen.has(current.id)) {
      seen.add(current.id);
      const previous = await this.deps.sessionRepository.predecessorOf(current.id);
      if (!previous) return undefined;
      const reason = previous.supersededFor ?? "reset";
      // The successor records whether the reset carried anything. The
      // active agent policy may have changed since that renewal.
      if (
        current.handoff === null &&
        (reason === "daily" || reason === "idle" || reason === "reset")
      )
        return current.createdAt;
      current = previous;
    }
    throw new Error("Invalid session renewal chain");
  }

  /**
   * The handoff sections of the continuation notice, with the open tasks and
   * recent messages read now. Undefined when the session carries neither a
   * handoff nor the recent messages, or the turn is in no chat. A failed read
   * leaves out what it would add.
   */
  private async handoffSectionsFor(sink: TurnSink): Promise<string[] | undefined> {
    const handoffs = this.deps.handoffs;
    if ((!this.handoff && !this.carriesMessages) || !handoffs || !sink.romeSessionId) {
      return undefined;
    }
    sink.carriesHandoff = true;
    const failed = (err: unknown) => {
      this.log.warn("session_handoff.context_failed", {
        sessionId: this.sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return { openTasks: null, recent: [] };
    };
    const chatId = sink.romeSessionId;
    const since = this.carriesActions ? await this.lastReset() : undefined;
    const actions = () =>
      this.carriesActions && handoffs.executedActions
        ? handoffs.executedActions(chatId, since).catch(() => null)
        : null;
    if (this.carriesMessages === "held") {
      const held = await this.heldByPredecessor().catch(() => null);
      const bounded = this.carriesActions || this.modelSession.providerId === "opencode";
      // A transcript-only rotation writes no note. Its timestamp is not
      // a history boundary: the earlier thread may itself have carried chat.
      if (held && (!bounded || held.handoff)) {
        const context = await handoffs
          .context(
            sink.romeSessionId,
            sink.turnId,
            bounded ? { recentSince: held.since } : held.since,
          )
          .catch(failed);
        // A cold retry of a light successor can have a different
        // destination from the one the setup check ran for.
        const limit = handoffs.contextLimitTokens;
        const fits = !limit || replayTokens(held.handoff, context.recent) <= lightHandoffCap(limit);
        return handoffSections(held.handoff, context, {
          all: fits && !bounded,
          executedActions: await actions(),
        });
      }
    }
    const [context, executedActions] = await Promise.all([
      handoffs
        .context(sink.romeSessionId, sink.turnId, since ? { recentSince: since } : undefined)
        .catch(failed),
      actions(),
    ]);
    return handoffSections(this.handoff ?? null, context, { executedActions });
  }

  /**
   * Records a thread that replaced the recorded one of the same provider as
   * its first turn starts. The turn may fail, and the next open must still
   * resume the thread that read its input rather than the old one.
   */
  private async recordReplacedThread(session: ModelSession): Promise<void> {
    const threadId = session.modelThreadId;
    if (!threadId || this.session.provider !== session.providerId) return;
    if (this.session.modelThreadId === threadId) return;
    this.session.continueInThread(threadId);
    await this.touchSession();
  }

  /**
   * The thread moved to another provider, or the old one retired (see `needsNewThread`),
   * and the new thread has seen none of the chat.
   * Its first turn carries the chat's recent text messages (the guardian's
   * whole, long agent replies cut), its open tasks and the continuation
   * notice, for every agent. When the old provider can still run, the old
   * model first writes a handoff note on its own thread, while the chat says
   * it is tidying up. When it cannot, the first turn carries the tools the
   * latest turns called instead, so the new model does not redo them. A
   * retired thread is never asked: after a login change its turn would be
   * billed to the login the chat left, and a thread too large to send would
   * fail again. Tool results are not carried.
   * docs/concepts/sessions.md#continuation
   */
  async carryChatAcrossProviders(
    { threadRetired, outgoing }: { threadRetired: boolean; outgoing?: ProviderId },
    openingSignal?: AbortSignal,
  ): Promise<void> {
    const chatId = this.threadContext?.romeSessionId;
    if (this.isSubagent || this.config.codeBacked || !this.deps.handoffs || !chatId) return;
    this.carriesMessages = "recent";
    const old = this.session;
    // Switching a separately billed route must not start a hidden turn on
    // the previous account. Use the existing message and action history.
    if (
      outgoing === "opencode" ||
      old.provider === "opencode" ||
      this.modelSession.providerId === "opencode" ||
      openCodeCandidate(this.selectionId)
    ) {
      this.carriesActions = true;
      const held = await heldBy(this.deps.sessionRepository, old).catch(() => null);
      this.handoff ||= held?.handoff ?? undefined;
      return;
    }
    const handoff = new AbortController();
    this.switchingHandoff = handoff;
    const oldRuns =
      !threadRetired && old.provider && old.model && old.modelThreadId
        ? await this.deps.modelResolver
            .resolve({ kind: "exact", providerId: old.provider as ProviderId, model: old.model })
            .then(
              (resolution) => resolution.modelProvider.id === old.provider,
              () => false,
            )
        : false;
    if (!oldRuns) {
      this.carriesActions = true;
      return;
    }
    const note = await writeRenewalHandoff(
      {
        retired: old,
        signal: openingSignal ? AbortSignal.any([openingSignal, handoff.signal]) : handoff.signal,
        agentName: this.key.agentName,
        chatId,
        systemPrompt: this.systemPrompt,
        workingDir: this.workingDir ?? "",
        env: {},
      },
      {
        handoffs: this.deps.handoffs,
        modelResolver: this.deps.modelResolver,
        turnUsage: this.deps.turnUsage,
        log: this.log,
      },
    ).catch(() => null);
    if (note) this.handoff = note;
    else this.carriesActions = true;
  }

  /**
   * What the session this one replaced on a setup change held: the handoff
   * it started from, if any, and the chat's messages since it opened. A run
   * of light renewals counts as one session.
   */
  private async heldByPredecessor(): Promise<{ handoff: string | null; since: Date } | null> {
    const retired = await this.deps.sessionRepository.predecessorOf(this.sessionId);
    return retired ? await heldBy(this.deps.sessionRepository, retired) : null;
  }

  /**
   * Emit the sink's turn_start exactly once. The normal path calls this at
   * turn open in runOneTurn; failure paths that terminate a turn that never
   * started (session closed, startTurn threw) call it from failTurn so every
   * stream is bracketed: turn_start first, turn_end last.
   */
  private ensureTurnStart(sink: TurnSink): void {
    if (sink.turnStartEmitted) return;
    sink.turnStartEmitted = true;
    const renewal = this.renewalPending;
    this.renewalPending = undefined;
    this.publishOutbound(sink, {
      type: "turn_start",
      turnId: sink.turnId,
      sessionId: this.sessionId,
      userPrompt: sink.userPrompt,
      ...(renewal ? { sessionRenewal: renewal } : {}),
    });
  }

  /** Emit the turn_end bracket. `terminal` determines the status. */
  private publishTurnEnd(sink: TurnSink, terminal: TurnResultEvent | TurnErrorEvent): void {
    // Turns that fail before dispatchTurnStarted have no start timestamp;
    // report 0 rather than a since-epoch wall clock.
    const startMs = sink.lifecycleStartedAtMs;
    this.publishOutbound(sink, {
      type: "turn_end",
      turnId: sink.turnId,
      status: turnStatus({ terminal, stoppedByRome: sink.lifecycleInterrupted }),
      durationMs: startMs === undefined ? 0 : Date.now() - startMs,
    });
  }

  /**
   * Close the current turn's model + agent spans against the terminal block.
   * Stamps accounting attrs on the per-turn model.turn span and ends it
   * before the sink, so observers see attrs by the time the turn boundary
   * ships. Runs on the normal terminal path (runEventsLoop) and on
   * synthetic-error exits (failTurn), so a failed turn's spans carry ERROR
   * status instead of being closed as OK by runOneTurn's safety net.
   */
  private finalizeTurnSpans(sink: TurnSink, outbound: TurnResultEvent | TurnErrorEvent): void {
    const modelSpan = this.currentModelSpan;
    if (modelSpan) {
      const accounting = outbound.accounting;
      if (accounting) {
        const u = accounting.usage;
        modelSpan.setAttributes({
          input_tokens: u.inputTokens ?? 0,
          output_tokens: u.outputTokens ?? 0,
          cache_read_input_tokens: u.cacheReadTokens ?? 0,
          cache_creation_input_tokens: u.cacheWriteTokens ?? 0,
          ...(accounting.context
            ? {
                context_used_tokens: accounting.context.usedTokens,
                ...(accounting.context.windowTokens !== undefined
                  ? { context_window_tokens: accounting.context.windowTokens }
                  : {}),
                ...(accounting.context.remainingTokens !== undefined
                  ? { context_remaining_tokens: accounting.context.remainingTokens }
                  : {}),
              }
            : {}),
          ...(accounting.costUsd !== undefined ? { estimated_cost_usd: accounting.costUsd } : {}),
          ...(accounting.stopReason ? { stop_reason: accounting.stopReason } : {}),
          ...(accounting.numTurns !== undefined ? { num_turns: accounting.numTurns } : {}),
        });
        // Prompt-cache outcome: a cold session (no reuse) reads nothing from the
        // cache and pays full prompt-processing latency on turn one. Tracking
        // hit/miss across many turns confirms whether summon's fresh-key opens
        // are consistently cache-cold vs. the warm guardian thread.
        this.deps.turnUsage.promptCacheChecked({
          model: this.modelSession.model,
          isSubagent: this.isSubagent,
          hit: (u.cacheReadTokens ?? 0) > 0,
        });
      }
      if (sink.contextCompactions) {
        modelSpan.setAttribute("context_compactions", sink.contextCompactions);
      }
      if (outbound.type === "error") {
        modelSpan.setStatus({ code: SpanStatusCode.ERROR, message: outbound.error });
      } else {
        modelSpan.setStatus({ code: SpanStatusCode.OK });
      }
      // Reconstruct per-round and per-tool spans from the captured
      // block stream BEFORE we end `model.turn`, so the child spans
      // close while `modelSpan` is still recording. Pure-function;
      // any unexpected shape in `blocks` produces no spans rather
      // than blowing up the turn.
      const turnCtx = this.currentTurnCtx;
      if (turnCtx) {
        try {
          translateTurnSpans({
            blocks: sink.blocks,
            modelSpan,
            turnCtx,
            modelTurnStartMs: sink.modelTurnStartMs,
            terminalTsMs: Date.now(),
            romeAttrs: sink.romeAttrs,
          });
        } catch (err) {
          this.log.warn("turn-span translator threw", {
            error: err instanceof Error ? err.message : String(err),
            sessionId: this.sessionId,
            turnId: sink.turnId,
          });
        }
      }
      modelSpan.end();
      this.currentModelSpan = null;
    }
    // End the agent span here too so the trace contract is complete
    // before consumers' for-await loops drain. runOneTurn's finally
    // path is idempotent against this.
    const agentSpan = this.currentAgentSpan;
    if (agentSpan) {
      agentSpan.setAttributes({
        "session.is_new": this.isNewSession,
        tool_call_count: this.currentTurnToolCallCount,
        skill_written: this.currentTurnSkillWritten,
      });
      if (outbound.type === "error") {
        agentSpan.setStatus({ code: SpanStatusCode.ERROR, message: outbound.error });
      } else {
        agentSpan.setStatus({ code: SpanStatusCode.OK });
      }
      agentSpan.end();
      this.currentAgentSpan = null;
      this.deps.turnUsage.turnTimed(this.key.agentName, Date.now() - this.currentTurnStartMs);
    }
    this.currentTurnCtx = null;
  }

  private finalizeTurn(sink: TurnSink, terminal: TurnResultEvent | TurnErrorEvent): void {
    // The provider has answered the check by now: the account learned it.
    sink.endLimitCheck?.();
    if (this.currentSink === sink) {
      this.finalizeTurnSpans(sink, terminal);
    }
    // A turn that stopped before the provider named the thread leaves nothing
    // behind, so the next turn starts a thread that has seen no context.
    if (
      (sink.lifecycleInterrupted || terminal.type === "error") &&
      this.modelSession.modelThreadId === undefined
    ) {
      this.threadContextInjected = false;
      this.threadsRead = new Map();
    }
    this.publishTurnEnd(sink, terminal);
    this.dispatchTurnFinished(sink, terminal);
    this.recordTurnUsage(sink, terminal);
    this.closeSink(sink);
  }

  private recordTurnUsage(sink: TurnSink, terminal: TurnResultEvent | TurnErrorEvent): void {
    if (sink.usageRecorded) return;
    sink.usageRecorded = true;
    const accounting = terminal.accounting;
    this.deps.turnUsage.turnEnded({
      turnId: sink.turnId,
      romeSessionId: sink.romeSessionId,
      sessionKind: this.kind,
      agentName: this.key.agentName,
      status: turnStatus({ terminal, stoppedByRome: sink.lifecycleInterrupted }),
      provider: this.modelSession.providerId,
      model: this.modelSession.model,
      loginKind: sink.loginKind,
      providerTurnId: sink.modelTurnId,
      accounting,
      durationMs:
        sink.lifecycleStartedAtMs === undefined
          ? accounting?.durationMs
          : Date.now() - sink.lifecycleStartedAtMs,
      finishedAt: new Date(),
    });
  }

  /**
   * Terminate a turn on a failure path: publish the error block, then bracket
   * and close the turn.
   */
  private failTurn(sink: TurnSink, error: string | ModelResolutionErrorPayload): void {
    const terminal: TurnErrorEvent =
      typeof error === "string" ? { type: "error", error } : { type: "error", ...error };
    this.ensureTurnStart(sink);
    this.publishOutbound(sink, terminal);
    this.finalizeTurn(sink, terminal);
  }

  private mayCall(actionName: string): boolean {
    return this.deps.actions.permits(this.liveTurn, actionName);
  }

  /**
   * Records the session's activity. Best-effort: a failed write must not end
   * the turn. The save throws before it marks the session saved, so the
   * change stays queued for the next save.
   */
  private async touchSession(): Promise<void> {
    this.session.touch();
    try {
      await this.deps.sessionRepository.save(this.session);
    } catch (err) {
      this.log.warn("failed to touch session", {
        sessionId: this.sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Records what the turn ran on: the provider, its native thread, the
   * concrete model (the session model pin), the applied effort, and the
   * turn's checkpoint, so a fork can branch at it. An interrupted turn has no
   * checkpoint to branch at. The checkpoint is written before `turn_end` is
   * published, so an immediate branch never falls back to a later thread head.
   */
  private async persistTurn(
    session: ModelSession,
    turnId: string,
    reasoningEffort: string | undefined,
    position: ModelPosition | undefined,
    contextTokens?: number,
  ): Promise<void> {
    try {
      // A swapped turn's model lives only in that turn: the row keeps the
      // model it named before (none when the turn moved it to another
      // provider's thread), and the pin stays as it was, so the next turn and
      // a cold resume resolve what they would have without the swap.
      const swapped = this.runsOneTurnSelection;
      const forgotten = this.pinForgotten || (this.autoPicked && session.providerId === "opencode");
      this.pinForgotten = false;
      const model = forgotten
        ? undefined
        : !swapped
          ? session.model
          : this.session.provider === session.providerId
            ? (this.session.model ?? undefined)
            : undefined;
      this.session.recordTurn({
        provider: session.providerId,
        modelThreadId: session.modelThreadId,
        model,
        reasoningEffort,
        checkpoint: position ? { turnId, checkpointId: position.checkpointId } : undefined,
        ...(contextTokens !== undefined ? { contextTokens } : {}),
      });
      await this.deps.sessionRepository.save(this.session);
      // The pin becomes readable only once recorded: later turns of this live
      // session now resolve exactly this model, matching what a cold resume
      // of the row would do.
      if (forgotten) this.sessionPin = undefined;
      else if (!swapped) {
        this.sessionPin = { providerId: session.providerId, model: session.model };
      }
    } catch (err) {
      this.log.warn("failed to persist session turn", {
        sessionId: this.sessionId,
        turnId,
        provider: session.providerId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Leave a completed fork behind as its own resumable conversation: an
   * agent-session row keyed by the fork's channel-thread key and pinned to the
   * model thread the fork actually ran on.
   *
   * Best-effort by construction. The fork's answer has already been delivered,
   * so a failed write costs only continuability and must never surface as a
   * turn error. A provider that hands back no thread id has nothing to resume,
   * so the fork stays one-shot rather than getting a row that cannot open.
   */
  private async persistForkThread(
    channelThreadKey: string,
    forkSessionId: string,
    forkSession: ModelSession,
    reasoningEffort: string | undefined,
  ): Promise<void> {
    const modelThreadId = forkSession.modelThreadId;
    if (!modelThreadId) {
      this.log.info("fork thread not persisted: provider exposed no thread id", {
        sessionId: this.sessionId,
        forkSessionId,
        provider: forkSession.providerId,
      });
      return;
    }
    try {
      const fork = Session.create(this.key.agentName, {
        // The fork's chat and its turn's events already carry the id the
        // fork minted when its turn started.
        deprecatedId: forkSessionId,
        continuityKey: channelThreadKey,
        workingDir: this.workingDir,
      });
      fork.recordTurn({
        provider: forkSession.providerId,
        modelThreadId,
        model: forkSession.model,
        reasoningEffort,
      });
      await this.deps.sessionRepository.add(fork);
    } catch (err) {
      this.log.warn("failed to persist fork thread; the branch stays one-shot", {
        sessionId: this.sessionId,
        forkSessionId,
        channelThreadKey,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private publishOutbound(sink: TurnSink, msg: AgentEvent): StreamAgentEvent {
    const outbound: StreamAgentEvent = { ...msg, agent: this.key.agentName };
    this.publishToSink(sink, outbound);
    return outbound;
  }

  private publishToSink(sink: TurnSink, msg: StreamAgentEvent): void {
    if (sink.done) return;
    if (!sink.saidTerminal && (msg.type === "result" || msg.type === "error")) {
      sink.saidTerminal = msg;
    }
    sink.writer.record(msg);
  }

  private trackTurnMetrics(msg: AgentEvent | StreamAgentEvent): void {
    if (msg.type !== "tool_use") return;
    this.currentTurnToolCallCount++;
    if (
      (msg.tool === "Edit" || msg.tool === "Write") &&
      String((msg.input as Record<string, unknown>)?.file_path ?? "").includes("/skills/")
    ) {
      this.currentTurnSkillWritten = true;
    }
  }

  private closeSink(sink: TurnSink): void {
    if (sink.done) return;
    sink.done = true;
    sink.writer.end({ terminal: sink.saidTerminal, stoppedByRome: sink.lifecycleInterrupted });
    this.clearSubagentLinks(sink);
    if (this.currentSink === sink) {
      this.currentSink = null;
    }
    this.lastActiveAt = Date.now();
    this.status = "idle";
    this.currentTurnId = undefined;
    this.emitStatus();
    // A turn the provider finished before the stop reached it completed, so its
    // inputs are not handed on as interrupted work. Nor are a turn's the
    // guardian stopped: a later `now` input is not a request to redo them.
    this.inputs.finish(
      sink.turnId,
      turnStatus({ terminal: sink.saidTerminal, stoppedByRome: false }) === "completed" ||
        sink.stoppedByGuardian,
      sink.stoppedByGuardian,
    );
  }

  private clearSubagentLinks(sink: TurnSink): void {
    if (sink.subagentLinksCleared) return;
    sink.subagentLinksCleared = true;
    for (const { key } of sink.subagentCallsByToolUse.values()) {
      this.deps.subagentCalls?.forget(key);
    }
  }

  private dispatchTurnStarted(sink: TurnSink, input: AgentTurnInput): void {
    const startedAtMs = Date.now();
    const startedAt = new Date(startedAtMs).toISOString();
    sink.lifecycleStartedAtMs = startedAtMs;
    sink.lifecycleStartedAt = startedAt;
    this.deps.turnLifecycle.started(
      {
        type: "agent-turn-started",
        version: 1,
        turn: createAgentTurnRef({
          sessionId: this.sessionId,
          turnId: sink.turnId,
          agentName: this.key.agentName,
          channelThreadKey: this.key.channelThreadKey,
          threadContext: sink.threadContext ?? this.threadContext,
          parent: sink.lifecycleParent,
        }),
        timing: { startedAt },
        input: {
          promptLength: input.prompt.length,
        },
      },
      originOf(sink),
    );
  }

  private dispatchTurnFinished(sink: TurnSink, terminal?: StreamAgentEvent): void {
    if (sink.lifecycleFinishDispatched) return;
    if (!sink.lifecycleStartedAt || sink.lifecycleStartedAtMs === undefined) {
      // A turn that failed before it started, such as on a model that cannot
      // be resolved, has no finished event; in-process listeners still hear.
      if (terminal?.type === "error") {
        sink.lifecycleFinishDispatched = true;
        this.deps.turnLifecycle.couldNotStart({
          turn: createAgentTurnRef({
            sessionId: this.sessionId,
            turnId: sink.turnId,
            agentName: this.key.agentName,
            channelThreadKey: this.key.channelThreadKey,
            threadContext: sink.threadContext ?? this.threadContext,
            parent: sink.lifecycleParent,
          }),
          error: terminal.error,
          failure: failureFieldsOf(terminal),
        });
      }
      return;
    }
    sink.lifecycleFinishDispatched = true;

    const finishedAtMs = Date.now();
    const finishedAt = new Date(finishedAtMs).toISOString();
    const startedAt = sink.lifecycleStartedAt ?? finishedAt;
    const durationMs =
      sink.lifecycleStartedAtMs === undefined ? 0 : finishedAtMs - sink.lifecycleStartedAtMs;
    const ending: TurnEnding = {
      terminal: terminal?.type === "result" || terminal?.type === "error" ? terminal : undefined,
      stoppedByRome: sink.lifecycleInterrupted,
    };

    this.deps.turnLifecycle.ended(
      {
        type: "agent-turn-finished",
        version: 1,
        turn: createAgentTurnRef({
          sessionId: this.sessionId,
          turnId: sink.turnId,
          agentName: this.key.agentName,
          channelThreadKey: this.key.channelThreadKey,
          threadContext: sink.threadContext ?? this.threadContext,
          parent: sink.lifecycleParent,
        }),
        timing: buildRequiredTiming({
          startedAt,
          finishedAt,
          durationMs,
        }),
        ...endedTurn(ending, this.modelSession.providerId),
        metrics: {
          toolCallCount: this.currentTurnToolCallCount,
          skillWritten: this.currentTurnSkillWritten,
        },
        // A `now` input stopped it, not its owner: the next turn carries its work.
        ...(sink.lifecycleInterrupted && !sink.stoppedByGuardian ? { handedOn: true } : {}),
      },
      originOf(sink),
    );
  }

  async canForkAt(position: { provider: string; modelThreadId: string }): Promise<boolean> {
    const { providerId, modelThreadId, needsNewThread } = this.modelSession;
    if (
      needsNewThread ||
      (providerId === "opencode" && this.modelSession.model !== this.selectedOpenCodeModel()) ||
      position.provider !== providerId ||
      position.modelThreadId !== modelThreadId
    ) {
      return false;
    }
    if (this.config.codeBacked) return true;
    if (providerId === "opencode")
      this.verifyOpenCodeDispatch(this.modelSession, this.selectedOpenCodeModel());
    const request = this.modelRequest();
    if (request.kind === "exact" || request.providerId) {
      return request.providerId === position.provider;
    }
    const resolution = await this.deps.modelResolver.resolve(request);
    return resolution.modelProvider.id === position.provider;
  }

  /**
   * Runs a forked turn, which is found by id like any other turn but cannot be
   * stopped: it runs until its stream ends or its reader stops reading.
   */
  async *fork(input: ForkedAgentTurnInput): AsyncIterable<StreamAgentEvent> {
    let writer: TurnWriter | undefined;
    let said: TurnResultEvent | TurnErrorEvent | undefined;
    try {
      for await (const event of this.forkedTurnEvents(input)) {
        if (!writer && event.type === "turn_start") {
          const forked = createTurn(event.turnId, null);
          writer = forked.writer;
          this.turns.add(forked.turn);
        }
        if (!said && (event.type === "result" || event.type === "error")) said = event;
        writer?.record(event);
        yield event;
      }
    } finally {
      writer?.end({ terminal: said, stoppedByRome: false });
    }
  }

  private async *forkedTurnEvents(input: ForkedAgentTurnInput): AsyncIterable<StreamAgentEvent> {
    if (this.status === "closed") {
      throw new Error(`AgentSession ${this.sessionId} is closed`);
    }
    // A fork may wait behind a source turn. A provider and thread ID
    // alone do not distinguish two models served by the same adapter.
    const expectedRoute =
      input.expectedOpenCodeRoute === undefined
        ? this.selectedOpenCodeModel()
        : (input.expectedOpenCodeRoute ?? undefined);
    const verifyRoute = () => {
      if (expectedRoute !== this.selectedOpenCodeModel())
        throw new Error("The chat model changed before this fork started.");
    };
    this.activeForkedTurnCount++;
    this.lastActiveAt = Date.now();
    // Forked turns bracket their stream like regular turns; the ids are
    // minted here because no startTurn is involved. No per-turn session_init
    // is synthesized: that re-emission is an ordinary-turn compatibility
    // shim slated for removal (step 2 of the stream-shape cleanup), and
    // forked-stream consumers read identity off turn_start.
    const forkSessionId = uuidv7();
    this.activeForkSessionIds.add(forkSessionId);
    const turnId = uuidv7();
    const startMs = Date.now();

    // Bracketing invariant: once turn_start is out, the stream must end
    // with a terminal block followed by turn_end — even when fork setup
    // rejects, the fork throws mid-stream, or its event stream ends without
    // a terminal. Mirror the failTurn handling of regular turns by
    // synthesizing the error terminal here.
    let forkSession: ModelSession | undefined;
    let opening: ForkOpening | undefined;
    let sourceLoginKind: ModelLoginKind | undefined;
    let forkLoginKind: ModelLoginKind | undefined;
    let forkModelTurnId: string | undefined;
    let forkReasoningEffort: string | undefined;
    let disposeForkResources: (() => Promise<void>) | undefined;
    let status: "completed" | "interrupted" | "error" = "completed";
    let terminalSeen = false;
    let terminalAccounting: TurnResultEvent["accounting"];
    let outputSchemaSuspended = false;
    // Assigned inside the mutex below, after ensureModelSessionForTurn() may
    // have replaced this.modelSession. See the guard in the `finally`.
    let sourceModelThreadId: string | undefined;
    try {
      // Enter the cleanup scope before publishing turn_start. If a caller
      // detaches immediately after that first event, iterator.return() must
      // still release the source-session lease below.
      yield {
        type: "turn_start",
        turnId,
        sessionId: forkSessionId,
        userPrompt: input.prompt,
        agent: this.key.agentName,
      };
      try {
        // The forked turn's tier, settled once and kept like any turn's.
        const forkTier = tierOf(input.actor, input.tierSource, (id) => this.turnTiers.tierOf(id));
        try {
          this.turnTiers.record({ turnId, sessionId: forkSessionId, tier: forkTier });
        } catch (error) {
          this.log.warn("the forked turn's tier could not be kept", {
            turnId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        // The resolver may have moved the source to another model; forks take
        // the same gate as ordinary turns before reading it. Keep the lock only
        // through descriptor creation so the independent fork does not block
        // later source turns.
        const { modelProvider, forkOpen, outbound } = await this.turnMutex.runExclusive(
          async () => {
            if (this.status === "closed") {
              throw new Error(`AgentSession ${this.sessionId} is closed`);
            }
            verifyRoute();
            await this.ensureModelSessionForTurn();
            verifyRoute();
            const sourceModelSession = this.modelSession;
            if (
              (sourceModelSession.providerId === "opencode"
                ? sourceModelSession.model
                : undefined) !== expectedRoute
            )
              throw new Error("The fork source is on another model.");
            sourceLoginKind = sourceModelSession.loginKind;
            sourceModelThreadId = sourceModelSession.modelThreadId;
            if (!this.modelProvider) throw new Error("a code-backed agent session cannot fork");
            const forkOpening = openFork(
              {
                providerId: sourceModelSession.providerId,
                modelThreadId: sourceModelSession.modelThreadId,
                lastPosition: this.lastPosition,
                threadContext: this.threadContext,
              },
              input,
              forkSessionId,
            );
            opening = forkOpening;
            const forkModel = input.tier
              ? await this.deps.modelResolver.resolve({
                  kind: "tier",
                  tier: input.tier,
                  providerId: sourceModelSession.providerId,
                })
              : undefined;
            // One serialized outbound stream for the whole forked turn: the
            // provider-event pump below and out-of-band emitters (exact-mode
            // subagent relays) push concurrently; the drain
            // loop yields in arrival order. A provider stream failure becomes the
            // turn's terminal error block, preserving the bracketing invariant.
            const outbound = new ForkStreamQueue();
            const forkOpen = await this.buildForkOpenParams({
              opening: forkOpening,
              forkSessionId,
              forkTurnId: turnId,
              ...(input.actor ? { actor: input.actor } : {}),
              tier: forkTier,
              model: forkModel?.model ?? sourceModelSession.model,
              emit: (msg) => outbound.push(msg),
            });
            return { modelProvider: this.modelProvider, forkOpen, outbound };
          },
        );
        disposeForkResources = forkOpen.dispose;
        verifyRoute();
        forkSession = await modelProvider.openSession(forkOpen.params);
        verifyRoute();
        forkLoginKind = forkSession.loginKind;
        // A limited fork opens with its tier line, as any limited turn does.
        const forkTierBlock = turnTierBlock(forkTier);
        this.verifyOpenCodeDispatch(forkSession, expectedRoute);
        await forkSession.sendUserInput({
          text: forkTierBlock ? `${forkTierBlock}\n\n${input.prompt}` : input.prompt,
          reasoningEffort: input.reasoningEffort,
        });
        const providerEvents = forkSession.events;
        void (async () => {
          try {
            for await (const event of providerEvents) {
              if (event.type === "model_turn_started") {
                forkModelTurnId = event.modelTurnId;
                continue;
              }
              if (event.type === "model_context_compacted") {
                if (forkSession) this.logCompaction(event, forkSession, forkSessionId, turnId);
                continue;
              }
              const { msg, reasoningEffort } = splitProviderFacts(event);
              if (msg.type === "result" || msg.type === "error") {
                forkReasoningEffort = reasoningEffort;
                this.deps.turnUsage.modelTurnAccounted(msg.accounting, this.attribution);
              }
              const projected = await forkOpen.projectProviderMessage(msg);
              for (const event of projected) outbound.push(event);
              if (projected.some(isTerminalEvent)) break;
            }
          } catch (err) {
            outbound.push({
              type: "error",
              error: err instanceof Error ? err.message : String(err),
            });
          }
          outbound.end();
        })();
        for await (const msg of outbound) {
          if (
            this.structuredOutputValidator &&
            msg.type === "tool_result" &&
            toolResultSuspendsTurn(msg.output)
          ) {
            outputSchemaSuspended = true;
          }
          const out = validateProviderStructuredResult(
            msg,
            this.structuredOutputValidator,
            outputSchemaSuspended,
          );
          const projectedOut = out as StreamAgentEvent;
          // Settle the outcome before yielding the terminal: a consumer that
          // stops on it goes straight to `finally`.
          const terminal = isTerminalEvent(out);
          if (terminal) {
            terminalAccounting = out.accounting;
            status = turnStatus({ terminal: out, stoppedByRome: false });
            terminalSeen = true;
          }
          // Relayed subagent blocks carry the child's agent tag; everything
          // else is this agent's own output.
          yield { ...projectedOut, agent: projectedOut.agent ?? this.key.agentName };
          if (terminal) break;
        }
        if (!terminalSeen) {
          status = "error";
          yield {
            type: "error",
            error: "Forked turn stream ended without a terminal block",
            agent: this.key.agentName,
          };
        }
      } catch (err) {
        status = "error";
        yield {
          type: "error",
          error: err instanceof Error ? err.message : String(err),
          agent: this.key.agentName,
        };
      }
      yield {
        type: "turn_end",
        turnId,
        status,
        durationMs: Date.now() - startMs,
        agent: this.key.agentName,
      };
    } finally {
      // A consumer that abandons the stream before its terminal leaves the
      // turn with no outcome, which the lifecycle vocabulary calls stopped.
      this.deps.turnUsage.turnEnded({
        turnId,
        romeSessionId: forkSessionId,
        sessionKind: "fork",
        agentName: this.key.agentName,
        status: terminalSeen || status !== "completed" ? status : "stopped",
        provider: forkSession?.providerId ?? this.modelSession.providerId,
        model: forkSession?.model ?? this.modelSession.model,
        loginKind: forkSession ? forkLoginKind : sourceLoginKind,
        providerTurnId: forkModelTurnId,
        accounting: terminalAccounting,
        durationMs: Date.now() - startMs,
        finishedAt: new Date(),
      });
      // Before close(): a closed ModelSession no longer reports the thread this
      // needs. `terminalSeen` because `status` starts out "completed", so a
      // consumer that abandons the iterator would otherwise leave a resumable
      // row for a branch that produced nothing.
      if (
        forkSession &&
        opening &&
        !opening.oneShot &&
        keepsFork(opening, {
          completed: terminalSeen && status === "completed",
          modelThreadId: forkSession.modelThreadId,
          sourceModelThreadId,
        })
      ) {
        await this.persistForkThread(
          opening.continuityKey,
          forkSessionId,
          forkSession,
          forkReasoningEffort,
        );
      }
      // Best-effort: turn_end is the stream's true terminal, so a close-time
      // rejection must not escape to the consumer (and this finally also
      // runs when the consumer abandons the iterator early).
      if (forkSession) {
        try {
          await forkSession.close();
        } catch (err) {
          this.log.warn("forked session close failed", {
            sessionId: this.sessionId,
            forkSessionId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      // Fork-owned subagent children must not outlive the forked turn (they
      // live in a per-fork manager the source never sees — see
      // buildForkOpenParams).
      if (disposeForkResources) {
        try {
          await disposeForkResources();
        } catch (err) {
          this.log.warn("forked session child cleanup failed", {
            sessionId: this.sessionId,
            forkSessionId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      this.activeForkedTurnCount = Math.max(0, this.activeForkedTurnCount - 1);
      this.activeForkSessionIds.delete(forkSessionId);
      this.lastActiveAt = Date.now();
      this.emitStatus();
      await this.touchSession();
    }
  }

  addSubagentCall(toolUseId: string, call: SubagentCall): void {
    const sink = this.currentSink;
    if (!sink) throw new Error("Cannot attach a subagent without an active Parent turn");
    sink.subagentCallsByToolUse.set(toolUseId, {
      key: { parentSessionId: this.sessionId, turnId: sink.turnId, toolUseId },
      call,
    });
    this.maybePublishSubagentStart(sink, toolUseId);
  }

  private maybePublishSubagentStart(sink: TurnSink, toolUseId: string): void {
    if (sink.emittedSubagentStarts.has(toolUseId)) return;
    const use = sink.pendingSubagentToolUses.get(toolUseId);
    const linked = sink.subagentCallsByToolUse.get(toolUseId);
    if (!use || !linked) return;
    sink.emittedSubagentStarts.add(toolUseId);
    sink.pendingSubagentToolUses.delete(toolUseId);
    this.publishOutbound(sink, {
      type: "subagent_start",
      toolUseId,
      agentName: linked.call.subagent,
      input: use.input,
      sessionId: linked.call.sessionId,
      turnId: linked.call.turnId,
      ...(use.startedAt ? { startedAt: use.startedAt } : {}),
    });
  }

  /** A retained steer belongs to Claude until sendUserInput adopts it.
   * A refusal at any earlier point must retire the paused stream. */
  private async refuseRoute(turnId: string, input: AgentTurnInput, options?: SendTurnOptions) {
    try {
      if (input.inputId && this.keptSteers.delete(input.inputId)) {
        await this.retireBackend();
        throw new Error(
          "The chat model changed. The previous model may have received this message.",
        );
      }
    } finally {
      await this.inputs.cancelUnsent(turnId);
      await options?.onPlatformInput?.(turnId, "cancelled");
    }
  }

  // Opening a backend and recording submission can both outlast readiness.
  private verifyOpenCodeDispatch(session: ModelSession, expected: string | undefined): void {
    const actual = session.providerId === "opencode" ? session.model : undefined;
    if (actual !== expected || expected !== this.selectedOpenCodeModel())
      throw new ChatRouteChanged();
    if (!actual) return;
    const resolver = this.deps.modelResolver;
    if (!resolver.assertOpenCodeReady) throw new Error("OpenCode readiness is unknown.");
    resolver.assertOpenCodeReady(actual, this.deps.onRomeCredits?.() === true);
  }

  private selectedOpenCodeModel(): string | undefined {
    return this.selectionId
      ? openCodeCandidate(this.selectionId)?.modelId
      : this.sessionPin?.providerId === "opencode"
        ? this.sessionPin.model
        : undefined;
  }

  submit(input: AgentTurnInput, options: SubmitOptions = {}): AgentInputReceipt {
    if (this.status === "closed") throw new Error(`AgentSession ${this.sessionId} is closed`);
    const { priority = "next", onInputStatus, expectedOpenCodeRoute, ...asked } = options;
    // The input's tier is settled here, once: a continuation's from the
    // record of the turn it carries on (docs/design/access.md).
    const tier =
      asked.tier ?? tierOf(asked.actor, asked.tierSource, (id) => this.turnTiers.tierOf(id));
    const route = this.selectedOpenCodeModel();
    if (asked.recoveringInput && route) throw new Error("Cannot recover this turn on OpenCode.");
    if (
      (input.inputId || asked.initiatedBy !== "system") &&
      expectedOpenCodeRoute !== undefined &&
      (expectedOpenCodeRoute ?? undefined) !== route
    )
      throw new ChatRouteChanged();
    // Never combine an unsupported input with a compatible one: the
    // combined prompt has the first input's effort and capabilities.
    const internal = asked.initiatedBy === "system" && !input.inputId;
    if (route && ((!internal && input.reasoningEffort) || input.images?.length))
      throw new OpenCodeInputRefused();
    const turnOptions: SendTurnOptions = {
      ...asked,
      tier,
      openCodeRoute: route,
    };
    // Observe before the queue synchronously stops a superseded turn. A changed
    // scope revokes old callbacks even if another input restores it before delivery.
    const sameScope = this.observeTaskInputScope(turnOptions);
    // The selected route can change while an earlier turn is still running.
    const sameRoute =
      route === (this.modelSession.providerId === "opencode" ? this.modelSession.model : undefined);
    if (
      priority === "now" &&
      sameScope &&
      sameRoute &&
      this.currentSink &&
      !this.currentSink.stoppedByGuardian
    ) {
      this.currentSink.taskInputContinues = true;
    }
    if (!isQueueInput(priority)) {
      const landed = afterLanding(this.turnMutex.isLocked());
      const handle = this.startTurn(input, turnOptions);
      // The turn now holds the session, so the caller's hold ends.
      this.release();
      return {
        ...(input.inputId ? { inputId: input.inputId } : {}),
        turnId: handle.id,
        landed,
        turn: Promise.resolve(handle),
      };
    }
    const receipt = this.inputs.submit(
      { ...input, inputId: input.inputId ?? uuidv7() },
      { ...turnOptions, priority, ...(onInputStatus ? { onInputStatus } : {}) },
    );
    // The queued input now holds the session, so the caller's hold ends.
    this.release();
    // The queue ends its own turn. A system turn (a backend continuation) runs
    // outside the queue, so a `now` input ends it here, unless the input's tier
    // has other tools: then it waits, as it would behind a queue turn.
    const sink = this.currentSink;
    if (
      priority === "now" &&
      sink &&
      !sink.done &&
      sink.turnId !== receipt.turnId &&
      !this.inputs.owns(sink.turnId) &&
      sameRoute &&
      sameTools(tier, sink.tier)
    ) {
      void this.stopRunning(SUPERSEDED_INTERRUPT_REASON, sink.turnId).catch((error) =>
        this.log.warn("superseding the running turn failed", {
          sessionId: this.sessionId,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
    return receipt;
  }

  /**
   * Tells `turnActs` who `sink`'s turn acts for. A failure rejects: the turn
   * must not run as whoever the last turn acted for.
   */
  private async tellTurnActs(sink: TurnSink): Promise<void> {
    const tell = this.deps.turnActs;
    if (!tell || this.isSubagent) return;
    try {
      await tell({
        toolEnv: this.toolEnv,
        ...(sink.actor ? { actor: sink.actor } : {}),
        severalPeople: sink.severalPeople === true,
      });
    } catch (error) {
      throw new Error(
        `Rome could not set whose name this turn's commits carry: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /** Starts a turn behind the running one: an `after` input's, or the input queue's. */
  private startTurn(input: AgentTurnInput, options?: SendTurnOptions): AgentTurnHandle {
    if (this.status === "closed") {
      throw new Error(`AgentSession ${this.sessionId} is closed`);
    }
    this.observeTaskInputScope(options);
    // turnId is allocated here, at the bottom of the agent
    // stack, and threaded back to every consumer (route, tracing, IPC stream
    // channel name). No upper layer ever invents one — eliminates duplicate
    // / collision concerns by construction.
    const turnId = uuidv7();
    const { turn, writer } = createTurn(turnId, async (reason) => {
      if (sink.done) return;
      if (reason !== SUPERSEDED_INTERRUPT_REASON) {
        this.taskInputEpoch++;
        sink.stoppedByGuardian = true;
      }
      sink.lifecycleInterrupted = true;
      if (this.currentSink === sink) await this.stopRunning(reason);
    });
    const sink: TurnSink = {
      turnId,
      userPrompt: input.prompt,
      turnStartEmitted: false,
      writer,
      done: false,
      blocks: [],
      modelTurnStartMs: 0,
      ttftRecorded: false,
      romeAttrs: {},
      lifecycleParent: options?.lifecycleParent,
      threadContext: options?.threadContext,
      sharedContext: options?.sharedContext,
      romeSessionId: options?.romeSessionId ?? this.sessionId,
      replyTo: options?.replyTo,
      ...(options?.inThread ? { inThread: options.inThread } : {}),
      quotedId: options?.quotedId ?? null,
      currentId: options?.currentId ?? null,
      initiatedBy: options?.initiatedBy ?? "user",
      pushLevel: options?.pushLevel,
      actor: options?.actor,
      tier:
        options?.tier ??
        tierOf(options?.actor, options?.tierSource, (id) => this.turnTiers.tierOf(id)),
      ...(options?.severalPeople ? { severalPeople: true as const } : {}),
      reportedTask: options?.reportedTask,
      ...(options?.opening ? { opening: options.opening } : {}),
      ...(options?.askedByGuardian ? { askedByGuardian: true as const } : {}),
      lifecycleFinishDispatched: false,
      lifecycleInterrupted: false,
      stoppedByGuardian: false,
      taskInputContinues: false,
      subagentCallsByToolUse: new Map(),
      pendingSubagentToolUses: new Map(),
      emittedSubagentStarts: new Set(),
      subagentLinksCleared: false,
      outputSchemaSuspended: false,
      usageRecorded: false,
    };

    // Open the per-turn `agent:*` root span here (not inside runOneTurn) so
    // it spans the turnMutex async seam — external callers can then wrap
    // post-turn work in `context.with(handle.turnContext, …)` and have it
    // land on the same trace. `links` carries an inbound request span when
    // startTurn is invoked with no active OTel context (the webchat POST
    // case); when invoked inside one (channel adapter path), that span
    // becomes the parent.
    // Identifying attrs stamped on every span this turn creates. We pass
    // them explicitly at each span-creation site (rather than via W3C
    // baggage on the context) so they never escape into outbound HTTP
    // headers the way baggage does under the default propagator.
    const romeAttrs: Attributes = {
      "agent.name": this.key.agentName,
      "session.id": this.sessionId,
      "turn.id": turnId,
      ...(this.key.channelThreadKey ? { "channel.thread_key": this.key.channelThreadKey } : {}),
      ...this.spanAttributes,
    };
    sink.romeAttrs = romeAttrs;
    // The record a retry or a reminder of this turn reads its tier from.
    try {
      this.turnTiers.record({ turnId: sink.turnId, sessionId: this.sessionId, tier: sink.tier });
    } catch (error) {
      this.log.warn("the turn's tier could not be kept", {
        sessionId: this.sessionId,
        turnId: sink.turnId,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    const span = trace.getTracer("rome").startSpan(`agent:${this.key.agentName}`, {
      attributes: {
        ...romeAttrs,
        "agent.tier": this.config.tier,
        "prompt.length": input.prompt.length,
      },
      links: options?.links,
    });
    const turnCtx = trace.setSpan(context.active(), span);

    // Admitted from here until the turn ends, whatever its priority: the
    // session is in use while it waits for the turn lock.
    this.admitted += 1;

    // A connection's after-priority message can wait through a restart.
    // Start the durable write now, not once the preceding turn finishes.
    const recorded = options?.onPlatformInput?.(turnId, "queued", options.openCodeRoute);
    recorded?.catch(() => {}); // observed under the mutex, possibly much later

    // Hand the turn off to the per-session FIFO turn mutex. Real work
    // (publishing session_init, sending user input, awaiting result) runs
    // asynchronously in `runOneTurn`; the events iterable above stays empty
    // until then. Caller can already read `turnId` synchronously. The callback
    // swallows its own failures, so `runExclusive` never rejects here — the
    // fire-and-forget promise is intentionally discarded.
    void this.turnMutex
      .runExclusive(
        async () => {
          try {
            if (recorded) await recorded;
            const route = this.selectedOpenCodeModel();
            if (
              options &&
              options.openCodeRoute !== route &&
              (options.recoveringInput ||
                input.inputId ||
                options.initiatedBy !== "system" ||
                !this.inputs.followSystemRoute(turnId, route))
            ) {
              await this.refuseRoute(turnId, input, options);
              throw new ChatRouteChanged();
            }
            await context.with(turnCtx, () =>
              this.runOneTurn(turnId, input, sink, turnCtx, options),
            );
          } catch (err) {
            // Safety net: if runOneTurn threw before reaching its own finally
            // (e.g. synchronous failure before the modelSession call), the
            // agent span may still be open. End it so the trace closes.
            if (!span.isRecording || span.isRecording()) {
              span.setStatus({
                code: SpanStatusCode.ERROR,
                message: err instanceof Error ? err.message : String(err),
              });
              if (err instanceof Error) span.recordException(err);
              span.end();
            }
            // Surface failure on the sink so consumers' for-await ends cleanly.
            this.failTurn(
              sink,
              toModelResolutionErrorPayload(err) ??
                (err instanceof Error ? err.message : String(err)),
            );
          } finally {
            if (options?.onPlatformInput)
              await options.onPlatformInput(turnId, "ended").catch(() => {
                this.log.warn("platform prompt not settled", { turnId });
              });
          }
        },
        input.inputId ? 1 : 0,
      )
      .finally(() => {
        this.admitted -= 1;
        this.emitStatus();
      });

    this.turns.add(turn);
    return Object.assign(turn, { turnContext: turnCtx });
  }

  private async runOneTurn(
    turnId: string,
    input: AgentTurnInput,
    sink: TurnSink,
    turnCtx: Context,
    options?: SendTurnOptions,
  ): Promise<void> {
    const span = trace.getSpan(turnCtx)!;
    if (this.status === "closed") {
      // startTurn opened the span before this check could run; close it
      // here since no other path on this branch will.
      span.setStatus({ code: SpanStatusCode.ERROR, message: "AgentSession closed" });
      span.end();
      this.failTurn(sink, "AgentSession closed");
      return;
    }
    const expectedRoute = this.selectedOpenCodeModel();
    // A queued platform prompt settles via the provider-specific ended receipt.
    const stoppedBeforeSend = () => this.inputs.stoppedBeforeSend(turnId, sink.stoppedByGuardian);
    // Only this turn's own position is a place to branch at, and it may leave none.
    this.lastPosition = undefined;
    // Turns are FIFO-serialized by turnMutex. Resolve exactly once at this
    // boundary, before the sink is attached, so a backend replacement cannot
    // leak close events into the new turn.
    if (!sink.lifecycleInterrupted) {
      try {
        await this.ensureModelSessionForTurn(true, sink);
      } catch (err) {
        // A ready route can disappear while a dashboard input waits.
        // No provider received it, so keep it out of any later handoff.
        if (expectedRoute || this.selectedOpenCodeModel())
          await this.refuseRoute(turnId, input, options);
        else await options?.onPlatformInput?.(turnId, "failed");
        throw err;
      }
    }
    if (sink.lifecycleInterrupted) {
      await stoppedBeforeSend();
      await this.modelSession.interrupt("user-stop");
      this.ensureTurnStart(sink);
      this.finalizeTurn(sink, { type: "result", content: "" });
      span.end();
      return;
    }
    this.observeTaskInputScope({
      actor: sink.actor,
      threadContext: sink.threadContext,
    });
    // Before the model hears the turn, so its first tool call already acts
    // for the turn's person. A failure fails the turn.
    await this.tellTurnActs(sink);
    this.currentSink = sink;
    this.currentTurnId = turnId;
    this.status = "running";
    this.emitStatus();

    this.currentAgentSpan = span;
    this.currentTurnCtx = turnCtx;

    // Reset per-turn counters; final values are stamped on the agent span
    // when the events loop observes the terminal result/error message.
    this.currentTurnToolCallCount = 0;
    this.currentTurnSkillWritten = false;
    this.currentTurnStartMs = Date.now();
    this.dispatchTurnStarted(sink, input);

    // `model.turn` aggregates the whole SDK query() for this turn — accounting
    // attrs (tokens/cost/num_turns/stop_reason) are stamped on it when the
    // terminal result lands. Per-round detail (one `model.round` child span
    // per agent-loop iteration, one `tool` grandchild per tool_use ↔
    // tool_result pair) is reconstructed from the captured block stream by
    // `translateTurnSpans` at terminal time (see runEventsLoop). Built
    // in-process rather than relying on the SDK's `claude_code.*` spans
    // because the pinned SDK version doesn't reliably emit them.
    sink.modelTurnStartMs = Date.now();
    const modelSpan = context.with(turnCtx, () =>
      this.deps.sessionTracing.startSpan("model.turn", {
        ...sink.romeAttrs,
        "model.id": this.modelSession.model,
        "system_prompt.length": this.systemPrompt.length,
        tool_count: this.toolCount,
      }),
    );
    this.currentModelSpan = modelSpan;

    try {
      // turn_start is the first event of the turn's stream: trace builders
      // reset the previous turn's summary on it, so nothing of turn N+1
      // (including the per-turn session_init below) may become visible while
      // the summary still shows turn N's terminal state.
      this.ensureTurnStart(sink);
      // Per-turn session_init: trace/UI headers (AgentCallView, showcases'
      // userPrompt derivation) still key off it. Step 2 of the stream-shape
      // cleanup demotes it to once-per-session — turn_start above is already
      // the authoritative turn boundary.
      const tc = sink.threadContext ?? this.threadContext;
      // Thread + project framing lives on the FIRST user message of a fresh
      // conversation (a `<thread_context>` block), not the system prompt, so the
      // cached system prefix stays identical across sessions. Gated to a new,
      // non-subagent session's first turn: a resumed session already carries the
      // block in its provider history (re-injecting would duplicate it), and
      // subagents get no such framing (they get no contextSuffix either). The
      // one-shot flag flips only after acceptance. A short-circuited
      // first input leaves the block available for the next turn.
      let userPrompt = input.prompt;
      // The opener's own headers, which no one wrote, stand apart from the
      // prompt, so what the turn catches up on never wraps them.
      let settingsOpening = sink.opening ?? "";
      // What Rome opens every turn of the agent with goes first, so it stays
      // in the run of headers a thread reads again only when they change.
      const headers = await this.romeHeaders(sink, false);
      if (headers) settingsOpening = settingsOpening ? `${headers}\n${settingsOpening}` : headers;
      // Headers the thread already read on an input of its own are left out.
      const stickyHeaders = this.isSubagent ? undefined : this.deps.stickyHeaders;
      if (stickyHeaders?.length) {
        const openingKept = settingsOpening
          ? withoutRepeatedHeaders(settingsOpening, stickyHeaders, this.sentHeaders)
          : null;
        if (openingKept) settingsOpening = openingKept.prompt.trim();
        const kept = withoutRepeatedHeaders(
          userPrompt,
          stickyHeaders,
          openingKept?.headers ?? this.sentHeaders,
        );
        userPrompt = kept.prompt;
        // A steer the provider kept past its turn reached the model as it was
        // then, so nothing this turn opens with does.
        const keptSteer = this.keptSteers.has(input.inputId ?? "");
        sink.sentHeaders = keptSteer ? new Map() : kept.headers;
        // Until the turn returns a result, the thread is known to have read
        // none: a turn that fails or is cut off may or may not have read its input.
        this.sentHeaders = new Map();
      }
      let unseenMessageIds: number[] = [];
      // The thread this turn shows the model, with the last message shown,
      // noted as read once the model has taken the input.
      let threadShown: { thread: string; last: number | undefined } | undefined;
      // The agent catches up on the messages said where its session stands
      // that no turn of it took, gave or saw (docs/domains/participation.md#projection).
      // The prompt facts answer null where it catches up on nothing.
      const promptFacts =
        this.kind === "conversation" && sink.threadContext ? this.deps.promptFacts : undefined;
      const unseen = promptFacts ? await promptFacts.unseen(sink.romeSessionId) : null;
      if (promptFacts && unseen) {
        unseenMessageIds = unseen.map((message) => message.id);
        const named = [sink.currentId, sink.quotedId].filter((id) => id != null);
        const read = named.length > 0 ? await promptFacts.read(named, sink.romeSessionId) : [];
        const byId = (id: number | null | undefined) =>
          id == null ? null : (read.find((message) => message.id === id) ?? null);
        // A thread that starts here knows nothing said before the session
        // opened, and Rome's record may not hold it: its first turn reads the
        // chat's latest messages from where the chat lives
        // (docs/domains/participation.md#projection).
        const first = earliestOf(unseen, byId(sink.currentId));
        const place = {
          ...(sink.threadContext as ThreadContext),
          romeSessionId: sink.romeSessionId,
        };
        const opening =
          // Not when the unseen messages fill the catch-up already, so a
          // platform that rations reads, such as Slack, keeps its read.
          !this.isSubagent &&
          this.threadFresh &&
          !this.threadContextInjected &&
          unseen.length < CATCH_UP_LIMIT &&
          promptFacts.earlier
            ? await promptFacts
                .earlier(place, first?.at ?? new Date(), first?.id)
                // A read that fails opens the session as if there were none.
                .catch(() => null)
            : null;
        // A message in a platform thread inside the session's conversation,
        // such as a Slack mention in a thread, comes with the thread's
        // earlier messages. A later one comes with what was said there since
        // the last message the model was shown, since the app hears only
        // the messages that mention it.
        // Without the id of the last message shown, a thread read once is not
        // read again, so the model is not shown its messages twice.
        const current = byId(sink.currentId);
        const thread =
          !this.isSubagent &&
          sink.inThread &&
          (!this.threadsRead.has(sink.inThread) ||
            this.threadsRead.get(sink.inThread) !== undefined)
            ? sink.inThread
            : undefined;
        const threadRead =
          thread && promptFacts.thread
            ? await promptFacts
                .thread(
                  place,
                  thread,
                  current?.at ?? new Date(),
                  current?.id,
                  this.threadsRead.get(thread),
                )
                .catch(() => null)
            : null;
        // A read that failed, or a turn stopped before the model took its
        // input, is tried again from the same point on the thread's next
        // message.
        if (thread && threadRead && !threadRead.unread) {
          threadShown = { thread, last: current?.id };
        }
        // Suppress both copies. The stored quote takes precedence over
        // inline text, while the current message can itself still be queued.
        const hidden =
          (sink.replyTo || sink.quotedId != null) &&
          promptFacts.suppressesReply?.(sink.romeSessionId, sink.quotedId, sink.replyTo?.messageId);
        userPrompt = catchUpPrompt(userPrompt, {
          unseen: opening ? [...opening, ...unseen] : unseen,
          quoted: hidden ? null : byId(sink.quotedId),
          replyTo: hidden ? undefined : sink.replyTo,
          current,
          ...(threadRead?.unread
            ? { inThreadUnread: true }
            : threadRead
              ? { inThread: threadRead.messages, inThreadCut: threadRead.cut }
              : {}),
        });
      }
      // Every turn, subagents included: the folder is where the work happens.
      // Its rules file rides the turn that opens a thread, with
      // <thread_context>, as a local cwd's AGENTS.md loads once per session,
      // and the first turn after a compaction that may have dropped it.
      const withRules =
        (this.threadFresh && !this.threadContextInjected) || this.deviceRulesDropped;
      // Owed until a turn that carries them returns a result.
      if (this.deviceRulesDropped) sink.carriesDeviceRules = true;
      if (settingsOpening) userPrompt = `${settingsOpening}\n\n${userPrompt}`;
      const tierBlock = turnTierBlock(sink.tier);
      if (tierBlock) userPrompt = `${tierBlock}\n\n${userPrompt}`;
      const deviceFolderBlock = buildDeviceFolderBlock(tc, { withRules });
      if (deviceFolderBlock) {
        userPrompt = `${deviceFolderBlock}\n\n${userPrompt}`;
      }
      if (!this.isSubagent && this.continuationPending) {
        sink.carriesContinuation = true;
        const previousModel =
          this.previousModel && this.previousModel !== this.modelSession.model
            ? this.previousModel
            : undefined;
        const handoff = await this.handoffSectionsFor(sink);
        const block = buildContinuationBlock({
          ...(previousModel ? { previousModel } : {}),
          canReadHistory: this.mayCall(FETCH_CHANNEL_HISTORY_ACTION),
          ...(handoff ? { handoff } : {}),
        });
        userPrompt = `${block}\n\n${userPrompt}`;
      }
      // A thread that starts in this session, the first one or one that
      // replaced it on another provider, has not seen the block yet.
      const injectThread =
        !this.isSubagent && this.threadFresh && !this.threadContextInjected && tc;
      if (injectThread) {
        const workingPath = this.workingDir?.trim();
        const accountName = tc.connectionId
          ? await this.deps.ownAccountName?.(tc.connectionId).catch(() => null)
          : null;
        const block = buildThreadContextBlock(
          tc,
          {
            path: workingPath,
            relativePath: workingPath ? projectPath(this.deps.folders, workingPath) : null,
          },
          accountName,
          this.deps.platformOfChannel?.(tc.channel),
        );
        if (block) {
          userPrompt = `${block}\n\n${userPrompt}`;
        }
      }
      const initMsg: AgentEvent = {
        type: "session_init",
        sessionId: this.sessionId,
        systemPrompt: this.systemPrompt,
        userPrompt,
        projectPath: tc?.projectPath,
        turnId,
      };
      this.publishOutbound(sink, initMsg);

      // Turn-middleware onion. App middlewares wrap the act of
      // producing this turn's reply; the real model call is fixed innermost and runs only when every
      // middleware calls next(). A middleware that short-circuits — e.g.
      // a scripted conversation — emits its own model-isomorphic
      // content events via ctx.emit and the model is never touched. Bracketing
      // (turn_start/turn_end) and status stay on this wrapper, so a scripted
      // turn closes exactly like a model turn and the downstream SSE/persistence
      // pipeline can't tell them apart.
      // Rome's ID-less system turns (including task reports) carry an
      // effort default, not a user request. Resolve it after any live switch.
      const mwInput = {
        prompt: userPrompt,
        reasoningEffort:
          this.modelSession.providerId === "opencode" &&
          sink.initiatedBy === "system" &&
          !input.inputId
            ? undefined
            : input.reasoningEffort,
      };
      let emittedTerminal: TurnResultEvent | TurnErrorEvent | undefined;
      let droppedAfterTerminal = false;
      let droppedDuringModel = false;
      let modelRan = false;
      const mwTurn: Parameters<TurnMiddleware["run"]>[0] = {
        sessionId: this.sessionId,
        agentName: this.key.agentName,
        continuityKey: this.key.channelThreadKey,
        origin: originOf(sink),
        input: mwInput,
        emit: (event) => {
          if (sink.done) return;
          // A middleware's first terminal ends its stream, as the model's
          // terminal does on the model path, so it publishes exactly one.
          if (emittedTerminal) {
            if (!droppedAfterTerminal) {
              droppedAfterTerminal = true;
              this.log.warn("turn middleware emitted after its terminal event; dropping the rest", {
                sessionId: this.sessionId,
                agentName: this.key.agentName,
                turnId,
                eventType: event.type,
              });
            }
            return;
          }
          // Once next() starts the model, the model owns the stream, so any
          // middleware emit from then on is dropped, whether it comes from an
          // unawaited next() or from a task the middleware started earlier.
          if (modelRan) {
            if (!droppedDuringModel) {
              droppedDuringModel = true;
              this.log.warn("turn middleware emitted while the model was running; dropping it", {
                sessionId: this.sessionId,
                agentName: this.key.agentName,
                turnId,
                eventType: event.type,
              });
            }
            return;
          }
          if (
            this.structuredOutputValidator &&
            event.type === "tool_result" &&
            toolResultSuspendsTurn(event.output)
          ) {
            sink.outputSchemaSuspended = true;
          }
          const outbound = validateProviderStructuredResult(
            event,
            this.structuredOutputValidator,
            sink.outputSchemaSuspended,
          );
          if (outbound.type === "result" || outbound.type === "error") {
            emittedTerminal = outbound;
          }
          this.publishOutbound(sink, outbound);
        },
      };

      // The events loop closes the sink on the model's `result`/`error`.
      const waitForSinkClose = async (): Promise<void> => {
        if (sink.done) return;
        await new Promise<void>((resolve) => {
          const checker = setInterval(() => {
            if (sink.done) {
              clearInterval(checker);
              resolve();
            }
          }, 5);
        });
      };

      const runModelTerminal = async (): Promise<void> => {
        if (sink.done) return;
        if (emittedTerminal) {
          // Reached through next() after an emit, or through the chain's
          // fail-open next() after a throw. A model run would publish a second
          // terminal and pay for a second reply.
          this.log.warn(
            "turn middleware continued to the model after its terminal event; skipped",
            {
              sessionId: this.sessionId,
              agentName: this.key.agentName,
              turnId,
            },
          );
          return;
        }
        if (sink.lifecycleInterrupted) {
          await stoppedBeforeSend();
          await this.modelSession.interrupt("user-stop");
          this.finalizeTurn(sink, { type: "result", content: "" });
          return;
        }
        modelRan = true;
        try {
          await context.with(turnCtx, async () => {
            // Reject the final assembled prompt before the queue marks
            // any of its constituent inputs as submitted.
            if (
              this.modelSession.providerId === "opencode" &&
              (!mwInput.prompt ||
                mwInput.prompt.length > 1_000_000 ||
                mwInput.reasoningEffort ||
                input.images?.length)
            ) {
              await this.refuseRoute(turnId, input, options);
              throw new OpenCodeInputRefused();
            }
            await this.inputs.beforeSend(turnId);
            if (options?.onPlatformInput) await options.onPlatformInput(turnId, "submitted");
            // Stop can arrive during the durable write, before a worker request
            // exists to abort. A superseded turn hands its inputs to its successor.
            if (
              sink.lifecycleInterrupted &&
              (options?.onPlatformInput || expectedRoute || options?.recoveringInput)
            ) {
              await stoppedBeforeSend();
              // We recorded submission but never dispatched it. Without a
              // correction the ended receipt would mark delivery unknown.
              await options?.onPlatformInput?.(turnId, "cancelled");
              this.finalizeTurn(sink, { type: "result", content: "" });
              return;
            }
            // The login kind this turn is sent under; Codex holds a queued turn to it.
            sink.loginKind = this.modelSession.loginKind;
            try {
              this.verifyOpenCodeDispatch(this.modelSession, expectedRoute);
            } catch (err) {
              // Submission was recorded, but the provider never received it.
              await this.refuseRoute(turnId, input, options);
              throw err;
            }
            if (input.inputId) this.keptSteers.delete(input.inputId);
            sink.platformReceipt = options?.onPlatformInput;
            options?.onRecoveryStart?.();
            this.inputs.beginDispatch(turnId);
            await this.modelSession.sendUserInput({
              inputId: sink.platformReceipt ? turnId : input.inputId,
              text: mwInput.prompt,
              images: input.images,
              reasoningEffort: mwInput.reasoningEffort,
            });
            // Acceptance, not a successful answer, transfers ownership:
            // even the first input can have effects before the worker dies.
            const accepted = this.modelSession;
            if (
              accepted.providerId === "opencode" &&
              accepted.modelThreadId &&
              (this.session.provider !== "opencode" ||
                this.session.modelThreadId !== accepted.modelThreadId ||
                (!this.autoPicked && !this.pinForgotten && this.session.model !== accepted.model))
            ) {
              const model = this.autoPicked || this.pinForgotten ? undefined : accepted.model;
              this.session.recordTurn({
                provider: "opencode",
                modelThreadId: accepted.modelThreadId,
                reasoningEffort: null,
                model,
              });
              this.sessionPin = model ? { providerId: "opencode", model } : undefined;
              // A write error is not an input rejection. The worker owns
              // this turn and must drain. The row keeps its pending change
              // for the terminal save or the session touch.
              try {
                await this.deps.sessionRepository.save(this.session);
              } catch {
                this.log.warn("OpenCode thread save pending after acceptance", {
                  sessionId: this.sessionId,
                  turnId,
                });
              }
            }
            if (injectThread) this.threadContextInjected = true;
            // Do not abandon an accepted turn when its receipt cannot be written.
            if (options?.onPlatformInput)
              await options.onPlatformInput(turnId, "accepted").catch(() => {
                this.log.warn("platform prompt receipt not recorded", { turnId });
              });
            // Taking the input may have replaced a Claude query, and its login kind.
            sink.loginKind = this.modelSession.loginKind;
            this.inputs.ready(turnId);
            if (threadShown) this.threadsRead.set(threadShown.thread, threadShown.last);
            if (this.deps.promptFacts && unseenMessageIds.length > 0) {
              try {
                this.deps.promptFacts.seen(unseenMessageIds, sink.romeSessionId, sink.turnId);
              } catch (err) {
                // As below: the turn goes on, and a later turn retries.
                this.log.warn("failed to mark conversation context seen", {
                  romeSessionId: sink.romeSessionId,
                  turnId: sink.turnId,
                  error: err instanceof Error ? err.message : String(err),
                });
              }
            }
          });
        } catch (err) {
          // Provider failed before completing the turn (e.g. mock that throws,
          // or a real SDK transport error). Close the sink with a synthetic
          // error so the consumer's iterator terminates cleanly.
          this.failTurn(
            sink,
            toModelResolutionErrorPayload(err) ??
              (err instanceof Error ? err.message : String(err)),
          );
        }

        await waitForSinkClose();
      };

      const chain = this.deps.turnMiddleware;
      if (chain) {
        try {
          await chain.run(mwTurn, runModelTerminal);
        } catch (err) {
          // A fail-closed throw after the terminal, or after next() started
          // the model, cannot change the outcome, so the turn ends on the
          // terminal already emitted or on the model's.
          if (!emittedTerminal && !modelRan) throw err;
          if (err instanceof Error && this.currentAgentSpan === span) span.recordException(err);
          this.log.warn(
            "turn middleware threw after its terminal event or after starting the model",
            {
              sessionId: this.sessionId,
              agentName: this.key.agentName,
              turnId,
              error: err instanceof Error ? err.message : String(err),
            },
          );
        }
      } else {
        await runModelTerminal();
      }
      // A middleware that did not await next() returns while the model is
      // still running. The model's terminal ends the turn, not a synthesized one.
      if (modelRan) await waitForSinkClose();

      if (!sink.done) {
        if (!modelRan) {
          if (expectedRoute && emittedTerminal?.type === "error") {
            await this.refuseRoute(turnId, input, options);
          } else {
            const state = emittedTerminal?.type === "error" ? "failed" : "consumed";
            await options?.onPlatformInput?.(turnId, state);
            if (input.inputId)
              await this.inputs.observe(
                { type: "input_status", inputId: input.inputId, state },
                turnId,
              );
          }
        }
        let terminal: TurnResultEvent | TurnErrorEvent = emittedTerminal ?? {
          type: "result",
          content: "",
        };
        // A middleware that short-circuits without a terminal, such as a turn
        // parked on a question card, still publishes one. An interrupted turn
        // publishes none, as an interrupt before the model starts does.
        if (!emittedTerminal && !sink.lifecycleInterrupted) {
          terminal = validateProviderStructuredResult(
            terminal,
            this.structuredOutputValidator,
            sink.outputSchemaSuspended,
          ) as TurnResultEvent | TurnErrorEvent;
          this.publishOutbound(sink, terminal);
        }
        if (
          this.config.codeBacked &&
          injectThread &&
          terminal.type === "result" &&
          !sink.lifecycleInterrupted
        )
          this.threadContextInjected = true;
        this.finalizeTurn(sink, terminal);
      }

      // The agent + model spans are normally ended by runEventsLoop on the
      // terminal `result`/`error` message. If we still hold them here, the
      // events loop never observed a terminal — close them as a safety net.
      if (this.currentAgentSpan === span) {
        span.setAttributes({
          "session.is_new": this.isNewSession,
          tool_call_count: this.currentTurnToolCallCount,
          skill_written: this.currentTurnSkillWritten,
        });
        span.setStatus({ code: SpanStatusCode.OK });
        span.end();
        this.currentAgentSpan = null;
        this.deps.turnUsage.turnTimed(this.key.agentName, Date.now() - this.currentTurnStartMs);
      }
      if (this.currentModelSpan === modelSpan) {
        modelSpan.end();
        this.currentModelSpan = null;
      }
      this.currentTurnCtx = null;

      // This turn is still counted as admitted here, so a count above one
      // is another turn submitted behind it.
      if (!this.keepAlive && this.leases === 0 && this.admitted <= 1) {
        // Phase 3: close on every turn boundary; Phase 4 flips this. A
        // caller that holds the session, or a turn admitted behind this
        // one, keeps it open for its own turn.
        await this.close("user");
      }
    } catch (err) {
      if (this.currentAgentSpan === span) {
        span.setAttributes({
          "session.is_new": this.isNewSession,
          tool_call_count: this.currentTurnToolCallCount,
          skill_written: this.currentTurnSkillWritten,
        });
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: err instanceof Error ? err.message : String(err),
        });
        if (err instanceof Error) span.recordException(err);
        span.end();
        this.currentAgentSpan = null;
      }
      if (this.currentModelSpan === modelSpan) {
        modelSpan.end();
        this.currentModelSpan = null;
      }
      this.currentTurnCtx = null;
      throw err;
    }
  }

  onStatusChange(listener: AgentSessionStatusListener): () => void {
    const id = uuidv4();
    this.statusListeners.set(id, listener);
    // Fire current status immediately for late subscribers.
    try {
      listener({
        key: this.key,
        sessionId: this.sessionId,
        status: this.status,
        turnId: this.currentTurnId,
      });
    } catch {
      // ignore
    }
    return () => {
      this.statusListeners.delete(id);
    };
  }

  private emitStatus(): void {
    const event: AgentSessionStatusEvent = {
      key: this.key,
      sessionId: this.sessionId,
      status: this.status,
      turnId: this.currentTurnId,
    };
    for (const l of this.statusListeners.values()) {
      try {
        l(event);
      } catch {
        // ignore
      }
    }
  }

  async stop(reason?: string): Promise<void> {
    // Stop also revokes a pending handoff between two superseded turns.
    this.taskInputEpoch++;
    await this.stopRunning(reason);
  }

  /** Stops the running turn, or only the turn `expectedTurnId` when one is named. */
  private async stopRunning(reason?: string, expectedTurnId?: string): Promise<void> {
    const sink = this.currentSink;
    if (!sink || sink.done || (expectedTurnId && sink.turnId !== expectedTurnId)) return;
    sink.lifecycleInterrupted = true;
    if (reason !== SUPERSEDED_INTERRUPT_REASON) {
      this.taskInputEpoch++;
      sink.stoppedByGuardian = true;
    }
    // Cancel the provider before awaiting child cleanup. A slow child must
    // not keep its parent generating after the user presses Stop.
    await Promise.all([
      this.modelSession.interrupt(reason),
      Promise.allSettled(
        [...sink.subagentCallsByToolUse.values()].map(({ call }) => call.cancel(reason)),
      ),
    ]);
  }

  /** Its close has begun or finished: nothing may acquire it any more. */
  get closing(): boolean {
    return this.closingPromise !== undefined || this.status === "closed";
  }

  /** Settles once a close that has begun has finished. */
  async closeSettled(): Promise<void> {
    await this.closingPromise?.catch(() => undefined);
  }

  async close(reason: "idle" | "shutdown" | "error" | "user"): Promise<void> {
    if (this.closingPromise) return await this.closingPromise;
    if (this.status === "closed") return;
    this.taskInputEpoch++;
    this.inputs.close();
    this.closingPromise = (async () => {
      this.log.info("agent session closing", {
        sessionId: this.sessionId,
        agentName: this.key.agentName,
        reason,
      });
      const currentSink = this.currentSink;
      if (currentSink) {
        await Promise.allSettled(
          [...currentSink.subagentCallsByToolUse.values()].map(({ call }) =>
            call.cancel(`Parent session closed: ${reason}`),
          ),
        );
      }
      try {
        await this.modelSession.close();
      } catch (err) {
        this.log.warn("modelSession close threw", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      this.status = "closed";
      this.emitStatus();
      if (currentSink) {
        this.clearSubagentLinks(currentSink);
      }
      if (this._childManager) {
        try {
          await this._childManager.shutdown();
        } catch {
          // best-effort
        }
      }
      this.onClosed();
    })();
    await this.closingPromise;
  }
}

// Helpers

/** The subagents this agent may hand work to, as its definition names them. */
function subagentsOf(agents: AgentCatalog, config: AgentDefinition): Subagent[] {
  return (config.allowedSubagents ?? []).map((name) => ({
    name,
    description: requireAgent(agents, name).definition.description,
  }));
}

/** The classification an error event carries, such as a refused model resolution's. */
function failureFieldsOf(terminal: StreamAgentEvent): AgentTurnFailedBeforeStart["failure"] {
  const fields = terminal as unknown as Record<string, unknown>;
  const text = (key: string) =>
    typeof fields[key] === "string" ? (fields[key] as string) : undefined;
  const failure = {
    ...(text("code") ? { code: text("code") } : {}),
    ...(text("provider") ? { provider: text("provider") } : {}),
    ...(text("reason") ? { reason: text("reason") } : {}),
    ...(text("usageLimitUntil") ? { usageLimitUntil: text("usageLimitUntil") } : {}),
  };
  return Object.keys(failure).length > 0 ? failure : undefined;
}

/** When the first of the messages a turn catches up on or answers was said. */
/** The earliest of the unseen messages and the current one, the one first
 *  recorded where two share a second. */
function earliestOf<M extends { at: Date; id: number }>(
  unseen: readonly M[],
  current: M | null,
): M | null {
  let earliest: M | null = null;
  for (const message of [...unseen, ...(current ? [current] : [])]) {
    const t = message.at.getTime();
    const e = earliest?.at.getTime();
    if (earliest === null || e === undefined || t < e || (t === e && message.id < earliest.id)) {
      earliest = message;
    }
  }
  return earliest;
}

/** An agent that gets none of ChatGPT's apps on Codex: the Concierge and a visitor's agent. */
function skipsChatgptApps(definition: AgentDefinition): boolean {
  return Boolean(definition.policy?.delegatesWork || definition.policy?.appOnly);
}

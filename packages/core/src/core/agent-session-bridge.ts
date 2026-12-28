// Main-process AgentSession bridge. Session model: docs/concepts/sessions.md.
// Exposes Sessions to forked
// workers over IpcRpc. Workers call `agent.session.runTurn` and consume the
// returned `agent.turn:<turnId>` stream.

import { appTurnTierSource } from "../app-host/app-turn-tier.js";
import type { ChildProcess } from "node:child_process";
import type { IpcRpc } from "../apps/actions/ipc.js";
import type {
  ChatId,
  ChatRef,
  CurrentActionContext,
  MessageReplyReference,
  RomeSessionRef,
  StreamAgentEvent,
} from "@rome-os/app-runtime";
import type {
  SessionOpening,
  AgentSessionKey,
  Sessions,
  AgentSession,
  AgentTurnHandle,
  AgentTurnInput,
} from "../agent/index.js";
import { createLogger } from "../logger.js";
import { type ChatResetPolicy, resetPolicyOfMessage } from "./chat-reset-policy.js";
import { type SessionOpeningFor, sessionOpeningFor } from "./session-opening.js";
import { runWithHookInvocationContext, type HookInvocationContext } from "./hook-recursion.js";
import type { WebChatRepository } from "../webchat/repository.js";
import {
  AgentTraceRecorder,
  recordAgentTraceBestEffort,
  resolveTurnConversation,
  shouldPersistAgentTrace,
} from "./agent-trace-recorder.js";
import {
  type ActionWorkerCoordinator,
  registerActionSubprocessHost,
} from "../apps/actions/action-subprocess.js";
import type { AgentTurnStreamRegistry } from "./agent-turn-stream-registry.js";
import { resolveProjectWorkingDirWithinRoot } from "../webchat/projects.js";
import { runLines, type RunLineDeps } from "../connections/speaker-messages.js";
import {
  cancelRefusedPrompt,
  reservePlatformPrompt,
  messageRoute,
  platformPrompt,
  modelOpening,
  readTurnSetup,
  threadChatOf,
  type TurnOpening,
  type TurnUnopened,
} from "./turn-opening.js";
import type { ObservedTurn, TurnTyping } from "./connection-typing.js";
import {
  findSessionChat,
  noteOpenerChat,
  openedInChat,
  openerChat,
  withRomeSession,
} from "./session-conversation.js";

const log = createLogger("agent-session-bridge");

const WORKER_DISCONNECTED_REASON = "action worker disconnected";

/** The one action whose agent runs inherit the calling session's project. */
const SUMMON_ACTION = "system:summon";

export interface RunTurnRequest {
  key: AgentSessionKey;
  init?: Omit<
    SessionOpening,
    "resetPolicy" | "drawsCards" | "takesWakeUps" | "toolEnv" | "spanAttributes"
  > & {
    /** The chat the caller names, which the bridge records as having the session. */
    romeSessionId?: string;
  };
  input: AgentTurnInput;
  platformMessageId?: string;
  replyTo?: MessageReplyReference;
  /** The platform thread the triggering message was said in (RunParams.inThread). */
  inThread?: string;
  sessionId?: string;
  hookInvocationContext?: HookInvocationContext;
  actionContext?: CurrentActionContext;
}

export interface RunTurnResponse {
  turnId: string;
  sessionId: string;
  romeSession: RomeSessionRef;
}

export const AGENT_SESSION_RUN_TURN_TIMEOUT_MS = 10 * 60_000;

/** A process that can expose the agent-session IPC surface to a child. */
export interface AgentSessionChildBridge {
  attach(rpc: IpcRpc, child: ChildProcess): void;
}

/** Told that a turn started in a connected account's chat. The returned call
 *  is told when it ends. */
export type TurnStartedInChat = (chat: ChatRef, turn: { turnId: string }) => () => void;

/**
 * Bridge wires `Sessions` into a worker child's IPC channel.
 * Constructed once in main; call `attach(rpc, child)` for each forked worker.
 *
 * The bridge registers `agent.session.runTurn` on the child's IpcRpc. The
 * handler resolves to `{ turnId, sessionId, romeSession }`, and the worker subscribes to the named
 * stream `agent.turn:<turnId>` to receive AgentMessages.
 *
 * A turn started over the bridge lives only as long as the worker that asked
 * for it. When that worker's IpcRpc disconnects (the child crashes, exits, or
 * is killed by action cancellation), the bridge interrupts every turn the
 * worker started that has not ended, so it finishes `interrupted`.
 */
export class AgentSessionBridge implements AgentSessionChildBridge {
  constructor(
    private manager: Sessions,
    private webchatRepo?: WebChatRepository,
    private actionWorkerCoordinator?: ActionWorkerCoordinator,
    private turnStreams?: AgentTurnStreamRegistry,
    /** Root that worker-requested working dirs must stay inside. Defaults to the profile's projects root. */
    private projectsRoot?: string,
    /** Chats' lines a run names by the platform's ids. Given, a recorded
     *  prompt becomes its turn's through Chats' turn links, not
     *  `webchatRepo`'s rows. */
    private runLineDeps?: RunLineDeps,
    /** The reset policy of a connected account's chat. Absent, no session is reset. */
    private resetPolicyOf?: ChatResetPolicy,
    /** What this opener states for a session it opens. Absent, no channel shows cards. */
    private openingFor: SessionOpeningFor = sessionOpeningFor({
      channelSurface: () => null,
    }),
    /** Told when a turn starts in a connected account's chat. Absent, nobody is told. */
    private turnStartedInChat?: TurnStartedInChat,
    /** What watches each turn's events: a connected chat's typing indicator,
     *  and the status of the message that started it. Absent, nothing does. */
    private observeTurn?: (turn: ObservedTurn) => TurnTyping | null,
    /** Whether an agent's text stays private, as the Concierge's does: its
     *  words reach a chat only through `say`, so a turn's result
     *  reaches the worker that asked for it without them. Absent, none is. */
    private isTextPrivate?: (agentName: string) => boolean,
    /** What each turn's input opens with. Absent, only what the worker wrote. */
    private turnOpening?: TurnOpening,
    /** Told when a platform message's turn fails before it is submitted. Absent, nobody is. */
    private turnUnopened?: TurnUnopened,
  ) {}

  /**
   * A run for a message said on a connection failed before its turn was
   * submitted, so no turn will tell of it: the message's chat hears it, best
   * effort. The run still fails.
   */
  private async unopened(req: RunTurnRequest, namedChat: string | undefined): Promise<void> {
    const thread = req.init?.threadContext;
    if (!this.turnUnopened || !thread || !req.platformMessageId) return;
    await this.turnUnopened({
      agentName: req.key.agentName,
      channel: thread.channel,
      chatId: threadChatOf(thread, namedChat),
      messageKey: req.platformMessageId,
    }).catch((error: unknown) =>
      log.warn("unopened turn not told to its chat", {
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }

  attach(rpc: IpcRpc, child: ChildProcess): void {
    if (this.actionWorkerCoordinator) {
      registerActionSubprocessHost(rpc, this.actionWorkerCoordinator, child);
    }

    rpc.handle<RunTurnRequest, RunTurnResponse>("agent.session.runTurn", async (req, ctx) => {
      return await runWithHookInvocationContext(req.hookInvocationContext, async () => {
        const requestStartedAt = Date.now();
        const acquireMode = req.sessionId ? "sessionId" : "key";
        const baseLogFields = {
          agent: req.key.agentName,
          channelThreadKey: req.key.channelThreadKey,
          requestedSessionId: req.sessionId,
          acquireMode,
        };

        log.info("agent.session.runTurn received", baseLogFields);

        const { romeSessionId: namedChat, ...sessionInit } = req.init ?? {};
        const reservation = await reservePlatformPrompt(
          namedChat,
          req.platformMessageId,
          this.runLineDeps,
          this.webchatRepo,
        );
        let workingDir: string | undefined;
        try {
          workingDir = await this.resolveRunWorkingDir(req);
        } catch (err) {
          await reservation?.cancel();
          await this.unopened(req, namedChat);
          log.warn("agent.session.runTurn rejected working dir", {
            ...baseLogFields,
            requestedWorkingDir: req.init?.workingDir,
            error: err instanceof Error ? err.message : String(err),
          });
          throw err;
        }

        // Every run over this bridge is a forked action worker asking main to
        // run an agent — a nested subagent run (e.g. blocking `system:summon`) by
        // construction. Mark it so `rome.session.acquire` labels these opens
        // `is_subagent=true`; the top-level manager itself is `isSubagent=false`.
        // The chat's setup, read before the session opens so it opens on the
        // chat's model.
        const setup = await readTurnSetup(this.turnOpening, {
          agentName: req.key.agentName,
          namedChat,
          threadContext: sessionInit.threadContext,
        }).catch(async (err: unknown) => {
          await reservation?.cancel();
          await this.unopened(req, namedChat);
          throw err;
        });
        const promptChat = sessionInit.threadContext
          ? threadChatOf(sessionInit.threadContext, namedChat)
          : namedChat;
        const acquireStartedAt = Date.now();
        log.info("agent.session.manager.acquire started", baseLogFields);

        let session: AgentSession;
        // Held from the acquire until the turn is submitted; a failure before
        // that lets it go (docs/concepts/sessions.md#session-in-use).
        let acquired: AgentSession | undefined;
        try {
          const route = messageRoute(setup).expectedOpenCodeRoute;
          if (route) await reservation?.reserve(route);
          const openedKey = req.sessionId
            ? await this.webchatRepo?.continuityKeyOfSession(req.sessionId)
            : req.key.channelThreadKey;
          const stated = await this.openingFor(openedKey ?? "", sessionInit.threadContext);
          const opening = {
            ...sessionInit,
            // Stated here, never taken from the worker's request.
            ...stated,
            kind: sessionInit.threadContext ? ("conversation" as const) : ("action" as const),
            workingDir,
            isSubagent: true,
            ...modelOpening(setup),
          };
          session = req.sessionId
            ? await this.manager.resume({ id: req.sessionId, agent: req.key.agentName }, opening)
            : await this.manager.open(
                // Only the key's own fields, never the rest of the worker's request.
                { agentName: req.key.agentName, channelThreadKey: req.key.channelThreadKey },
                {
                  ...opening,
                  // Read here, never taken from the worker's request.
                  resetPolicy: await resetPolicyOfMessage(this.resetPolicyOf, {
                    platformMessageId: req.platformMessageId,
                    threadContext: sessionInit.threadContext,
                  }),
                },
              );
          acquired = session;
          noteOpenerChat(session, namedChat);
          // An action's worker may only fill a link the session lacks, never
          // move one.
          await openedInChat(this.webchatRepo, session, namedChat, { replace: false });
        } catch (err) {
          acquired?.release();
          await cancelRefusedPrompt(
            err,
            setup,
            promptChat,
            req.platformMessageId,
            this.runLineDeps,
            this.webchatRepo,
          );
          log.warn("agent.session.manager.acquire failed", {
            ...baseLogFields,
            durationMs: Date.now() - acquireStartedAt,
            error: err instanceof Error ? err.message : String(err),
          });
          await this.unopened(req, namedChat);
          throw err;
        }

        log.info("agent.session.manager.acquire completed", {
          ...baseLogFields,
          sessionId: session.sessionId,
          durationMs: Date.now() - acquireStartedAt,
        });

        const prepared = await (async () => {
          const conversation = resolveTurnConversation({
            agentName: req.key.agentName,
            agentSessionId: session.sessionId,
            romeSessionId: namedChat,
            openerChat: openerChat(session),
            sessionChat:
              (openerChat(session) ?? namedChat)
                ? undefined
                : await findSessionChat(this.webchatRepo, session.sessionId),
            channelThreadKey: req.key.channelThreadKey,
            threadContext: req.init?.threadContext,
            actionContext: req.actionContext,
          });
          const { romeSessionId, romeSessionType } = conversation;
          const romeSession: RomeSessionRef = {
            _romeSessionId: romeSessionId,
            _type: romeSessionType,
          };

          // The line the run names by its platform id, which the turn answers,
          // and the one its reply quotes, as Chats holds them.
          const lines = this.runLineDeps
            ? await runLines(this.runLineDeps.lines, romeSessionId, req)
            : null;
          return { conversation, romeSessionId, romeSession, lines };
        })().catch(async (err: unknown) => {
          session.release();
          await cancelRefusedPrompt(
            err,
            setup,
            promptChat,
            req.platformMessageId,
            this.runLineDeps,
            this.webchatRepo,
          );
          await this.unopened(req, namedChat);
          throw err;
        });
        const { conversation, romeSessionId, romeSession, lines } = prepared;

        // An app's turn waits behind the running one; its events drain in the
        // background as it runs.
        // The person the calling action acts for, as the IPC boundary captured
        // it: the turn's tool calls act for them too.
        const actor = ctx.callerActionContext?.actor;
        const tierSource = appTurnTierSource(actor, req.key.agentName);
        const opening = setup?.opening;
        // The worker sends the platform ID separately from the model input.
        // Use the same origin for queue admission and the turn observer.
        const initiatedBy = req.platformMessageId ? "user" : "system";
        const promptLink = platformPrompt(
          lines?.prompt != null ? { ...conversation, promptPersisted: true } : conversation,
          req.platformMessageId,
          lines?.prompt,
          this.runLineDeps?.links,
          this.webchatRepo,
        );
        let receipt;
        try {
          receipt = session.submit(req.input, {
            ...(req.platformMessageId ? messageRoute(setup) : {}),
            ...(opening ? { opening } : {}),
            priority: "after",
            initiatedBy,
            ...(actor ? { actor } : {}),
            tierSource,
            threadContext: req.init?.threadContext,
            sharedContext: req.init?.sharedContext,
            romeSessionId,
            replyTo: req.replyTo,
            ...(req.inThread ? { inThread: req.inThread } : {}),
            ...(lines ? { quotedId: lines.quoted, currentId: lines.prompt } : {}),
            ...(promptLink ? { onPlatformInput: promptLink.onPlatformInput } : {}),
          });
        } catch (err) {
          session.release();
          await cancelRefusedPrompt(
            err,
            setup,
            romeSessionId,
            req.platformMessageId,
            this.runLineDeps,
            this.webchatRepo,
          );
          await this.unopened(req, namedChat);
          throw err;
        }
        const handle = await receipt.turn;
        const turnLogFields = {
          ...baseLogFields,
          sessionId: session.sessionId,
          turnId: handle.id,
        };
        const workerWatch = interruptTurnOnWorkerDisconnect(rpc, handle, turnLogFields);
        try {
          this.runLineDeps?.replies?.runs(handle.id, req.key.agentName);
          if (promptLink) await promptLink.link(handle.id);
        } catch (err) {
          // The drain loop below never starts, so nothing would read this
          // turn's events and the worker never learns its turnId.
          workerWatch.interrupt("agent turn setup failed");
          throw err;
        }

        const thread = req.init?.threadContext;

        const recorder =
          this.webchatRepo && shouldPersistAgentTrace(req.init?.threadContext)
            ? new AgentTraceRecorder({
                webchatRepo: this.webchatRepo,
                agentName: req.key.agentName,
                agentSessionId: session.sessionId,
                romeSessionId,
                existingSessionId: conversation.existing ? romeSessionId : undefined,
                channelThreadKey: req.key.channelThreadKey,
                turnId: handle.id,
                threadContext: req.init?.threadContext,
                actionContext: req.actionContext,
                persistTranscript: true,
                persistUserTranscript: !conversation.promptPersisted,
                // Where the session stands in a chat, the caller records the
                // answer as it sends it, so the recorder writing it too would
                // say it twice, or say one that never went out.
                persistAssistantTranscript: !this.runLineDeps?.lines.stands(romeSessionId),
              })
            : null;

        log.info("agent.session.runTurn response ready", {
          ...baseLogFields,
          sessionId: session.sessionId,
          turnId: handle.id,
          durationMs: Date.now() - requestStartedAt,
        });

        const stream = ctx.openStream<StreamAgentEvent>(`agent.turn:${handle.id}`);
        // A turn a person's message started shows the chat's typing indicator
        // while it writes a message, as the dashboard shows its dots, and the
        // message's status as the work on it stands.
        const typing =
          this.observeTurn?.({
            agentName: req.key.agentName,
            turnId: handle.id,
            channel: thread?.channel,
            threadId: thread?.threadId,
            chatId: romeSessionId,
            ...(req.platformMessageId ? { messageKey: req.platformMessageId } : {}),
            initiatedBy,
            // Read at the turn's first event, once the session has its provider.
            providerId: () => session.providerId,
          }) ?? null;
        const textPrivate =
          thread?.channel !== undefined && this.isTextPrivate?.(req.key.agentName) === true;
        // Drain the per-turn events into the IPC stream.
        void (async () => {
          let liveStream: ReturnType<AgentTurnStreamRegistry["register"]> | null = null;
          let endChatTurn: (() => void) | null = null;
          try {
            for await (const event of handle.events()) {
              const msg = withRomeSession(event, romeSession);
              typing?.event(msg as Parameters<TurnTyping["event"]>[0]);
              // Recorded first, so a turn that opens its conversation has its
              // row before its stream can be asked for.
              if (recorder) {
                await recordAgentTraceBestEffort(recorder, msg, log, {
                  turnId: handle.id,
                  source: "agent-session-bridge",
                });
              }
              if (!liveStream && msg.type === "turn_start" && this.turnStreams) {
                try {
                  liveStream = this.turnStreams.register({
                    sessionId: msg.sessionId,
                    // The conversation the turn is recorded in; the session id
                    // is the agent's runtime session, not a chat.
                    chatId: romeSessionId,
                    turnId: msg.turnId,
                  });
                  if (thread?.connectionId && this.turnStartedInChat) {
                    endChatTurn = this.turnStartedInChat(
                      { connectionId: thread.connectionId, chatId: thread.threadId as ChatId },
                      { turnId: msg.turnId },
                    );
                  }
                } catch (err) {
                  log.warn("failed to register agent turn stream", {
                    turnId: handle.id,
                    error: err instanceof Error ? err.message : String(err),
                  });
                }
              }
              // The trace keeps a private turn's text; the worker never gets it.
              stream.send(textPrivate && msg.type === "result" ? { ...msg, content: "" } : msg);
            }
            stream.close();
          } catch (err) {
            log.warn("error draining agent turn into IPC stream", {
              turnId: handle.id,
              error: err instanceof Error ? err.message : String(err),
            });
            stream.close({ error: err instanceof Error ? err : new Error(String(err)) });
          } finally {
            typing?.end();
            workerWatch.release();
            liveStream?.finish();
            endChatTurn?.();
          }
        })();

        return { turnId: handle.id, sessionId: session.sessionId, romeSession };
      });
    });

    rpc.handle<{ key: AgentSessionKey; reason?: string }, { ok: true }>(
      "agent.session.interrupt",
      async (req) => {
        const sess = this.manager.find(req.key);
        if (sess) {
          await sess.stop(req.reason);
        }
        return { ok: true };
      },
    );
  }

  /**
   * The worker names a working dir from app code, so an explicit one must
   * resolve inside the projects root. Without one, a new `system:summon` run inherits
   * the working dir of the open agent session whose action asked for it, as
   * `execute_subagent` inherits its parent's. Summon sends no channel-thread
   * key, so a summon run without a `sessionId` always opens a new session.
   * Every other run, and every resume, gets no dir from here: the manager
   * reopens a resumed session where its transcript was written, else uses the
   * default project.
   */
  private async resolveRunWorkingDir(req: RunTurnRequest): Promise<string | undefined> {
    const requested = req.init?.workingDir;
    if (requested !== undefined) {
      return await resolveProjectWorkingDirWithinRoot(requested, this.projectsRoot);
    }
    if (req.sessionId || req.actionContext?.actionName !== SUMMON_ACTION) return undefined;
    const callerSessionId = req.actionContext?.sessionId;
    return callerSessionId ? this.manager.findWorkingDirBySessionId(callerSessionId) : undefined;
  }
}

interface TurnWorkerWatch {
  /** Stops watching. Call once the turn has ended. */
  release(): void;
  /** Interrupts the turn now and stops watching, so a later disconnect does not interrupt it again. */
  interrupt(reason: string): void;
}

/**
 * Interrupts `handle`'s turn when `rpc` disconnects. A worker that already
 * disconnected still gets its turn interrupted, because `IpcRpc.onDisconnect`
 * runs a late subscriber on the next microtask. Never throws: an interrupt
 * that fails is logged.
 */
function interruptTurnOnWorkerDisconnect(
  rpc: IpcRpc,
  handle: AgentTurnHandle,
  logFields: Record<string, unknown>,
): TurnWorkerWatch {
  let watching = true;
  let offDisconnect: () => void = () => undefined;
  const interrupt = (reason: string): void => {
    if (!watching) return;
    watching = false;
    offDisconnect();
    log.info("interrupting agent turn", { ...logFields, reason });
    void (async () => {
      try {
        await handle.stop(reason);
      } catch (err) {
        log.warn("failed to interrupt agent turn", {
          ...logFields,
          reason,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })();
  };
  offDisconnect = rpc.onDisconnect(() => interrupt(WORKER_DISCONNECTED_REASON));
  return {
    release: () => {
      watching = false;
      offDisconnect();
    },
    interrupt,
  };
}

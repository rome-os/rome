// The Session aggregate: one agent's conversation from one reset to the next.
// Vocabulary: docs/concepts/sessions.md. Repository port: ./session-repository.ts.

import type { TurnTier } from "./turn-tier.js";
import { v7 as uuidv7 } from "uuid";

export type SessionId = string;
export type AgentName = string;
/** Opaque to Sessions. Minted by whatever opens a session and comes back to
 *  it, it names a run of sessions across resets. At most one session per
 *  continuity key and agent is active. docs/concepts/sessions.md#continuity-key */
export type ContinuityKey = string;
export type SessionStatus = "active" | "completed" | "error";
/**
 * What a session serves, fixed for its life: a conversation, an action, a
 * fork or a subagent call. An opener states conversation or action; the agent
 * context makes forks and subagents itself.
 */
export type SessionKind = "conversation" | "action" | "fork" | "subagent";

export interface CreateSessionOptions {
  continuityKey?: ContinuityKey;
  workingDir?: string;
  /** The fingerprint of the setup the session opens with ({@link Session.setup}). */
  setup?: string;
  /** @deprecated A persisted fork's session must have the id the fork minted
   *  when its turn started, because the fork's chat and the turn's events
   *  already carry it. Every other caller leaves it out and Sessions mints
   *  the id. Goes when a fork's chat stops reusing the session id as its own. */
  deprecatedId?: SessionId;
}

export interface ReplaceSessionOptions {
  workingDir?: string;
  /** Why the reset replaces the session (SessionRenewal reason). */
  reason?: string;
  /** The fingerprint of the setup the successor opens with. */
  setup?: string;
  /** The handoff the retired session left for the successor ({@link Session.handoff}). */
  handoff?: string;
}

/** What one turn ran on. */
export interface TurnRun {
  provider: string;
  modelThreadId?: string;
  model?: string;
  reasoningEffort?: string;
  /** Where the turn left the provider's thread, so a fork can branch at it.
   *  Recorded only with a `modelThreadId`. */
  checkpoint?: { turnId: string; checkpointId: string };
  /** How many tokens the context held at the turn's last model request, when the provider said. */
  contextTokens?: number;
}

/** Where a completed turn left the provider's thread. Opaque to Sessions:
 *  each provider spells `checkpointId` its own way. */
export interface TurnCheckpoint {
  sessionId: SessionId;
  turnId: string;
  provider: string;
  modelThreadId: string;
  checkpointId: string;
}

/** A session's stored state, as the repository reads and writes it. */
export interface SessionState {
  id: SessionId;
  agentName: AgentName;
  continuityKey: ContinuityKey | null;
  status: SessionStatus;
  provider: string | null;
  modelThreadId: string | null;
  model: string | null;
  reasoningEffort: string | null;
  workingDir: string | null;
  setup: string | null;
  /** The session that replaced this one in a reset, or null. */
  supersededBy: SessionId | null;
  /** Why the reset replaced it, or null. */
  supersededFor: string | null;
  /** The handoff this session started from, or null. */
  handoff: string | null;
  /** The context's size at the last turn that reported one, in tokens, or null. */
  contextTokens: number | null;
  /** The tier of the last turn that was not a continuation: what a retry, a
   *  reminder or a recovery carries on (docs/design/access.md). Absent or null
   *  when none ran, and then a continuation's tools are limited. */
  workTier?: TurnTier | null;
  createdAt: Date;
  lastActiveAt: Date;
}

/** The facts a session can change after it is created. The repository writes
 *  only the ones that changed, so two instances of one session, each changing
 *  a different fact, never undo each other's write. */
export type SessionChange =
  | "turn"
  | "model"
  | "reasoningEffort"
  | "workingDir"
  | "lastActiveAt"
  | "status"
  | "contextTokens"
  | "setup"
  | "workTier";

/**
 * One agent's conversation from one reset to the next: the agent, what it last
 * ran on and where, and whether it is still open. It holds nothing about
 * whoever uses it. Every change is in memory until the repository saves it.
 */
export class Session {
  private state: SessionState;
  private readonly changes = new Set<SessionChange>();
  /** Checkpoints recorded since the last save, one per turn. */
  private readonly checkpoints = new Map<string, TurnCheckpoint>();

  private constructor(state: SessionState) {
    this.state = state;
  }

  /** Birth. Sessions mints the id unless `deprecatedId` is given. The session
   *  starts active, on no provider. */
  static create(agentName: AgentName, options: CreateSessionOptions = {}): Session {
    const now = new Date();
    return new Session({
      id: options.deprecatedId ?? uuidv7(),
      agentName,
      continuityKey: options.continuityKey ?? null,
      status: "active",
      provider: null,
      modelThreadId: null,
      model: null,
      reasoningEffort: null,
      workingDir: options.workingDir ?? null,
      setup: options.setup ?? null,
      supersededBy: null,
      supersededFor: null,
      handoff: null,
      contextTokens: null,
      workTier: null,
      createdAt: now,
      lastActiveAt: now,
    });
  }

  /** A session as the repository read it. Only the repository calls this. */
  static restore(state: SessionState): Session {
    return new Session({ ...state });
  }

  get id(): SessionId {
    return this.state.id;
  }
  get agentName(): AgentName {
    return this.state.agentName;
  }
  get continuityKey(): ContinuityKey | null {
    return this.state.continuityKey;
  }
  get status(): SessionStatus {
    return this.state.status;
  }
  get provider(): string | null {
    return this.state.provider;
  }
  /** The provider's thread for this session, which a resume continues. */
  get modelThreadId(): string | null {
    return this.state.modelThreadId;
  }
  /** The session model pin: the model that produced its history. */
  get model(): string | null {
    return this.state.model;
  }
  /** The effort the last turn ran with, in the provider's own terms. Display only. */
  get reasoningEffort(): string | null {
    return this.state.reasoningEffort;
  }
  get workingDir(): string | null {
    return this.state.workingDir;
  }
  /**
   * A fingerprint of the setup the session opened with: its agent's
   * instructions and identity, and its tools. Fixed for the session's life.
   * Null when the session was opened before setups were recorded, or for an
   * agent whose policy does not replace a session on a setup change.
   * docs/concepts/sessions.md#setup
   */
  get setup(): string | null {
    return this.state.setup;
  }
  /**
   * The session that replaced this one in a reset, or null. A superseded
   * session is completed, and whatever still names it by id, such as a
   * scheduled wake-up, reaches the chat through its successor.
   */
  get supersededBy(): SessionId | null {
    return this.state.supersededBy;
  }
  /** Why a reset replaced this session, or null when none did. */
  get supersededFor(): string | null {
    return this.state.supersededFor;
  }
  /**
   * The note the session it replaced wrote for it in a renewal: what was in
   * progress, agreed and still open. Fixed for the session's life. Null when
   * no renewal handoff was written. docs/concepts/sessions.md#handoff
   */
  get handoff(): string | null {
    return this.state.handoff;
  }
  /**
   * How many tokens the provider's context held at the last turn that said:
   * its latest model request's input. Null until a turn reports one.
   */
  get contextTokens(): number | null {
    return this.state.contextTokens;
  }
  /** The tier of the last turn that was not a continuation, or null when none ran. */
  get workTier(): TurnTier | null {
    return this.state.workTier ?? null;
  }
  /** Records the tier of a turn that is not a continuation. True when it changed. */
  recordWorkTier(tier: TurnTier): boolean {
    if (this.state.workTier === tier) return false;
    this.state.workTier = tier;
    this.changes.add("workTier");
    return true;
  }
  get createdAt(): Date {
    return this.state.createdAt;
  }
  get lastActiveAt(): Date {
    return this.state.lastActiveAt;
  }

  /** @deprecated Whether the provider has a thread for this session, which the
   *  dashboard reads as "this fork chat can continue". Sessions should answer
   *  that question itself. */
  get deprecatedHasModelThread(): boolean {
    return this.state.modelThreadId !== null;
  }

  /**
   * What the last turn ran on, in one call. Provider, thread and model are
   * written together: a provider with no thread yet clears a stale thread and
   * model, so a resume never replays another provider's thread (the session
   * model pin rule). Effort and checkpoint are written only when given, and
   * a checkpoint only with a thread to branch from.
   */
  recordTurn(run: TurnRun): void {
    this.state.provider = run.provider;
    this.state.modelThreadId = run.modelThreadId ?? null;
    this.state.model = run.model ?? null;
    this.changes.add("turn");
    if (run.reasoningEffort !== undefined) {
      this.state.reasoningEffort = run.reasoningEffort;
      this.changes.add("reasoningEffort");
    }
    if (run.contextTokens !== undefined) {
      this.state.contextTokens = run.contextTokens;
      this.changes.add("contextTokens");
    }
    if (run.checkpoint && run.modelThreadId) {
      this.checkpoints.set(run.checkpoint.turnId, {
        sessionId: this.state.id,
        turnId: run.checkpoint.turnId,
        provider: run.provider,
        modelThreadId: run.modelThreadId,
        checkpointId: run.checkpoint.checkpointId,
      });
    }
  }

  /**
   * Forgets the session model pin, keeping the provider and its thread: the
   * next turn resolves its model as a new session's first turn would, and its
   * success pins the model it ran. docs/concepts/sessions.md#model-pin
   */
  forgetModel(): void {
    this.state.model = null;
    this.changes.add("model");
  }

  /**
   * The session opens with setup `setup` from now on. Only for a session no
   * turn has run on: its thread has read no setup yet, so it starts on this one.
   */
  adoptSetup(setup: string): void {
    if (this.state.modelThreadId !== null) {
      throw new Error(`Session "${this.state.id}" has a thread and keeps the setup it opened with`);
    }
    this.state.setup = setup;
    this.changes.add("setup");
  }

  /** The provider's transcript now lives here. */
  moveTo(workingDir: string): void {
    this.state.workingDir = workingDir;
    this.changes.add("workingDir");
  }

  /** The session was just active. The reset policy reads `lastActiveAt` to
   *  measure how long a session has been idle. */
  touch(): void {
    this.state.lastActiveAt = new Date();
    this.changes.add("lastActiveAt");
  }

  /** Ends the session. It stops being the current session of its continuity
   *  key, and can still be read but not resumed. */
  complete(): void {
    this.state.status = "completed";
    this.state.lastActiveAt = new Date();
    this.changes.add("status");
    this.changes.add("lastActiveAt");
  }

  /**
   * A reset: completes this session and returns its successor, with the same
   * agent and continuity key, on no provider. The successor is not stored
   * until the repository's `replace` writes both.
   */
  replace(options: ReplaceSessionOptions = {}): Session {
    this.complete();
    const successor = Session.create(this.state.agentName, {
      continuityKey: this.state.continuityKey ?? undefined,
      workingDir: options.workingDir,
      setup: options.setup,
    });
    successor.state.handoff = options.handoff ?? null;
    // The work a continuation carries on goes on in the successor too.
    successor.state.workTier = this.state.workTier ?? null;
    this.state.supersededBy = successor.id;
    this.state.supersededFor = options.reason ?? null;
    return successor;
  }

  /** The state to write. Only the repository calls this. */
  snapshot(): SessionState {
    return { ...this.state };
  }

  /** The facts changed since the last save, and the checkpoints recorded
   *  since then, one per turn. Only the repository calls this, and
   *  `markSaved` once they are written. */
  pendingChanges(): { changes: ReadonlySet<SessionChange>; checkpoints: TurnCheckpoint[] } {
    return { changes: new Set(this.changes), checkpoints: [...this.checkpoints.values()] };
  }

  /** Only the repository calls this, after a save. */
  markSaved(): void {
    this.changes.clear();
    this.checkpoints.clear();
  }
}

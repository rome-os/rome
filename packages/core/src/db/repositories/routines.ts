import { and, eq, inArray, isNotNull, like, sql } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import { routineRuns, routines } from "../schema.js";
import type { DrizzleDb, DrizzleTx } from "../index.js";
import { actorOfOwner } from "../../access/owner-actor.js";
import {
  currentSessionActor,
  guardianActor,
  type SessionActor,
} from "../../access/session-actor.js";
import { actionExecutionContext } from "../../apps/actions/context.js";
import {
  ACTIVE_ROUTINE_RUN_STATUSES,
  type DeleteRoutineResult,
  type Routine,
  type Trigger,
} from "../../routines/types.js";

type RoutineRow = typeof routines.$inferSelect;

export function toRoutine(row: RoutineRow): Routine {
  return {
    id: row.id,
    name: row.name,
    key: row.key ?? undefined,
    managedBy: row.managedBy ?? undefined,
    enabled: row.enabled ?? true,
    trigger: row.trigger as Trigger,
    actionName: row.actionName,
    ...(row.account === null ? {} : { account: row.account }),
    args: (row.args ?? {}) as Record<string, unknown>,
    ...(row.keepTriggerPayload === false ? { keepTriggerPayload: false } : {}),
    createdAt: row.createdAt,
    lastFiredAt: row.lastFiredAt ?? undefined,
    nextRunAt: row.nextRunAt ?? undefined,
  };
}

/**
 * A routine row as the dashboard's `/routines` routes answer it. Who created
 * it stays in core: only the routine engine reads it ({@link RoutinesRepository.creatorOf}).
 */
export function publicRoutineRow<T extends RoutineRow>(row: T): Omit<T, "createdBy"> {
  const { createdBy: _createdBy, ...rest } = row;
  return rest;
}

/**
 * Who a routine its creator names for a person serves, by owner key
 * ("guardian", "visitor:<account>"), such as a Concierge's daily briefs.
 */
export interface RoutineOwner {
  owner: string;
}

/** Why a community account's routine is refused. */
export const COMMUNITY_ROUTINE_REFUSAL =
  "A community account cannot create a routine: a routine acts for a person.";

/**
 * Who a routine created now acts for. One that names its person, or an
 * owner (as {@link RoutineOwner}), acts for them. An app's routine is the
 * guardian's. Otherwise the person of the action or request creating it; an
 * action that acts for no one (a turn with more than one person's input)
 * makes it act for no one, and so does a creator no person can be told for.
 * A community account creates none: a routine acts for a person, and that
 * account is no person. One that acts for no one fires with no actor, which
 * can be the guardian's, and a community account's work never is
 * (docs/product/access/between-concepts.md, requirement 6).
 */
export async function routineCreator(
  db: DrizzleDb,
  given: { createdBy?: SessionActor | RoutineOwner; managedBy?: string },
): Promise<SessionActor | null> {
  const creator = await creatorOf(db, given);
  if (creator?.kind === "community") {
    throw new Error(COMMUNITY_ROUTINE_REFUSAL);
  }
  return creator;
}

async function creatorOf(
  db: DrizzleDb,
  given: { createdBy?: SessionActor | RoutineOwner; managedBy?: string },
): Promise<SessionActor | null> {
  if (given.createdBy && "owner" in given.createdBy) {
    return (await actorOfOwner(db, given.createdBy.owner)) ?? { kind: "anonymous" };
  }
  if (given.createdBy !== undefined) return given.createdBy;
  if (given.managedBy) return (await guardianActor(db)) ?? null;
  const store = actionExecutionContext.getStore();
  if (store) return store.actor ?? { kind: "anonymous" };
  return (await currentSessionActor()) ?? { kind: "anonymous" };
}

/** The actions whose args name the chat they send into, and the arg that names it. */
const CHAT_ARG_OF_ACTION: Record<string, string> = {
  resume_session: "threadId",
  send_message: "threadId",
  send_user_message: "sessionId",
};

/**
 * The chat a routine works for: the chat its args send into (`threadId` of
 * `system:resume_session` and `system:send_message`, `sessionId` of `system:send_user_message`),
 * else the chat it was made in: `madeIn`, or the webchat chat whose turn
 * creates it. Null when neither names one. Migration 0134 fills older rows by
 * their args alone, as nothing on them says where they were made.
 */
export function routineChatOf(
  actionName: string,
  args: Record<string, unknown>,
  madeIn?: string,
): string | null {
  const named = chatNamedByArgs(actionName, args);
  if (named) return named;
  if (madeIn) return madeIn;
  const context = actionExecutionContext.getStore()?.channelContext;
  return context?.channel === "webchat" && context.threadId ? context.threadId : null;
}

/** The chat a routine's args send into, or null when they name none. */
export function chatNamedByArgs(actionName: string, args: Record<string, unknown>): string | null {
  const arg = CHAT_ARG_OF_ACTION[actionName.replace(/^system:/, "")];
  const value = arg ? args[arg] : undefined;
  return typeof value === "string" && value ? value : null;
}

export class RoutinesRepository {
  constructor(private db: DrizzleDb) {}

  /**
   * @deprecated Renames the action of every routine saved under an action's
   * old bare name, such as `send_message`, to its full ID, such as
   * `system:send_message`. Goes once no instance has a routine saved under an
   * old name.
   */
  async deprecatedQualifyActionNames(fullIdOf: Readonly<Record<string, string>>): Promise<number> {
    let renamed = 0;
    for (const [oldName, fullId] of Object.entries(fullIdOf)) {
      const updated = await this.db
        .update(routines)
        .set({ actionName: fullId })
        .where(eq(routines.actionName, oldName))
        .returning({ id: routines.id });
      renamed += updated.length;
    }
    return renamed;
  }

  /**
   * @deprecated Rewrites each routine whose saved call `rewrite` changes, and
   * answers their ids. Goes once no instance has a routine saved under an old call.
   */
  async deprecatedRewriteCalls(
    rewrite: (
      actionName: string,
      args: Record<string, unknown>,
    ) => { actionName: string; account?: string; args: Record<string, unknown> } | undefined,
  ): Promise<string[]> {
    const changed: string[] = [];
    for (const { id, name, actionName, args } of await this.db.select().from(routines)) {
      const call = rewrite(actionName, (args ?? {}) as Record<string, unknown>);
      if (!call) continue;
      // A routine named for its action has no name of its own, and still has none.
      const unnamed = name === actionName || name === actionName.slice(actionName.indexOf(":") + 1);
      await this.db
        .update(routines)
        .set({
          actionName: call.actionName,
          account: call.account ?? null,
          args: call.args,
          ...(unnamed ? { name: call.actionName } : {}),
        })
        .where(eq(routines.id, id));
      changed.push(id);
    }
    return changed;
  }

  /** Puts the device `to` in each `device:<tool>` routine that names one of
   *  `from`, and answers those routines. */
  async moveDevice(from: readonly string[], to: string) {
    if (from.length === 0) return [];
    return this.db
      .update(routines)
      .set({ account: to })
      .where(and(like(routines.actionName, "device:%"), inArray(routines.account, [...from])))
      .returning();
  }

  /** Writes `only`, the one account a service has, in each routine that means it and
   *  names none: as its action's account, and as its trigger's. A paused routine and an
   *  agent's wait too. `inArgs` answers the arguments with the only account in them, for
   *  an action that takes it there. Answers the routines it changed. */
  nameOnlyAccount(
    tx: DrizzleTx,
    only: { service: string; account: string } | undefined,
    inArgs: (
      actionName: string,
      args: Record<string, unknown>,
    ) => Record<string, unknown> | undefined,
  ): Routine[] {
    return tx
      .select()
      .from(routines)
      .all()
      .flatMap((row) => {
        const trigger = row.trigger as Trigger;
        const ofAction =
          only && row.account === null && row.actionName.startsWith(`${only.service}:`);
        const ofEvent =
          only &&
          trigger.type === "event-bus" &&
          trigger.account === undefined &&
          trigger.eventName.trim().startsWith(`provider:event:${only.service}.`);
        const args = inArgs(row.actionName, (row.args ?? {}) as Record<string, unknown>);
        if (!ofAction && !ofEvent && !args) return [];
        const named = {
          ...row,
          ...(ofAction ? { account: only.account } : {}),
          ...(ofEvent ? { trigger: { ...trigger, account: only.account } } : {}),
          ...(args ? { args } : {}),
        };
        tx.update(routines)
          .set({ account: named.account, trigger: named.trigger, args: named.args })
          .where(eq(routines.id, row.id))
          .run();
        return [toRoutine(named)];
      });
  }

  async findAll() {
    const rows = await this.db.select().from(routines);
    return rows;
  }

  async findEnabled() {
    const rows = await this.db.select().from(routines).where(eq(routines.enabled, true));
    return rows;
  }

  async findById(id: string) {
    const rows = await this.db.select().from(routines).where(eq(routines.id, id));
    return rows[0] ?? null;
  }

  /**
   * The person a routine's fires act for, as stored: who created it, or the
   * guardian for one no person made, or `anonymous` for one made in work that
   * acts for no one. Null for a row from before the record, whose fires act
   * for its chat's owner. Undefined when no such routine exists.
   */
  async creatorOf(id: string): Promise<SessionActor | null | undefined> {
    const rows = await this.db
      .select({ createdBy: routines.createdBy })
      .from(routines)
      .where(eq(routines.id, id));
    if (rows.length === 0) return undefined;
    return (rows[0].createdBy as SessionActor | null) ?? null;
  }

  /** The trigger type shared by every routine named `name`. Names are not
   * unique, so this is null when the routines disagree or none has the name. */
  async findTriggerTypeByName(name: string): Promise<string | null> {
    const rows = await this.db
      .select({ trigger: routines.trigger })
      .from(routines)
      .where(eq(routines.name, name));
    const types = new Set(rows.map((row) => (row.trigger as Trigger).type));
    return types.size === 1 ? [...types][0] : null;
  }

  /** The routines that work for chat `chatId`, as stored rows. */
  async findByChat(chatId: string) {
    return this.db.select().from(routines).where(eq(routines.chatId, chatId));
  }

  /** The routines that work for some chat, as stored rows. */
  async findWithChat() {
    return this.db.select().from(routines).where(isNotNull(routines.chatId));
  }

  /** Look up a routine by its caller-assigned `key`. Used by create_routine to
   * reject a duplicate key before insert (the column's UNIQUE constraint is the
   * authoritative backstop). Returns null when the key is unused. */
  async findByKey(key: string): Promise<Routine | null> {
    const rows = await this.db.select().from(routines).where(eq(routines.key, key));
    return rows[0] ? toRoutine(rows[0]) : null;
  }

  /** Domain-typed read for app actions. `findAll` returns raw rows (trigger as
   * `unknown`, nullable timestamps) for in-process callers that map them with
   * `toRoutine`; this returns `Routine` so the published SDK boundary speaks
   * the domain type instead of leaking drizzle row shapes. */
  async listRoutines(): Promise<Routine[]> {
    const rows = await this.findAll();
    return rows.map(toRoutine);
  }

  /** The apps that manage at least one routine. */
  async managingAppIds(): Promise<string[]> {
    const rows = await this.db
      .selectDistinct({ managedBy: routines.managedBy })
      .from(routines)
      .where(isNotNull(routines.managedBy));
    return rows.flatMap((row) => (row.managedBy ? [row.managedBy] : []));
  }

  /**
   * Deletes the routines these apps manage, with their run history. Nobody can
   * maintain a routine once its app is gone. A routine with an active run is
   * kept, and a later call deletes it once the run ends. Returns the ids of the
   * deleted routines.
   */
  async deleteManagedRoutines(
    appIds: readonly string[],
  ): Promise<{ deleted: string[]; kept: number }> {
    const result = { deleted: [] as string[], kept: 0 };
    if (appIds.length === 0) return result;
    const rows = await this.db
      .select({ id: routines.id, managedBy: routines.managedBy })
      .from(routines)
      .where(inArray(routines.managedBy, [...appIds]));
    for (const row of rows) {
      const outcome = await this.deleteIfNoActiveRuns(row.id, row.managedBy ?? undefined);
      if (outcome.status === "deleted") result.deleted.push(row.id);
      else if (outcome.status === "active-runs") result.kept += 1;
    }
    return result;
  }

  /** Delete a routine only if it has no in-flight runs. The active-run count
   * and the delete run in one transaction so a run can't start (or finish)
   * between check and delete — without it, a concurrent fire could be counted
   * as absent and then orphaned by the delete (TOCTOU). Returns which branch
   * was taken so the caller can report it without a second, racy lookup.
   *
   * A routine with `managedBy` set is owned by an app and can only be deleted by
   * that app: pass `actor` = the managing app's id to authorize it. A user-facing
   * delete (dashboard, or the agent's delete_routine) leaves `actor` unset and is
   * refused with `{ status: "managed" }` — the app keeps sole control so a user
   * can't prune a routine the app recreates on its next sync. */
  async deleteIfNoActiveRuns(id: string, actor?: string): Promise<DeleteRoutineResult> {
    return this.db.transaction((tx): DeleteRoutineResult => {
      const routine = tx
        .select({ name: routines.name, managedBy: routines.managedBy })
        .from(routines)
        .where(eq(routines.id, id))
        .get();
      if (!routine) return { status: "not-found" };

      // Refuse unless the caller is the owning app. Checked before the active-run
      // count so a managed routine reports "managed" regardless of run state.
      if (routine.managedBy && routine.managedBy !== actor) {
        return { status: "managed", managedBy: routine.managedBy };
      }

      const active = tx
        .select({ count: sql<number>`count(*)` })
        .from(routineRuns)
        .where(
          and(
            eq(routineRuns.routineId, id),
            inArray(routineRuns.status, [...ACTIVE_ROUTINE_RUN_STATUSES]),
          ),
        )
        .get();
      const activeRuns = Number(active?.count ?? 0);
      if (activeRuns > 0) return { status: "active-runs", activeRuns };

      // routine_runs.routineId is a non-cascading FK to routines.id, so the
      // (terminal) run history must go first or the routine delete violates it.
      // Same transaction → the history can't outlive the routine, nor vice versa.
      tx.delete(routineRuns).where(eq(routineRuns.routineId, id)).run();
      tx.delete(routines).where(eq(routines.id, id)).run();
      return { status: "deleted", name: routine.name };
    });
  }

  async create(data: {
    name: string;
    key?: string;
    managedBy?: string;
    trigger: Trigger;
    actionName: string;
    account?: string;
    args: Record<string, unknown>;
    enabled?: boolean;
    nextRunAt?: Date;
    keepTriggerPayload?: boolean;
    /** Who its fires act for; absent, {@link routineCreator} decides. */
    createdBy?: SessionActor | RoutineOwner;
    /** The chat it works for; absent, {@link routineChatOf} decides. Null for none. */
    chatId?: string | null;
    /** The chat it is made in, when no webchat turn makes it (a chat's card). */
    madeIn?: string;
  }): Promise<string> {
    const id = uuid();
    const now = new Date();
    const chatId =
      data.chatId === undefined
        ? routineChatOf(data.actionName, data.args, data.madeIn)
        : data.chatId;
    const createdBy = await routineCreator(this.db, data);
    await this.db.insert(routines).values({
      id,
      name: data.name,
      key: data.key ?? null,
      managedBy: data.managedBy ?? null,
      enabled: data.enabled ?? true,
      trigger: data.trigger as unknown,
      actionName: data.actionName,
      account: data.account ?? null,
      args: data.args as unknown,
      keepTriggerPayload: data.keepTriggerPayload ?? true,
      createdBy,
      chatId,
      createdAt: now,
      lastFiredAt: null,
      nextRunAt: data.nextRunAt ?? null,
    });
    return id;
  }

  async update(
    id: string,
    data: Partial<{
      name: string;
      enabled: boolean;
      trigger: Trigger;
      actionName: string;
      account: string | null;
      args: Record<string, unknown>;
      nextRunAt: Date | null;
      keepTriggerPayload: boolean;
    }>,
  ) {
    const values: Record<string, unknown> = {};
    if (data.name !== undefined) values.name = data.name;
    if (data.enabled !== undefined) values.enabled = data.enabled;
    if (data.trigger !== undefined) values.trigger = data.trigger;
    if (data.actionName !== undefined) values.actionName = data.actionName;
    if (data.account !== undefined) values.account = data.account;
    if (data.args !== undefined) values.args = data.args;
    if (data.nextRunAt !== undefined) values.nextRunAt = data.nextRunAt;
    if (data.keepTriggerPayload !== undefined) values.keepTriggerPayload = data.keepTriggerPayload;

    await this.db.update(routines).set(values).where(eq(routines.id, id));
  }

  async updateLastFired(id: string, lastFiredAt: Date) {
    await this.db.update(routines).set({ lastFiredAt }).where(eq(routines.id, id));
  }

  async updateNextRun(id: string, nextRunAt: Date | null) {
    await this.db.update(routines).set({ nextRunAt }).where(eq(routines.id, id));
  }
}

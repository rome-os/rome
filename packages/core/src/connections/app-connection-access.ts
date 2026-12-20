import { and, eq, inArray, lt, or } from "drizzle-orm";
import type { AppConnectionErrorBody } from "@rome-os/app-runtime";
import { appConnectionInvocations } from "../db/schema.js";
import type { DrizzleDb } from "../db/index.js";

export type AppConnectionSideEffects = "read-only" | "write";
export type AppConnectionInvocationStatus =
  | "ready"
  | "running"
  | "succeeded"
  | "failed"
  | "outcome_unknown";

export type AppConnectionInvocationRecord = typeof appConnectionInvocations.$inferSelect;

/** The App connection calls in flight or recently finished, so that a write
 *  repeated with the same request id never runs twice. */
export class AppConnectionAccessRepository {
  constructor(private readonly db: DrizzleDb) {}

  createOrGetInvocation(input: {
    id: string;
    appId: string;
    connectionId: string;
    identity: string;
    operation: string;
    requestIdHash?: string | null;
    inputHash: string;
    input: unknown;
    sideEffects: AppConnectionSideEffects;
  }): { created: boolean; invocation: AppConnectionInvocationRecord } {
    return this.db.transaction((tx) => {
      if (input.requestIdHash) {
        const existing = tx
          .select()
          .from(appConnectionInvocations)
          .where(
            and(
              eq(appConnectionInvocations.appId, input.appId),
              eq(appConnectionInvocations.requestIdHash, input.requestIdHash),
            ),
          )
          .limit(1)
          .get();
        if (existing) return { created: false, invocation: existing };
      }
      const now = new Date();
      tx.insert(appConnectionInvocations)
        .values({
          ...input,
          requestIdHash: input.requestIdHash ?? null,
          input: input.input ?? null,
          status: "ready",
          errorCode: null,
          createdAt: now,
          updatedAt: now,
        })
        .run();
      return {
        created: true,
        invocation: tx
          .select()
          .from(appConnectionInvocations)
          .where(eq(appConnectionInvocations.id, input.id))
          .get()!,
      };
    });
  }

  async getInvocation(id: string): Promise<AppConnectionInvocationRecord | null> {
    const rows = await this.db
      .select()
      .from(appConnectionInvocations)
      .where(eq(appConnectionInvocations.id, id))
      .limit(1);
    return rows[0] ?? null;
  }

  async updateInvocation(
    id: string,
    status: AppConnectionInvocationStatus,
    errorCode?: AppConnectionErrorBody["code"] | null,
    clearInput = false,
  ): Promise<void> {
    await this.db
      .update(appConnectionInvocations)
      .set({
        status,
        errorCode: errorCode ?? null,
        ...(clearInput ? { input: null } : {}),
        updatedAt: new Date(),
      })
      .where(eq(appConnectionInvocations.id, id));
  }

  async transitionInvocation(
    id: string,
    from: AppConnectionInvocationStatus[],
    status: AppConnectionInvocationStatus,
    errorCode?: AppConnectionErrorBody["code"] | null,
    clearInput = false,
  ): Promise<boolean> {
    const result = await this.db
      .update(appConnectionInvocations)
      .set({
        status,
        errorCode: errorCode ?? null,
        ...(clearInput ? { input: null } : {}),
        updatedAt: new Date(),
      })
      .where(
        and(eq(appConnectionInvocations.id, id), inArray(appConnectionInvocations.status, from)),
      );
    return Number(result.changes ?? 0) > 0;
  }

  /** At startup nothing is in flight: an unstarted call failed, and a started
   *  one has an unknown outcome. */
  async recoverInterruptedInvocations(now = new Date()): Promise<number> {
    return this.endInFlight(undefined, now);
  }

  async pruneExpiredData(before: Date): Promise<{ invocations: number }> {
    await this.endInFlight(before, new Date());
    const deleted = await this.db
      .delete(appConnectionInvocations)
      .where(
        and(
          inArray(appConnectionInvocations.status, ["succeeded", "failed", "outcome_unknown"]),
          or(
            eq(appConnectionInvocations.sideEffects, "read-only"),
            lt(appConnectionInvocations.updatedAt, before),
          ),
        ),
      );
    return { invocations: Number(deleted.changes ?? 0) };
  }

  private async endInFlight(updatedBefore: Date | undefined, now: Date): Promise<number> {
    let ended = 0;
    for (const [from, status, errorCode] of [
      ["ready", "failed", "capability_unavailable"],
      ["running", "outcome_unknown", "outcome_unknown"],
    ] as const) {
      const result = await this.db
        .update(appConnectionInvocations)
        .set({ status, errorCode, input: null, updatedAt: now })
        .where(
          and(
            eq(appConnectionInvocations.status, from),
            updatedBefore ? lt(appConnectionInvocations.updatedAt, updatedBefore) : undefined,
          ),
        );
      ended += Number(result.changes ?? 0);
    }
    return ended;
  }
}

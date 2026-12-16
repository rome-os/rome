// Access's rules of roles: which role each person has in this Rome, and which
// installations are trusted. It knows persons and installations only by id and
// depends on no other context; the steps that also need Identity are in
// application/. Vocabulary: docs/design/access.md.

import { eq, sql } from "drizzle-orm";
import type { DrizzleDb, DrizzleTx } from "../db/index.js";
import { members, settings } from "../db/schema.js";

/** What a person is in this Rome: its guardian, or a member. */
export type Role = "guardian" | "member";

/** A person with a role, known by their id. */
export interface Member {
  personId: string;
  role: Role;
}

/** Asked to revoke the guardian's role. The guardian's role is never revoked. */
export class GuardianRemovalError extends Error {
  constructor() {
    super("The guardian's role cannot be revoked");
    this.name = "GuardianRemovalError";
  }
}

/** Asked to make a person the guardian while another person is. */
export class GuardianTakenError extends Error {
  constructor(readonly personId: string) {
    super(`Person ${personId} cannot be the guardian: another person is`);
    this.name = "GuardianTakenError";
  }
}

/**
 * Answers who has a role in this Rome and which: exactly one guardian once
 * one is granted, and any number of members. Sessions and app permissions are
 * separate modules of the Access context, not part of this class.
 */
export class Access {
  /** The same reads and writes, answered synchronously. */
  readonly sync: SyncAccess;

  constructor(db: DrizzleDb) {
    this.sync = new SyncAccess(db);
  }

  /** The person's role, or null when they have none. */
  async roleOf(personId: string): Promise<Role | null> {
    return this.sync.roleOf(personId);
  }

  /** Every person with a role, the guardian first, then members in the order
   *  they were granted it. */
  async members(): Promise<Member[]> {
    return this.sync.members();
  }

  /** When this person gained their current membership, without reading sign-in state. */
  async joinedAt(personId: string): Promise<Date | null> {
    return this.sync.joinedAt(personId);
  }

  /**
   * Gives the person `role`. Granting a role the person has changes nothing,
   * and so does granting the guardian `member`: the guardian is never
   * demoted. Rejects with {@link GuardianTakenError}, changing nothing, when
   * `role` is guardian and another person is the guardian.
   */
  async grant(personId: string, role: Role): Promise<void> {
    this.sync.grant(personId, role);
  }

  /**
   * Takes the person's role away. Does nothing for a person with none.
   * Rejects with {@link GuardianRemovalError}, changing nothing, for the
   * guardian.
   */
  async revoke(personId: string): Promise<void> {
    this.sync.revoke(personId);
  }

  /** Records that the installation is trusted. Trusting a trusted installation
   *  changes nothing. */
  async trust(installationId: string): Promise<void> {
    this.sync.trust(installationId);
  }

  /** Ends the installation's trust. Does nothing for one that is not trusted. */
  async stopTrusting(installationId: string): Promise<void> {
    this.sync.stopTrusting(installationId);
  }

  /** Whether someone trusted the installation and has not stopped. Access
   *  cannot see whether Rome is still in it: a caller that needs a trust that
   *  counts now must also check the installation with Connections. */
  async isTrusted(installationId: string): Promise<boolean> {
    return this.sync.isTrusted(installationId);
  }

  /** The ids of the installations someone trusted and has not stopped
   *  trusting, in the order they were trusted. The list can include
   *  installations Rome has left, which trust nothing; whoever shows it keeps
   *  only the ones Connections still has. */
  async trusted(): Promise<string[]> {
    return this.sync.trusted();
  }
}

/**
 * The settings key under which Access keeps the ids of the trusted
 * installations, in the order they were trusted. Callers pass only the id
 * Rome Cloud gives each binding, never the platform's id for the place, so an
 * id of an installation Rome has left trusts nothing (docs/design/connections.md,
 * Installation).
 */
const TRUSTED_INSTALLATIONS_KEY = "access.trusted_installations";

/**
 * {@link Access}'s reads and writes, with the same answers and rules, run
 * synchronously so a caller can put several in one synchronous transaction.
 * Each throws where Access's rejects.
 */
export class SyncAccess {
  constructor(private readonly db: DrizzleDb | DrizzleTx) {}

  roleOf(personId: string): Role | null {
    return (
      this.db
        .select({ role: members.role })
        .from(members)
        .where(eq(members.identityId, personId))
        .get()?.role ?? null
    );
  }

  joinedAt(personId: string): Date | null {
    return (
      this.db
        .select({ createdAt: members.createdAt })
        .from(members)
        .where(eq(members.identityId, personId))
        .get()?.createdAt ?? null
    );
  }

  members(): Member[] {
    return this.db
      .select({ personId: members.identityId, role: members.role })
      .from(members)
      .orderBy(sql`${members.role} = 'guardian' DESC`, members.createdAt, sql`"members".rowid`)
      .all();
  }

  grant(personId: string, role: Role): void {
    const current = this.roleOf(personId);
    if (current === role || current === "guardian") return;
    if (role === "guardian") {
      const guardian = this.members().find((m) => m.role === "guardian");
      if (guardian) throw new GuardianTakenError(personId);
    }
    if (current === null) {
      this.db.insert(members).values({ identityId: personId, role, createdAt: new Date() }).run();
    } else {
      this.db.update(members).set({ role }).where(eq(members.identityId, personId)).run();
    }
  }

  revoke(personId: string): void {
    const current = this.roleOf(personId);
    if (current === null) return;
    if (current === "guardian") throw new GuardianRemovalError();
    this.db.delete(members).where(eq(members.identityId, personId)).run();
  }

  trust(installationId: string): void {
    const ids = this.trusted();
    if (!ids.includes(installationId)) this.keepTrusted([...ids, installationId]);
  }

  stopTrusting(installationId: string): void {
    const ids = this.trusted();
    if (ids.includes(installationId)) this.keepTrusted(ids.filter((id) => id !== installationId));
  }

  isTrusted(installationId: string): boolean {
    return this.trusted().includes(installationId);
  }

  trusted(): string[] {
    const row = this.db
      .select({ value: settings.value })
      .from(settings)
      .where(eq(settings.key, TRUSTED_INSTALLATIONS_KEY))
      .get();
    return Array.isArray(row?.value)
      ? row.value.filter((id): id is string => typeof id === "string")
      : [];
  }

  private keepTrusted(ids: string[]): void {
    const updatedAt = new Date();
    this.db
      .insert(settings)
      .values({ key: TRUSTED_INSTALLATIONS_KEY, value: ids, updatedAt })
      .onConflictDoUpdate({ target: settings.key, set: { value: ids, updatedAt } })
      .run();
  }
}

/** Access over `db`. */
export function createAccess(db: DrizzleDb): Access {
  return new Access(db);
}

/** Access's synchronous reads and writes on `tx`, so they join its transaction. */
export function accessWithinTx(tx: DrizzleTx): SyncAccess {
  return new SyncAccess(tx);
}

import { eq } from "drizzle-orm";
import type { DrizzleDb, DrizzleTx } from "../db/index.js";
import { settings } from "../db/schema.js";
import type { SettingsRepository } from "../db/repositories/settings.js";
import {
  invitedEmailsSavedWithinTx,
  type MemberContext,
  memberContext,
  memberContextWithinTx,
  memberEmails,
  memberEmailsWithinTx,
  ROME_CLOUD_EMAIL_PLATFORM,
  roleOfAccount,
} from "./application/members.js";
import {
  DASHBOARD_ACCESS_SETTING_KEY,
  INVITED_EMAILS_DONE_KEY,
  normalizeDashboardAccessConfig,
  readDashboardAccessRevision,
  readInvitedEmailsDoneRevision,
  type DashboardAccessConfig,
} from "./dashboard-access-config.js";
import { normalizeVisitorEmail } from "./visitor-email.js";
import { checkDashboardAccessLimits } from "@rome/api-types/dashboard-access";
import {
  MAX_PENDING_INVITES,
  readInvites,
  type StoredInvite,
  tokenMatches,
} from "./team-invites.js";

/** The dashboard allow-list as Rome Cloud receives it, with the revision it was saved under. */
export interface VisitorAllowList {
  emails: readonly string[];
  revision: number;
}

/**
 * Saves the invited emails to the members, and owns the settings record that
 * keeps the list's revision and the Rome Cloud account each member's email
 * last signed in as a visitor with. The members are the one source of which
 * emails are on the list. Each save also writes the members' emails into the
 * record's own copy of the list, so an older build after a rollback reads the
 * right list. This build reads that copy again only at startup, after an
 * older build saved it (backfill-members.ts). Every write runs one at a
 * time, so each save gets its own revision and a raise or a sign-in never
 * loses a save.
 *
 * The record replaces an older one keyed by email alone, which missed an email
 * signing in with a new account. That record is dropped on the next write, so
 * each listed visitor's next sign-in counts as a new account once.
 */
export class DashboardAccessStore {
  private chain: Promise<unknown> = Promise.resolve();
  private readonly members: MemberContext;

  /** `settingsRepo` must read and write `db`'s settings. */
  constructor(
    private readonly settingsRepo: Pick<SettingsRepository, "get" | "set">,
    private readonly db: DrizzleDb,
  ) {
    this.members = memberContext(db);
  }

  async read(): Promise<VisitorAllowList> {
    const stored = await this.settingsRepo.get(DASHBOARD_ACCESS_SETTING_KEY);
    return {
      emails: await memberEmails(this.members),
      revision: readDashboardAccessRevision(stored),
    };
  }

  /**
   * The emails the settings page shows the guardian: the members' while they
   * match the record, else the record's own list, which an older build saved
   * last and the startup import has not read. Saving the page then saves that
   * list, not a member the older build removed.
   */
  async shownEmails(): Promise<string[]> {
    if (membersMatchInvitedEmails(this.db)) return memberEmails(this.members);
    const stored = await this.settingsRepo.get(DASHBOARD_ACCESS_SETTING_KEY);
    return normalizeDashboardAccessConfig(stored).cloudEmailAccess;
  }

  /**
   * Whether the members are the source of the invited emails: the members
   * backfill imported the older list, or a save ran, and no older build has
   * saved the list since. Until then the members may lack invited emails the
   * settings record holds, or hold ones it removed.
   */
  membersAreSource(): boolean {
    return (
      settingValue(this.db, INVITED_EMAILS_DONE_KEY) !== undefined &&
      membersMatchInvitedEmails(this.db)
    );
  }

  /**
   * Makes the members the persons behind the config's emails, stores the next
   * revision and the members' emails as the record's copy of the list, and
   * stores that revision as the one this build last wrote, all in one
   * transaction, and answers the members' emails under that revision.
   * Rejects, changing nothing, when any of it cannot be written. The
   * transaction holds this save's writes only.
   */
  save(config: DashboardAccessConfig): Promise<VisitorAllowList> {
    // The body is synchronous, so no other request's write on the shared
    // connection can land between BEGIN and COMMIT, where a rollback of this
    // save would undo it too.
    return this.serialize(async () => this.db.transaction((tx) => this.saveWithinTx(tx, config)));
  }

  private saveWithinTx(tx: DrizzleTx, config: DashboardAccessConfig): VisitorAllowList {
    const stored = settingValue(tx, DASHBOARD_ACCESS_SETTING_KEY);
    const revision = readDashboardAccessRevision(stored) + 1;
    const members = memberContextWithinTx(tx);
    const before = memberEmailsWithinTx(members);
    invitedEmailsSavedWithinTx(members, config.cloudEmailAccess);
    const emails = memberEmailsWithinTx(members);
    // A removed member may hold a pending link, since every member sees them
    // all. Removal ends every pending link, so it ends their access at once.
    const removedSomeone = before.some((email) => !emails.includes(email));
    // An email taken off the list forgets its account, so adding it back
    // counts its next sign-in as a new account.
    const listed = new Set(emails);
    const visitorAccounts = Object.fromEntries(
      Object.entries(readVisitorAccounts(stored)).filter(([email]) => listed.has(email)),
    );
    // The backfill reads the record's list again only when an older build
    // saved it past this revision.
    putSetting(tx, INVITED_EMAILS_DONE_KEY, revision);
    putSetting(tx, DASHBOARD_ACCESS_SETTING_KEY, {
      ...asRecord(stored),
      // Kept equal to the members so an older build reads the right list.
      cloudEmailAccess: emails,
      revision,
      visitorAccounts,
      ...(removedSomeone ? { invites: [] } : {}),
    });
    return { emails, revision };
  }

  /**
   * Removes the member behind `email`, as a save of the current members
   * without it does, in one transaction. Answers the list under its new
   * revision. A sign-in through a link that lands meanwhile stays a member,
   * since this reads the members inside the same transaction.
   */
  removeMember(email: string): Promise<VisitorAllowList> {
    const normalized = normalizeVisitorEmail(email);
    return this.serialize(async () =>
      this.db.transaction((tx) => {
        const current = memberEmailsWithinTx(memberContextWithinTx(tx));
        const kept = current.filter((entry) => entry !== normalized);
        return this.saveWithinTx(tx, { cloudEmailAccess: kept });
      }),
    );
  }

  /**
   * Moves the stored revision past one Rome Cloud already holds, keeping the
   * members. Rome Cloud can hold a higher one after this instance's database
   * was reset or restored from an older backup. Like a save, it stores the new
   * revision as the one this build last wrote and the members' emails as the
   * record's copy of the list, in one transaction, so the next startup reads
   * no list for it. Only an older build's save that startup has not read yet
   * keeps its list and stays to be read.
   */
  raisePast(floor: number): Promise<VisitorAllowList> {
    // One synchronous body, so the transaction holds this raise's writes only.
    return this.serialize(async () => this.db.transaction((tx) => this.raiseWithinTx(tx, floor)));
  }

  private raiseWithinTx(tx: DrizzleTx, floor: number): VisitorAllowList {
    const stored = settingValue(tx, DASHBOARD_ACCESS_SETTING_KEY);
    const emails = memberEmailsWithinTx(memberContextWithinTx(tx));
    const current = readDashboardAccessRevision(stored);
    if (current > floor) return { emails, revision: current };
    const revision = floor + 1;
    const record = { ...asRecord(stored), revision, visitorAccounts: readVisitorAccounts(stored) };
    // A record above the revision this build last wrote or read holds an older
    // build's save, which a failed backfill left unread.
    const read = readInvitedEmailsDoneRevision(settingValue(tx, INVITED_EMAILS_DONE_KEY));
    if (current <= read) {
      putSetting(tx, INVITED_EMAILS_DONE_KEY, revision);
      putSetting(tx, DASHBOARD_ACCESS_SETTING_KEY, { ...record, cloudEmailAccess: emails });
    } else {
      putSetting(tx, DASHBOARD_ACCESS_SETTING_KEY, record);
    }
    return { emails, revision };
  }

  /**
   * Records that a member's email signed in as a visitor with a Rome Cloud
   * account. True when that email has not signed in with that account before
   * while a member's: its first sign-in, or one from an account made again or
   * moved to the email since.
   */
  recordVisitorSignIn(email: string, accountId: string): Promise<boolean> {
    const normalized = normalizeVisitorEmail(email);
    if (!normalized || !accountId) return Promise.resolve(false);
    return this.serialize(async () => {
      const account = { platform: ROME_CLOUD_EMAIL_PLATFORM, accountId: normalized };
      if ((await roleOfAccount(this.members, account)) !== "member") return false;
      const stored = await this.settingsRepo.get(DASHBOARD_ACCESS_SETTING_KEY);
      const visitorAccounts = readVisitorAccounts(stored);
      if (visitorAccounts[normalized] === accountId) return false;
      const { signedIn: _dropped, ...rest } = asRecord(stored);
      await this.settingsRepo.set(DASHBOARD_ACCESS_SETTING_KEY, {
        ...rest,
        visitorAccounts: { ...visitorAccounts, [normalized]: accountId },
      });
      return true;
    });
  }

  /** The invite links that still work at `now`. */
  async invites(now: number): Promise<StoredInvite[]> {
    return readInvites(await this.settingsRepo.get(DASHBOARD_ACCESS_SETTING_KEY), now);
  }

  /** The emails of the members who have signed in at least once. */
  async joinedEmails(): Promise<string[]> {
    const stored = await this.settingsRepo.get(DASHBOARD_ACCESS_SETTING_KEY);
    return Object.keys(readVisitorAccounts(stored)).sort();
  }

  /**
   * Keeps a new invite link, and drops the expired ones. False, keeping
   * nothing, when {@link MAX_PENDING_INVITES} links already wait to be used.
   */
  addInvite(invite: StoredInvite, now: number): Promise<boolean> {
    return this.writeInvites(now, (invites) => {
      if (invites.length >= MAX_PENDING_INVITES) return null;
      return [...invites, invite];
    }).then((written) => written !== null);
  }

  /** Changes one working link with `change`. Null when no working link has `id`. */
  updateInvite(
    id: string,
    now: number,
    change: (invite: StoredInvite) => StoredInvite,
  ): Promise<StoredInvite | null> {
    let updated: StoredInvite | null = null;
    return this.writeInvites(now, (invites) => {
      const index = invites.findIndex((invite) => invite.id === id);
      if (index < 0) return null;
      updated = change(invites[index]);
      return invites.map((invite, i) => (i === index ? (updated as StoredInvite) : invite));
    }).then(() => updated);
  }

  /** Ends one link. False when no working link has `id`. */
  removeInvite(id: string, now: number): Promise<boolean> {
    return this.writeInvites(now, (invites) => {
      const kept = invites.filter((invite) => invite.id !== id);
      return kept.length === invites.length ? null : kept;
    }).then((written) => written !== null);
  }

  /**
   * Makes `email` a member and ends the working link whose secret is `token`,
   * in one transaction, and answers the list under its new revision, as a
   * save does. Null, changing nothing, when no working link has that secret,
   * the email is not one, or the team is full. A second sign-in through the
   * same link finds it gone.
   */
  redeemInvite(token: string, email: string, now: number): Promise<VisitorAllowList | null> {
    const normalized = normalizeVisitorEmail(email);
    if (!normalized) return Promise.resolve(null);
    return this.serialize(async () =>
      this.db.transaction((tx) => {
        const stored = settingValue(tx, DASHBOARD_ACCESS_SETTING_KEY);
        const invites = readInvites(stored, now);
        const used = invites.find((invite) => tokenMatches(invite, token));
        if (!used) return null;
        const emails = [...memberEmailsWithinTx(memberContextWithinTx(tx)), normalized];
        if (checkDashboardAccessLimits(emails)) return null;
        putSetting(tx, DASHBOARD_ACCESS_SETTING_KEY, {
          ...asRecord(stored),
          invites: invites.filter((invite) => invite !== used),
        });
        return this.saveWithinTx(tx, { cloudEmailAccess: emails });
      }),
    );
  }

  // Writes the working links `change` returns, dropping the expired ones. A
  // null from `change` writes nothing and is answered as is.
  private writeInvites(
    now: number,
    change: (invites: StoredInvite[]) => StoredInvite[] | null,
  ): Promise<StoredInvite[] | null> {
    return this.serialize(async () =>
      this.db.transaction((tx) => {
        const stored = settingValue(tx, DASHBOARD_ACCESS_SETTING_KEY);
        const next = change(readInvites(stored, now));
        if (next === null) return null;
        putSetting(tx, DASHBOARD_ACCESS_SETTING_KEY, { ...asRecord(stored), invites: next });
        return next;
      }),
    );
  }

  private serialize<T>(write: () => Promise<T>): Promise<T> {
    const result = this.chain.then(write);
    this.chain = result.catch(() => {});
    return result;
  }
}

/**
 * Whether the members hold the invited emails of the settings record's current
 * revision: the startup import or a save by this build wrote that revision, or
 * no list was ever saved. False after an older build saved the list past the
 * revision this build last wrote or read, until the import reads it or a save
 * replaces it.
 */
export function membersMatchInvitedEmails(db: DrizzleDb | DrizzleTx): boolean {
  const current = readDashboardAccessRevision(settingValue(db, DASHBOARD_ACCESS_SETTING_KEY));
  return current <= readInvitedEmailsDoneRevision(settingValue(db, INVITED_EMAILS_DONE_KEY));
}

function settingValue(tx: DrizzleDb | DrizzleTx, key: string): unknown {
  return tx.select({ value: settings.value }).from(settings).where(eq(settings.key, key)).get()
    ?.value;
}

function putSetting(tx: DrizzleTx, key: string, value: unknown): void {
  const updatedAt = new Date();
  tx.insert(settings)
    .values({ key, value, updatedAt })
    .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt } })
    .run();
}

// The stored record, kept whole so the list an older build reads stays in it.
function asRecord(stored: unknown): Record<string, unknown> {
  return stored && typeof stored === "object" && !Array.isArray(stored)
    ? (stored as Record<string, unknown>)
    : {};
}

// Each member's email maps to the account it last signed in with.
function readVisitorAccounts(stored: unknown): Record<string, string> {
  const raw = (stored as { visitorAccounts?: unknown } | null)?.visitorAccounts;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const accounts: Record<string, string> = {};
  for (const [email, accountId] of Object.entries(raw)) {
    const normalized = normalizeVisitorEmail(email);
    if (normalized && typeof accountId === "string" && accountId) accounts[normalized] = accountId;
  }
  return accounts;
}

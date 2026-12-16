// The person a signed-in dashboard session is. Contract: docs/design/access.md.

import type { DrizzleDb } from "../db/index.js";
import { createIdentity, type Person, ROME_CLOUD_EMAIL_PLATFORM } from "../identity/identity.js";
import { createAccess } from "./access.js";
import type { SessionActor } from "./session-actor.js";

/**
 * The id of the person `actor` is, or null for nobody. The guardian's seat, by
 * Rome Cloud or the local password, is the person with the guardian's role. A
 * visitor is the one who holds the session's email as a Rome Cloud sign-in's
 * account.
 */
/** The id of the guardian's person, or null before there is one. */
export async function guardianPerson(db: DrizzleDb): Promise<string | null> {
  return (await createAccess(db).members()).find((m) => m.role === "guardian")?.personId ?? null;
}

export async function sessionPerson(db: DrizzleDb, actor: SessionActor): Promise<string | null> {
  // A community account is no person.
  if (actor.kind === "anonymous" || actor.kind === "community") return null;
  if (actor.kind === "guardian") return guardianPerson(db);
  return (await visitorPerson(db, actor.email))?.id ?? null;
}

/** The person who holds `email` as a Rome Cloud sign-in's account, or null. */
export function visitorPerson(db: DrizzleDb, email: string): Promise<Person | null> {
  return createIdentity(db).personOf({ platform: ROME_CLOUD_EMAIL_PLATFORM, accountId: email });
}

/**
 * {@link sessionPerson}, only when the person's own browser asked: never an
 * agent's shell acting as the guardian's seat. Null for nobody.
 */
export async function ownBrowserPerson(
  db: DrizzleDb,
  actor: SessionActor | undefined,
): Promise<string | null> {
  if (!actor || (actor.kind === "guardian" && actor.via !== "cookie")) return null;
  return sessionPerson(db, actor);
}

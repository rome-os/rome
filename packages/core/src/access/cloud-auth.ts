import type { DrizzleDb } from "../db/index.js";
import { getGuardianAuthState } from "./guardian-auth-state.js";
import { resolveInstanceSlug } from "../instance/runtime.js";

/**
 * Whether the guardian signs in through Rome Cloud. Computed live on each
 * sign-in entry, so a slug adopted at runtime applies at once.
 *
 * True on an instance with a slug, which Rome Cloud provisioned. Also true once
 * the guardian seat has no local password, whatever the slug: that guardian can
 * only sign in through Rome Cloud, so a missing slug must not strand them on a
 * local sign-in path they cannot use.
 */
export async function resolveCloudAuthEnabled(db: DrizzleDb): Promise<boolean> {
  const guardian = await getGuardianAuthState(db);
  if (guardian.exists && !guardian.hasLocalPassword) return true;

  return resolveInstanceSlug() !== undefined;
}

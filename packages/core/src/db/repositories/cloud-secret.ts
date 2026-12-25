import { randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { DrizzleDb } from "../index.js";
import { watchState } from "../schema.js";

const kind = "rome_cloud";
const key = "secret";

/** What Rome Cloud signs with when it posts a service's events to this Rome. Made at the first
 *  read, and the same from then on. */
export function cloudSecretOf(db: DrizzleDb): string {
  const kept = db
    .select({ value: watchState.value })
    .from(watchState)
    .where(and(eq(watchState.kind, kind), eq(watchState.key, key)))
    .get()?.value as { secret: string } | undefined;
  if (kept) return kept.secret;
  const secret = randomBytes(32).toString("hex");
  db.insert(watchState).values({ kind, key, value: { secret } }).run();
  return secret;
}

import { eq } from "drizzle-orm";
import { EVERY_EVENT } from "../../connections/github/events.js";
import { actionSubscriptionId } from "../../connections/github/subscriptions.js";
import type { DrizzleDb } from "../index.js";
import { eventSubscriptions, watchState } from "../schema.js";

/**
 * Makes a subscription for `account` of each repository that an older Rome followed through
 * Rome's GitHub App, once: the older record goes in the same transaction. A follow brought
 * every event of its repository, so the subscription does too. It is one `github_subscribe`
 * can end, as the older record does not say who made it.
 */
export function adoptGithubAppWatches(db: DrizzleDb, account: string): void {
  const older = eq(watchState.kind, "github_app");
  db.transaction((tx) => {
    for (const { key, value } of tx.select().from(watchState).where(older).all()) {
      const { repo } = value as { repo?: unknown };
      const target = { repo: typeof repo === "string" ? repo : key };
      tx.insert(eventSubscriptions)
        .values({
          id: actionSubscriptionId(account, target, EVERY_EVENT),
          service: "github",
          account,
          event: EVERY_EVENT,
          args: target,
        })
        .onConflictDoNothing()
        .run();
    }
    tx.delete(watchState).where(older).run();
  });
}

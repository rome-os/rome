// The prefix of each connector's tools. An account keeps its prefix for good:
// when it is connected again it gets the same one, and no other account ever
// takes it, so a routine that names a tool never reaches someone else's account.

import { and, eq, isNull } from "drizzle-orm";
import { isValidAppId } from "../../apps/packaging/app-id.js";
import type { DrizzleDb } from "../../db/index.js";
import { connectorNames } from "../../db/schema.js";

export interface NamedAccount {
  kind: string;
  /** The platform's own id for the account, or null when the service does not say. */
  accountId: string | null;
  service: string;
  account: string;
}

/** Text as a prefix: an app id's grammar, which action names already follow. */
function slug(text: string): string {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^[^a-z]+|-+$/g, "");
  return words.slice(0, 48).replace(/-+$/, "");
}

export class ConnectorNames {
  constructor(
    private readonly db: DrizzleDb,
    /** Whether something else has taken a prefix, as an installed app its id. */
    private readonly taken: (prefix: string) => boolean = () => false,
  ) {}

  /** The prefix of the account `connectionId` reaches, given out once. */
  claim(connectionId: string, { kind, accountId, service, account }: NamedAccount): string {
    return this.db.transaction((tx) => {
      const own = tx
        .select()
        .from(connectorNames)
        .where(eq(connectorNames.connectionId, connectionId))
        .get();
      if (own) return own.prefix;
      const before = accountId
        ? tx
            .select()
            .from(connectorNames)
            .where(
              and(
                eq(connectorNames.kind, kind),
                eq(connectorNames.accountId, accountId),
                isNull(connectorNames.connectionId),
              ),
            )
            .get()
        : undefined;
      if (before) {
        tx.update(connectorNames)
          .set({ connectionId })
          .where(eq(connectorNames.prefix, before.prefix))
          .run();
        return before.prefix;
      }
      const free = (prefix: string) =>
        isValidAppId(prefix) &&
        !this.taken(prefix) &&
        !tx.select().from(connectorNames).where(eq(connectorNames.prefix, prefix)).get();
      const first = slug(accountId ? service : account) || slug(kind) || "connector";
      const full = slug(`${service} ${account}`);
      const prefix =
        (accountId ? [first, full] : [first]).find((each) => each && free(each)) ??
        (() => {
          for (let n = 2; ; n++) if (free(`${first}-${n}`)) return `${first}-${n}`;
        })();
      tx.insert(connectorNames).values({ prefix, kind, accountId, connectionId }).run();
      return prefix;
    });
  }

  /** Forgets which connection holds each prefix, except those of `connectionIds`. */
  releaseExcept(connectionIds: readonly string[]): void {
    for (const { prefix, connectionId } of this.db.select().from(connectorNames).all())
      if (connectionId && !connectionIds.includes(connectionId))
        this.db
          .update(connectorNames)
          .set({ connectionId: null })
          .where(eq(connectorNames.prefix, prefix))
          .run();
  }
}

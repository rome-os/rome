// The prefix of each connector's tools. An account keeps its prefix for good:
// when it is connected again it gets the same one, and no other account ever
// takes it, so a routine that names a tool never reaches someone else's account.

import { and, eq } from "drizzle-orm";
import { isValidAppId } from "../../apps/packaging/app-id.js";
import type { DrizzleDb, DrizzleTx } from "../../db/index.js";
import { connectorNames } from "../../db/schema.js";
import type { ConnectionId } from "../types.js";

export interface NamedAccount {
  /** Where the account lives, whichever kind of connection reaches it. */
  platform: string;
  /** The platform's own id for the account, or null when the service does not say. */
  accountId: string | null;
  service: string;
  account: string;
}

/** A service's name from its label. What a label says in brackets is how it is
 *  connected: "GitHub (by repository)". */
export const serviceSlug = (label: string): string => slug(label.replace(/\s*\(.*\)$/, ""));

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

  /** The prefix of each connection that has one. */
  all(): Map<ConnectionId, string> {
    return new Map(
      this.db
        .select()
        .from(connectorNames)
        .all()
        .flatMap(({ connectionId, prefix }) =>
          connectionId ? [[connectionId, prefix] as const] : [],
        ),
    );
  }

  /** The platform of the account that has `prefix`, connected or not. */
  platformOf(prefix: string): string | undefined {
    return this.db.select().from(connectorNames).where(eq(connectorNames.prefix, prefix)).get()
      ?.platform;
  }

  /** Gives `connectionId` the prefix of the account it reaches: the one that
   *  account had before, or a new one. */
  claim(
    tx: DrizzleTx,
    connectionId: ConnectionId,
    { platform, accountId, service, account }: NamedAccount,
  ): void {
    const rowOf = (where: ReturnType<typeof eq> | undefined) =>
      tx.select().from(connectorNames).where(where).get();
    const held =
      rowOf(eq(connectorNames.connectionId, connectionId)) ??
      (accountId
        ? rowOf(and(eq(connectorNames.platform, platform), eq(connectorNames.accountId, accountId)))
        : undefined);
    if (held) {
      tx.update(connectorNames)
        .set({ connectionId, accountId: held.accountId ?? accountId })
        .where(eq(connectorNames.prefix, held.prefix))
        .run();
      return;
    }
    const free = (prefix: string) =>
      isValidAppId(prefix) && !this.taken(prefix) && !rowOf(eq(connectorNames.prefix, prefix));
    const first = serviceSlug(service) || slug(platform) || "connector";
    let prefix = [first, slug(`${first} ${account}`)].find((each) => each && free(each));
    for (let n = 2; !prefix; n++) if (free(`${first}-${n}`)) prefix = `${first}-${n}`;
    tx.insert(connectorNames).values({ prefix, platform, accountId, connectionId }).run();
  }
}

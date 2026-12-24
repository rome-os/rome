// Where Rome does not listen, kept in the table `unheard_spaces`.

import type { Account } from "@rome-os/app-runtime";
import { and, eq } from "drizzle-orm";
import type { DrizzleDb } from "../../db/index.js";
import { unheardSpaces } from "../../db/schema.js";
import type { Space } from "./adapter.js";
import type { AccountSpace } from "./spaces.js";

const rowsOf = ({ platform, id }: Account) =>
  and(eq(unheardSpaces.platform, platform), eq(unheardSpaces.accountId, id));
const rowOf = ({ account, id }: AccountSpace) =>
  and(rowsOf(account), eq(unheardSpaces.spaceId, id));

export class UnheardSpaces {
  constructor(private readonly db: DrizzleDb) {}

  /** Those of `account`, each by the name it was last given. */
  of(account: Account): Array<{ id: string; name: string | null }> {
    return this.db
      .select({ id: unheardSpaces.spaceId, name: unheardSpaces.name })
      .from(unheardSpaces)
      .where(rowsOf(account))
      .orderBy(unheardSpaces.spaceId)
      .all();
  }

  has(space: AccountSpace): boolean {
    return this.db.select().from(unheardSpaces).where(rowOf(space)).get() !== undefined;
  }

  /** Changes nothing for a space that is there already. */
  add({ account, id }: AccountSpace): void {
    this.db
      .insert(unheardSpaces)
      .values({ platform: account.platform, accountId: account.id, spaceId: id, since: new Date() })
      .onConflictDoNothing()
      .run();
  }

  remove(space: AccountSpace): void {
    this.db.delete(unheardSpaces).where(rowOf(space)).run();
  }

  /** Keeps the name of a space that is there, and adds none. */
  name(account: Account, { id, name }: Space): void {
    this.db.update(unheardSpaces).set({ name }).where(rowOf({ account, id })).run();
  }
}

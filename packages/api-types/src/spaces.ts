/**
 * The wire shapes of `/api/spaces`. A space is a group of an account's chats
 * that Rome listens to together or not at all.
 * Vocabulary: docs/design/connections.md.
 */

import type { AccountValue } from "./connected-accounts.js";

/** One space, and whether Rome listens there. The body of
 *  `PATCH /api/spaces`, and its answer. */
export interface SpaceListening {
  /** Rome's own account that has the space, as `account` of its entry in
   *  `GET /api/connections`. Where that is null, since no grant named the
   *  account, its id here is the connection's id. */
  account: AccountValue;
  /** The space's id within the account. An account that is one space has it
   *  under the account's own id. */
  id: string;
  listening: boolean;
}

export interface ListedSpace extends SpaceListening {
  /** Null while Rome does not know the name. */
  name: string | null;
}

/** The answer of `GET /api/spaces`. */
export interface SpacesPage {
  spaces: ListedSpace[];
  /** False when an app could not say which spaces its account has. Of that
   *  account, `spaces` then holds only those where Rome does not listen. */
  complete: boolean;
}

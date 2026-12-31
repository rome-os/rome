// The contract that the readers of mail declare: the Concierge's brief, the mail search and Dream.
// The connection layer knows nothing of it. Registered beside the service, as messaging is.
import type { Puller } from "../pull.js";
import type { Held } from "./service.js";

export interface MailReader {
  /** Reads the mail of the account, by a stretch of time, a search or an id. Null when the person
   *  did not allow it. */
  open(account: Held): Puller | null;
}

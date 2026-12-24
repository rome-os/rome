// Whose events a routine or an event wait means. The rule of a tool call's account
// (connections.ts) for something kept until an event comes: a name that is left out stays
// out while the service has one account, and with several it is refused.

import type { Connections } from "./connections.js";
import { sameAccount } from "./following.js";

const TOPIC_PREFIX = "provider:event:";

/** The account that `asked` names for the events of topic `eventName`, spelled as
 *  Connections does, or why there is no such account. Neither when none is named and none
 *  has to be. With none named, `accounts` lists those there are. */
export function eventAccountFor(
  connections: Pick<Connections, "events" | "services">,
  eventName: string,
  asked?: string,
): { account?: string; error?: string; accounts?: readonly string[] } {
  const topic = eventName.trim();
  const type = connections
    .events()
    .find(({ service }) => topic.startsWith(`${TOPIC_PREFIX}${service}.`));
  if (!type)
    return asked === undefined
      ? {}
      : { error: `"${topic}" is not an event of a connected account, so leave its account out.` };
  const { service, accounts } = type;
  const label = connections.services().find(({ id }) => id === service)?.label ?? service;
  if (asked === undefined)
    return accounts.length > 1
      ? {
          error: `${label} has more than one account, so set the event's account to the one it is about: ${accounts.join(", ")}.`,
          accounts,
        }
      : { accounts };
  const meant = accounts.filter((each) => sameAccount(each, asked));
  if (meant.length === 1) return { account: meant[0] };
  if (meant.length > 1)
    return {
      error: `More than one ${label} connection is named ${asked}, so Rome cannot tell which is meant. Disconnect one in Settings → Connections.`,
    };
  return {
    error:
      accounts.length > 0
        ? `${label} has no account "${asked}". It has: ${accounts.join(", ")}.`
        : `${label} is not connected, so it has no account "${asked}". Connect it in Settings → Connections.`,
  };
}

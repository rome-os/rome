/**
 * The channels Rome uses, built once for every caller that uses all of them.
 * `Channel` (channel.ts) is what one entry is, and a provider joins the
 * address-book fold, the display-name read and a person's history at once by
 * taking an entry here. Vocabulary: docs/domains/chats.md.
 */

import type { Connection } from "../../connections/types.js";
import type { DrizzleDb } from "../../db/index.js";
import type { Accounts } from "../accounts/accounts.js";
import type { Channel, Channels } from "./connected-account.js";
import { type ReadBack, readingBack } from "./admission.js";
import { connectionPorts, type ConnectionPortsDeps } from "./connection-ports.js";
import type { Messages } from "../history/messages.js";
import { linkedInMessages } from "../history/linkedin-messages.js";
import { whatsAppMessages } from "../history/whatsapp-messages.js";

/**
 * Every channel that can answer something, in the order they claim an account.
 *
 * Partial, and not by omission: channels are open — a Rome App brings its own —
 * so no list enumerates them. A channel that answers nothing holds no entry,
 * which is the same answer as an entry with four null ports.
 *
 * Where an answer comes from is the channel's business. WhatsApp's and
 * LinkedIn's address books and stores read tables a sync fills; every connection kind
 * with a Talk backs its channel's `send` and `inbound` through its Connection.
 * A channel a Connection backs has `messages` only where a sync stores its
 * kind's messages, or where its Talk reads the platform's own history live, as
 * Discord's does.
 * A channel answering the same questions from a live API call implements the
 * same ports and joins the same way.
 *
 * The address books arrive built rather than made here: a channel that folds
 * its whole address book per call serves every caller from one read of it, and
 * two instances of one book is two folds of it.
 *
 * Every channel's history, whichever store answers it, runs `readBack` on
 * each page before the page is handed on. It is applied here, to every channel
 * the list holds, and in `joinLaterChannel`, so no channel's history is read
 * without it.
 *
 * Build it once per registry (`connectionPorts`).
 */
export function channelList(deps: {
  db: DrizzleDb;
  whatsAppAccounts: Accounts;
  linkedInAccounts: Accounts;
  /** The Connections that back `send`, `inbound` and `directory`. Every
   *  registered connection kind with a Talk contributes a channel; absent, no
   *  channel has those ports. */
  connections?: ConnectionPortsDeps;
  /** Address books for channels a Connection backs, by connection kind. A connection kind
   *  absent here has no address book. */
  connectionAccounts?: Record<string, Accounts>;
  /** The later channels of a connection kind a Connection backs, such as a second
   *  Feishu bot. Each connection kind's first channel is named after it and is built
   *  whether or not anything backs it yet. */
  laterChannels?: ReadonlyArray<{ name: string; connectionKind: string }>;
  /** Channels Rome serves itself, which no Connection backs, such as webchat. */
  own?: readonly Channel[];
  /** Runs on each page any channel's history answers, before the page is
   *  handed on. */
  readBack?: ReadBack;
}): Channel[] {
  const reads: Array<Pick<Channel, "name" | "accounts" | "messages">> = [
    {
      name: "whatsapp",
      accounts: deps.whatsAppAccounts,
      messages: whatsAppMessages(deps.db),
    },
    {
      name: "linkedin",
      accounts: deps.linkedInAccounts,
      messages: linkedInMessages(deps.db),
    },
  ];
  const connections = deps.connections;
  const ports = new Map(
    (connections?.registry.registeredKinds() ?? []).flatMap((connectionKind) => {
      const backed = connections ? connectionPorts(connections, connectionKind) : null;
      return backed ? [[connectionKind, backed] as const] : [];
    }),
  );
  const channels: Channel[] = reads.map((read) => ({
    ...read,
    send: ports.get(read.name)?.send ?? null,
    inbound: ports.get(read.name)?.inbound ?? null,
    directory: ports.get(read.name)?.directory ?? null,
  }));
  channels.push(...(deps.own ?? []));
  for (const [name, backed] of ports) {
    if (reads.some((read) => read.name === name)) continue;
    channels.push({
      name,
      accounts: deps.connectionAccounts?.[name] ?? null,
      ...backed,
    });
  }
  if (connections) {
    for (const later of deps.laterChannels ?? []) {
      if (channels.some((channel) => channel.name === later.name)) continue;
      const channel = laterChannel(deps.db, connections, later.connectionKind, later.name);
      if (channel) channels.push(channel);
    }
  }
  return channels.map((channel) => readBackOn(channel, deps.readBack));
}

/** `channel` with `readBack` run on every page its history answers. */
function readBackOn(channel: Channel, readBack: ReadBack | undefined): Channel {
  if (!readBack || !channel.messages) return channel;
  return { ...channel, messages: readingBack(channel.messages, readBack) };
}

/** The connection kinds whose messages a sync stores, each with the history of
 *  one of its channels. */
const STORED_MESSAGES: Partial<Record<string, (db: DrizzleDb, channel: string) => Messages>> = {
  whatsapp: whatsAppMessages,
  linkedin: linkedInMessages,
};

/**
 * A later channel of `connectionKind`, named `name`, backed by its own Connection.
 * Null when the connection kind has no Talk. It has no address book of its own, and of a
 * stored history only its own account's messages: the first channel's address
 * book and account reads cover every account of the kind.
 *
 * Build it once per registry and name, as `channelList` does for the first
 * channel of each connection kind: its inbound port runs admission for every message.
 */
function laterChannel(
  db: DrizzleDb,
  connections: ConnectionPortsDeps,
  connectionKind: string,
  name: string,
): Channel | null {
  const backed = connectionPorts(connections, connectionKind, name);
  if (!backed) return null;
  const stored = STORED_MESSAGES[connectionKind]?.(db, name);
  const messages = stored ? { ...stored, byAccount: null } : backed.messages;
  return { name, accounts: null, ...backed, messages };
}

/**
 * The channel a Connection backs, added to `channels` when its chat unlocks
 * and none of them is that channel yet. Null when one already is, or when the
 * connection kind has no Talk, or the Connection backs no channel.
 *
 * Call it from the registry's `onUnlocked("chat")`, which fires before the
 * Connection receives, so the new channel hears its first message.
 */
export function joinLaterChannel(
  deps: ConnectionPortsDeps & { db: DrizzleDb; channels: Channel[]; readBack?: ReadBack },
  connection: Pick<Connection, "id" | "connectionKind">,
): Channel | null {
  const name = deps.channelOf(connection);
  if (name === null || deps.channels.some((channel) => channel.name === name)) return null;
  const later = laterChannel(deps.db, deps, connection.connectionKind, name);
  if (!later) return null;
  const channel = readBackOn(later, deps.readBack);
  deps.channels.push(channel);
  return channel;
}

// Hands each message that reaches one of Rome's accounts to the inbound port of
// the channel that account is. Contract: `Messaging.start`
// (connections/messaging/messaging.ts).

import { Effect } from "effect";
import type { ConnectionMessaging } from "../../connections/held-messaging.js";
import type { Message } from "../../connections/messaging/message.js";
import { promised } from "../../connections/promised.js";
import type { Connection } from "../../connections/types.js";
import { createLogger } from "../../logger.js";

const log = createLogger("channel-ports");

/** Settles once the message is accepted. `listening` is whether Rome listens in the
 *  space it was said in. */
export type HearsArrival = (
  connection: Connection,
  message: Message,
  listening: boolean,
) => Promise<void>;

export interface Arrivals {
  /** Gives `hears` every message of `channel` from now on. A channel has one
   *  inbound port, so a second call replaces the first. */
  onChannel(channel: string, hears: HearsArrival): void;
}

/** Starts receiving on every account of `messaging`. Build it once per registry. */
export function arrivals(
  messaging: Pick<ConnectionMessaging, "start" | "connectionOf">,
  channelOf: (connection: Pick<Connection, "id" | "connectionKind">) => string | null,
): Arrivals {
  const ports = new Map<string, HearsArrival>();
  /** Connections already reported as backing no channel. */
  const reported = new Set<string>();
  messaging.start((message, on, listening) =>
    Effect.suspend(() => {
      const connection = messaging.connectionOf(on);
      if (!connection) return Effect.void;
      const channel = channelOf(connection);
      // A record is claimed before a connection first unlocks, so a missing one
      // is a wiring fault, and this connection's messages go unheard.
      if (channel === null) {
        if (!reported.has(connection.id)) {
          reported.add(connection.id);
          log.warn("channel_ports.unrecorded_connection", {
            connectionId: connection.id,
            connectionKind: connection.connectionKind,
          });
        }
        return Effect.void;
      }
      const hears = ports.get(channel);
      return hears ? promised(() => hears(connection, message, listening)) : Effect.void;
    }),
  );
  return { onChannel: (channel, hears) => void ports.set(channel, hears) };
}

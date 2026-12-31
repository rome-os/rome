// The Connections side of a test's channels: Messaging over a real registry, or
// over connections whose clients a test writes with promises.

import type { Account, ChatId, OutgoingMessage } from "@rome-os/app-runtime";
import { Effect } from "effect";
import { accountLinkOf } from "../chats/connected-accounts/account-links.js";
import { arrivals } from "../chats/connected-accounts/arrivals.js";
import type {
  ChannelOf,
  ConnectionPortsDeps,
} from "../chats/connected-accounts/connection-ports.js";
import { settled } from "../connections/actor/messaging-client.js";
import { AccountNotConnected } from "../connections/errors.js";
import { connectionMessaging } from "../connections/held-messaging.js";
import type { MessagingAdapter } from "../connections/messaging/adapter.js";
import type { Message } from "../connections/messaging/message.js";
import { UnheardSpaces } from "../connections/messaging/unheard-spaces.js";
import type { LiveMessagingClient } from "../connections/types.js";
import { promised } from "../connections/promised.js";
import type { ConnectionRegistry } from "../connections/registry.js";
import type { Connection, ConnectionDescriptor } from "../connections/types.js";
import type { DrizzleDb } from "../db/index.js";
import { createTestDb } from "./db.js";

/** What Messaging and the channel ports read of a registry. */
export type HeldRegistry = Pick<
  ConnectionRegistry,
  "all" | "find" | "getDescriptor" | "messagingOf" | "registeredKinds" | "receiveAll"
>;

/** Messaging over `registry`, where Rome listens in every space until a test turns
 *  one off. `db` keeps those turned off. */
export const messagingOver = (
  registry: Pick<ConnectionRegistry, "all" | "getDescriptor" | "messagingOf" | "receiveAll">,
  accountOf: (connectionId: string) => Account | null = () => null,
  db: DrizzleDb = createTestDb().db,
) => connectionMessaging(registry, accountOf, new UnheardSpaces(db), accountLinkOf(registry));

/** What `connectionPorts` and `channelList` take, over `registry` as Rome wires
 *  it. Build it once per registry. */
export function portsOver(
  registry: HeldRegistry,
  channelOf: ChannelOf = (connection) => connection.connectionKind,
  accountOf: (connectionId: string) => Account | null = () => null,
  messaging = messagingOver(registry, accountOf),
): ConnectionPortsDeps & { messaging: ReturnType<typeof connectionMessaging> } {
  return { registry, messaging, arrivals: arrivals(messaging, channelOf), channelOf, accountOf };
}

/** A client a test writes with promises: `send`, and the features it has. */
export type PromisedClient = object;

export interface FakeConnection {
  id: string;
  connectionKind: string;
  client: PromisedClient;
  /** Whose account its kind reaches. */
  whose?: MessagingAdapter["whose"];
  /** Whether it works now. It does by default. */
  works?: () => boolean;
}

/** `client`, answering Effects as a kind's client does. */
export function promisedClient(client: PromisedClient): LiveMessagingClient {
  const effects = (target: object): object =>
    Object.fromEntries(
      Object.entries(target).map(([name, value]) => [
        name,
        typeof value === "function"
          ? (...args: unknown[]) => promised(async () => value.apply(target, args) as unknown)
          : effects(value as object),
      ]),
    );
  return effects(client) as unknown as LiveMessagingClient;
}

/** A connection over `client`, as the registry gives it. */
export function fakeConnection({
  id,
  connectionKind,
  client,
  works = () => true,
}: FakeConnection): Connection {
  return {
    id,
    connectionKind,
    isUnlocked: () => works(),
    state: () => (works() ? "working" : "broken"),
    profile: {},
    status: () => ({ chat: { state: works() ? "unlocked" : "needs-auth" } }),
    accountStatus: () => ({}),
    useMessagingClient: (call: (live: LiveMessagingClient) => Effect.Effect<unknown, Error>) =>
      Effect.suspend(() =>
        works()
          ? call(promisedClient(client))
          : Effect.fail(new AccountNotConnected(connectionKind)),
      ),
  } as unknown as Connection;
}

/** A registry over `connections`, read at each call, whose kinds have the
 *  features their clients have. No message arrives on it by itself: `receive`
 *  hands one in. */
export function fakeRegistry(connections: readonly FakeConnection[]): HeldRegistry &
  Pick<ConnectionRegistry, "get"> & {
    receive(connectionId: string, message: Message): Promise<void>;
  } {
  let hears: Parameters<ConnectionRegistry["receiveAll"]>[0] | undefined;
  const all = () => connections.map(fakeConnection);
  const get = (id: string) => {
    const found = all().find((connection) => connection.id === id);
    if (!found) throw new Error(`unknown connection "${id}"`);
    return found;
  };
  return {
    all,
    get,
    find: (kind) => all().filter((connection) => connection.connectionKind === kind),
    getDescriptor: (kind) =>
      connections.some((each) => each.connectionKind === kind)
        ? ({ connectionKind: kind, auth: {} } as unknown as ConnectionDescriptor)
        : null,
    messagingOf: (kind) => {
      const connection = connections.find((each) => each.connectionKind === kind);
      if (!connection) return null;
      const { client, whose = "rome" } = connection;
      const features = Object.keys(client).filter((name) => name !== "send");
      return { whose, features } as unknown as MessagingAdapter;
    },
    registeredKinds: () => [...new Set(connections.map((each) => each.connectionKind))],
    receiveAll: (receive) => void (hears = receive),
    receive: async (id, message) => {
      if (hears) await Effect.runPromise(hears(get(id), message));
    },
  };
}

/** Calls the live client of `connection`, as Messaging does. */
export const calling = <A, E extends Error>(
  connection: Connection,
  call: (live: LiveMessagingClient) => Effect.Effect<A, E>,
): Promise<A> => settled(connection.useMessagingClient(call));

/** Sends on `connection`. */
export const sendTo = (connection: Connection, chatId: ChatId, message: OutgoingMessage) =>
  calling(connection, (live) => live.send(chatId, message));

/** Hears every message of `registry` from now on, in place of who heard before. */
export const hearAll = (
  registry: Pick<ConnectionRegistry, "receiveAll">,
  hear: (message: Message) => Promise<unknown>,
): void =>
  registry.receiveAll((_connection, message) => promised(() => hear(message)).pipe(Effect.asVoid));

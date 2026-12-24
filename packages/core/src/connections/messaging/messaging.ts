// Rome's own accounts as the rest of Rome talks through them: receiving on all
// of them, sending as one, and what each one's app can do besides. It treats
// every app alike and knows one only by its `MessagingAdapter` (adapter.ts).
// Vocabulary: docs/design/connections.md.

import type { Account, ChatId, MessageReceipt, OutgoingMessage } from "@rome-os/app-runtime";
import { Effect } from "effect";
import { AccountNotConnected } from "../errors.js";
import type { Message } from "../message.js";
import type { LiveMessagingClient } from "../types.js";
import type { MessagingFeature, MessagingFeatures } from "./adapter.js";
import { type AccountSpaces, accountSpaces } from "./spaces.js";
import type { UnheardSpaces } from "./unheard-spaces.js";

export interface Messaging extends AccountSpaces {
  /** Receives on every account, those connected later included. `hear` gets each
   *  message, the account it reached, and whether Rome listens where it was
   *  said. The app is told "received" once `hear` succeeds. Call it once, before
   *  any account connects. */
  start(hear: Hear): void;
  /** Fails with `AccountNotConnected` when the account has no working
   *  connection, and then nothing was sent. */
  send(
    from: Account,
    chatId: ChatId,
    message: OutgoingMessage,
  ): Effect.Effect<MessageReceipt, Error>;
  /** A feature of the account, or null when its app has none. The answer is the
   *  same while the connection needs a new sign-in; a call then fails with
   *  `AccountNotConnected`. */
  feature<F extends MessagingFeature>(of: Account, feature: F): MessagingFeatures[F] | null;
}

export type Hear = (
  message: Message,
  on: Account,
  listening: boolean,
) => Effect.Effect<void, Error>;

/** What Messaging needs of how Rome holds its accounts. The file that keeps the
 *  connections fills it in (../held-messaging.ts). */
export interface HeldAccounts {
  /** Null when no connection of Rome's reaches the account. */
  find(account: Account): HeldAccount | null;
  /** Rome's own accounts, those that need a new sign-in included, and none that
   *  belongs to a person. */
  own(): HeldOwnAccount[];
  /** Gives each message of every account to `hear`, a chat's in order. */
  receive(hear: (message: Message, on: Account) => Effect.Effect<void, Error>): void;
}

export interface HeldAccount {
  /** What its app can do, also while it has no working connection. */
  readonly features: readonly MessagingFeature[];
  /** Runs `call` on the client the account has when the Effect starts. It fails
   *  with `AccountNotConnected` when there is none. */
  use<A>(call: (client: LiveMessagingClient) => Effect.Effect<A, Error>): Effect.Effect<A, Error>;
}

export interface HeldOwnAccount extends HeldAccount {
  readonly account: Account;
  /** What the account is shown as, or null when nothing says. */
  readonly name: string | null;
}

/** Every method of each feature. */
export const METHODS: {
  readonly [F in MessagingFeature]: ReadonlyArray<keyof MessagingFeatures[F]>;
} = {
  spaces: ["list"],
  reactions: ["add", "remove"],
  typing: ["show"],
  working: ["show"],
  history: ["read"],
  chats: ["list"],
  directChats: ["find"],
  privateReplies: ["send"],
  attachments: ["save"],
};

export function createMessaging(held: HeldAccounts, unheard: UnheardSpaces): Messaging {
  return {
    ...accountSpaces(held, unheard),
    start: (hear) =>
      held.receive((message, on) => {
        const id = message.where.space ?? on.id;
        return hear(message, on, !unheard.has({ account: on, id }));
      }),
    send: (from, chatId, message) =>
      Effect.suspend(
        () =>
          held.find(from)?.use((client) => client.send(chatId, message)) ??
          Effect.fail(new AccountNotConnected(from.platform)),
      ),
    feature: (of, feature) => {
      const account = held.find(of);
      return account?.features.includes(feature) ? featureOf(account, feature) : null;
    },
  };
}

/** `feature` of the account, on whichever client it has when each call starts. */
function featureOf<F extends MessagingFeature>(
  account: HeldAccount,
  feature: F,
): MessagingFeatures[F] {
  type Methods = Record<PropertyKey, (...args: unknown[]) => Effect.Effect<unknown, Error>>;
  return Object.fromEntries(
    METHODS[feature].map((method) => [
      method,
      (...args: unknown[]) =>
        account.use((client) => (client[feature] as unknown as Methods)[method]!(...args)),
    ]),
  ) as unknown as MessagingFeatures[F];
}

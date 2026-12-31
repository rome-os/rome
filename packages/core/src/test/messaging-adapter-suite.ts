// What every chat app's adapter owes Rome, checked through Messaging over a
// real registry, with a stand-in for the app's platform, or for the kind's
// own transport where that has no seam. Each kind runs it from
// its service test, which connections/messaging/adapter.test.ts checks. What a
// person sees in a chat is checked by the conformance suite
// (kit/im/adapter-conformance.ts), for the platforms that have a peer.

import type { Service } from "../connections/service.js";
import type { Account, ChatId } from "@rome-os/app-runtime";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { Effect } from "effect";
import { AccountNotConnected, type ConnectionMessaging, settled } from "../connections/index.js";
import type { Message } from "../connections/messaging/message.js";
import type { MessagingAdapter, MessagingFeature } from "../connections/messaging/adapter.js";
import { METHODS } from "../connections/messaging/messaging.js";
import { ConnectionRegistry } from "../connections/registry.js";
import { DrizzleConnectionsRepository } from "../connections/repository-db.js";
import type { Credential, Account as ReachedAccount } from "../connections/types.js";
import { createTestDb } from "./db.js";
import { messagingOver } from "./fake-connections.js";

/** A kind over a stand-in for its platform, where nothing was said or sent yet. */
export interface MessagingStandIn {
  service: Service;
  messaging: MessagingAdapter;
  credential: Credential;
  /** The account the sign-in reaches. */
  account: ReachedAccount;
  /** A chat Rome may write in. */
  chatId: ChatId;
  /** The chat a message sent to `chatId` stands in, where that opens another. */
  opens?: ChatId;
  /** Has someone say `text` to the account, once it receives. It may be called
   *  after the account stopped, when nobody hears it. Absent for an app whose
   *  adapter has `receives: false`. */
  say?(text: string, at: { registry: ConnectionRegistry; connectionId: string }): unknown;
  /** Each message the platform took from Rome, and where it went. */
  sent(): { to: string; text: string }[];
  /** The chat `say` speaks in, and who speaks there. */
  heardIn?: { chatId: string; accountId: string };
  /** Whether the app's own connection is closed, for an app that holds one
   *  open: a message after a disconnect does not show it. */
  closed?(): boolean;
}

const FEATURES = Object.keys(METHODS) as MessagingFeature[];

export function describeMessagingAdapter(
  kind: string,
  standIn: () => MessagingStandIn | Promise<MessagingStandIn>,
): void {
  describe(`messaging adapter: ${kind}`, () => {
    let on: MessagingStandIn;
    let registry: ConnectionRegistry;
    let messaging: ConnectionMessaging;
    let connectionId: string;
    let account: Account;
    let heard: Record<string, unknown>[];
    let close: () => void;

    beforeEach(async () => {
      on = await standIn();
      const testDb = createTestDb();
      close = testDb.close;
      registry = new ConnectionRegistry({
        repository: new DrizzleConnectionsRepository(testDb.db),
      });
      registry.register(on.service, { savedAs: kind, messaging: on.messaging });
      messaging = messagingOver(registry, undefined, testDb.db);
      heard = [];
      messaging.start((message: Message, at, listening) =>
        Effect.sync(
          () =>
            void heard.push({
              text: message.content.text,
              chatId: message.where.chatId,
              accountId: message.sender.accountId,
              on: at,
              listening,
            }),
        ),
      );
      const connection = await registry.connect(kind);
      connectionId = connection.id;
      account = messaging.accountOf(connection);
    });
    afterEach(async () => {
      await registry.stopAll();
      close();
    });

    const signIn = () =>
      registry.giveGrant(kind, connectionId, { credential: on.credential, account: on.account });
    const say = (text: string) => on.say!(text, { registry, connectionId });

    it("has exactly the features it names, each whole, also before the sign-in", async () => {
      const named = on.messaging.features;
      const offered = () => FEATURES.filter((feature) => messaging.feature(account, feature));
      expect(offered()).toEqual(FEATURES.filter((feature) => named.includes(feature)));

      await signIn();
      expect(offered()).toEqual(FEATURES.filter((feature) => named.includes(feature)));
      const methods = await settled(
        registry.wholeConnection(connectionId).useMessagingClient((client) =>
          Effect.sync(() =>
            FEATURES.flatMap((feature) => {
              const has = client[feature] as Record<string, unknown> | undefined;
              return has ? [[feature, Object.keys(has).sort()]] : [];
            }),
          ),
        ),
      );
      expect(methods).toEqual(
        FEATURES.filter((feature) => named.includes(feature)).map((feature) => [
          feature,
          [...METHODS[feature]].sort(),
        ]),
      );
    });

    it("sends, and answers with the message's chat and id", async () => {
      await signIn();
      const receipt = await settled(messaging.send(account, on.chatId, { text: "hello" }));
      expect(on.sent()).toEqual([{ to: on.chatId, text: "hello" }]);
      expect(receipt).toMatchObject({ messageId: expect.stringMatching(/./) });
      expect(receipt.chatId).toBe(on.opens ?? on.chatId);
    });

    it("sends nothing while it is not signed in", async () => {
      await expect(
        settled(messaging.send(account, on.chatId, { text: "hello" })),
      ).rejects.toBeInstanceOf(AccountNotConnected);
      expect(on.sent()).toEqual([]);
    });

    it("fails, and never throws, on a feature held since before a disconnect", async () => {
      await signIn();
      const typing = messaging.feature(account, "typing");
      if (!typing) return;
      await registry.remove(connectionId);
      const shown = typing.show(on.chatId);
      await expect(settled(shown)).rejects.toBeInstanceOf(AccountNotConnected);
    });

    it("hands over each message once, for its account, and none once disconnected", async () => {
      await signIn();
      if (!on.say) {
        expect(on.messaging.receives).toBe(false);
        return;
      }
      expect(on.messaging.receives).toBeUndefined();
      await say("first");
      await say("second");
      await rs.waitFor(() => expect(heard).toHaveLength(2));
      // The time a second delivery of the same message would take.
      await new Promise((resolve) => setTimeout(resolve, 50));
      const said = { ...on.heardIn, on: account, listening: true };
      expect(heard).toEqual([
        { text: "first", ...said },
        { text: "second", ...said },
      ]);
      if (on.closed) expect(on.closed()).toBe(false);

      await registry.remove(connectionId);
      // Not awaited: a stand-in may wait for the account to listen again.
      void (async () => say("too late"))().catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(heard).toHaveLength(2);
      if (on.closed) expect(on.closed()).toBe(true);
    });
  });
}

// Every chat adapter against its platform's peer, through the conformance
// suite (../test/kit/im/adapter-conformance.ts).

import { rs } from "@rstest/core";
import { channelOver, describeAdapterConformance } from "./kit/im/adapter-conformance.js";
import { startFeishu } from "../connections/kinds/feishu/test-fakes.js";
import { requestBarrier } from "./kit/im/peer.js";
import {
  FEISHU_BOT,
  FEISHU_CHAT,
  FEISHU_P2P,
  FEISHU_SECOND_APP_ID,
  FEISHU_SECOND_BOT,
  FEISHU_USER,
  FeishuPeer,
} from "./kit/im/feishu.js";
import { EMAIL_MAILBOX, EmailPeer } from "./kit/im/email.js";
import {
  TELEGRAM_CHAT,
  TELEGRAM_GROUP,
  TELEGRAM_SECOND_TOKEN,
  TELEGRAM_TOKEN,
  TelegramPeer,
} from "./kit/im/telegram.js";

// What Rome fails today, as each platform's gaps list it.

// Feishu: the app hears a person in their p2p chat (`oc_…`), and reaches
// them there or at their open id (`ou_…`).
describeAdapterConformance(
  "Feishu",
  async () => {
    const peer = await FeishuPeer.start();
    const adapter = peer.createAdapter();
    const channel = channelOver("feishu", "00000000-0000-4000-8000-000000000001", adapter);
    const stop = await startFeishu(adapter);
    // A second of Rome's accounts, a second app in the same group. Feishu
    // pushes a group message to every app in the group under the one id.
    const second = peer.createAdapter(FEISHU_SECOND_APP_ID);
    const stopSecond = await startFeishu(second);
    return {
      account: { platform: "feishu", id: FEISHU_BOT },
      channel,
      direct: {
        person: FEISHU_USER,
        at: FEISHU_P2P,
        personWrites: (text) => peer.emitMessage(text).id,
      },
      // A group message reaches Rome when it names the bot, as Feishu groups
      // require by default.
      group: {
        at: FEISHU_CHAT,
        personWrites: (text) => peer.emitMessage(text, FEISHU_CHAT, { mentionsBot: true }).id,
        // The group's name, which the adapter looks up when it first hears it.
        lookup: {
          hold: () => {
            const barrier = requestBarrier();
            peer.server.once({
              method: "GET",
              path: `/open-apis/im/v1/chats/${FEISHU_CHAT}`,
              before: barrier.wait,
            });
            return barrier;
          },
          personWrites: (text) => peer.emitMessage(text, FEISHU_CHAT, { mentionsBot: true }).id,
        },
      },
      second: {
        account: { platform: "feishu", id: FEISHU_SECOND_BOT },
        channel: channelOver("feishu-2", "00000000-0000-4000-8000-000000000006", second),
        bothHear: (text) => peer.emitMessage(text, FEISHU_CHAT, { mentionsEveryBot: true }).id,
      },
      visible: (at) => peer.visible(at),
      // Feishu refuses a post to a chat the bot is not in. The SDK sends the
      // message once more after its post is refused, and that is refused too.
      refuseNextSend: () => {
        for (let i = 0; i < 2; i++)
          peer.server.once({
            method: "POST",
            path: "/open-apis/im/v1/messages",
            respond: {
              status: 400,
              body: { code: 230002, msg: "Bot/User can NOT be out of the chat." },
            },
          });
      },
      stop: async () => {
        await stopSecond();
        await stop();
        await peer.close();
        peer.server.assertClean();
      },
    };
  },
  {
    directMessages: true,
    romeWritesFirst: true,
    groups: true,
    twoAccounts: true,
    threads: false,
    lookups: true,
  },
);

// Telegram: the bot hears a person in their private chat, whose id is the
// person's own, and reaches them there.
describeAdapterConformance(
  "Telegram",
  async () => {
    const peer = await TelegramPeer.start();
    const adapter = peer.createAdapter();
    const channel = channelOver("telegram", "00000000-0000-4000-8000-000000000003", adapter);
    await adapter.start();
    // A second of Rome's accounts, a second bot in the same supergroup.
    const second = peer.createAdapter(TELEGRAM_SECOND_TOKEN);
    await second.start();
    const person = String(TELEGRAM_CHAT);
    const group = String(TELEGRAM_GROUP);
    return {
      account: { platform: "telegram", id: "telegram-bot" },
      channel,
      direct: { person, at: person, personWrites: (text) => peer.emitMessage(text).id },
      // Both bots are the group's admins, so each hears every message in it.
      group: {
        at: group,
        personWrites: (text) => peer.emitMessage(text, TELEGRAM_GROUP).id,
      },
      second: {
        account: { platform: "telegram", id: "telegram-bot-2" },
        channel: channelOver("telegram-2", "00000000-0000-4000-8000-000000000008", second),
        bothHear: (text) => peer.emitMessage(text, TELEGRAM_GROUP).id,
      },
      visible: (at) => peer.visible(at),
      // Telegram refuses a message to a chat it does not know. The adapter
      // retries a refused HTML message once as plain text, so both refuse.
      refuseNextSend: () => {
        for (let i = 0; i < 2; i++)
          peer.server.once({
            method: "POST",
            path: `/bot${TELEGRAM_TOKEN}/sendMessage`,
            respond: {
              status: 400,
              body: { ok: false, error_code: 400, description: "Bad Request: chat not found" },
            },
          });
      },
      stop: async () => {
        await second.stop();
        await adapter.stop();
        await peer.close();
        peer.server.assertClean();
      },
    };
  },
  { directMessages: true, romeWritesFirst: true, groups: true, twoAccounts: true, threads: false },
);

// Email: a thread is a group chat, and there are no direct messages. The
// person writes in a thread, and Rome answers on it. Two of Rome's mailboxes
// on one email each hold their own copy, under their own thread and message
// ids, so the adapter reads them as two threads and the two-account case does
// not apply.
describeAdapterConformance(
  "Email",
  async () => {
    const peer = new EmailPeer();
    await peer.adapter.start();
    const channel = channelOver("email", "00000000-0000-4000-8000-000000000005", peer.adapter);
    return {
      account: { platform: "email", id: EMAIL_MAILBOX },
      channel,
      group: { at: "thread-g", personWrites: (text) => peer.personWrites(text, "thread-g") },
      visible: (at) => peer.visible(at),
      refuseNextSend: () => peer.refuseNextSend(),
      stop: () => peer.adapter.stop(),
    };
  },
  {
    directMessages: false,
    romeWritesFirst: false,
    groups: true,
    twoAccounts: false,
    threads: false,
  },
);

import { describe, expect, it, rs } from "@rstest/core";
import {
  type ChannelsService,
  type ChatId,
  SendRefused,
  type MessageReceipt,
} from "@rome-os/app-runtime";
import { recordedCardChannels, sendApprovalCard } from "./approval-card.js";

const RECEIPT: MessageReceipt = { messageId: "m1", chatId: "c1" as ChatId };

describe("sendApprovalCard", () => {
  const approval = {
    approvalId: "ap-1",
    actionName: "send_email",
    preview: undefined,
  };

  function channels(sendable: boolean) {
    return {
      list: async () => [{ name: "telegram_user", sendable }],
      send: rs.fn<ChannelsService["send"]>(async () => RECEIPT),
    };
  }

  it("puts the card in the conversation the approval came from", async () => {
    const target = channels(true);

    await sendApprovalCard(target, {
      ...approval,
      channelContext: {
        channel: "telegram_user",
        threadId: "t1",
        threadType: "private",
      },
    } as never);

    expect(target.send).toHaveBeenCalledWith("telegram_user", "t1", {
      parts: [
        {
          type: "approval_card",
          approvalId: "ap-1",
          actionName: "send_email",
          preview: {
            kind: "generic",
            title: "send_email",
            summary: 'The agent wants to run "send_email" and needs your approval.',
          },
          status: "pending",
        },
      ],
    });
  });

  it("keeps the preview off a card in a group, or a chat of no known kind", async () => {
    const preview = {
      kind: "sensitive_message",
      channel: "telegram",
      threadId: "elsewhere",
      text: "My private notes",
    };
    for (const channelContext of [
      { channel: "telegram_user", threadId: "t1", threadType: "group" },
      { channel: "telegram_user", threadId: "t1" },
    ]) {
      const target = channels(true);

      await sendApprovalCard(target, { ...approval, preview, channelContext } as never);

      const [, , message] = target.send.mock.calls[0] ?? [];
      expect(JSON.stringify(message)).not.toContain("My private notes");
      expect(message?.parts?.[0]).toMatchObject({
        type: "approval_card",
        preview: { kind: "generic", title: "an action" },
      });
    }
  });

  it("shows the preview in a direct chat, whoever sent the message", async () => {
    const target = channels(true);
    const preview = { kind: "generic", title: "Send a note", summary: "My notes" };

    await sendApprovalCard(target, {
      ...approval,
      preview,
      channelContext: { channel: "telegram_user", threadId: "t1", threadType: "private" },
    } as never);

    const [, , message] = target.send.mock.calls[0] ?? [];
    expect(message?.parts?.[0]).toMatchObject({ preview });
  });

  it("keeps the preview off a card in an email thread, which every recipient reads", async () => {
    const target = {
      list: async () => [{ name: "gmail", platform: "email", sendable: true }],
      send: rs.fn<ChannelsService["send"]>(async () => RECEIPT),
    };

    await sendApprovalCard(target, {
      ...approval,
      preview: { kind: "generic", title: "Secret plan", summary: "My private notes" },
      channelContext: {
        channel: "gmail",
        threadId: "t1",
        threadType: "private",
      },
    } as never);

    const [, , message] = target.send.mock.calls[0] ?? [];
    expect(JSON.stringify(message)).not.toContain("My private notes");
    expect(message?.parts?.[0]).toMatchObject({ preview: { title: "an action" } });
  });

  it("rejects with the refusal of a channel that cannot show a card", async () => {
    const target = channels(true);
    target.send.mockRejectedValue(
      new SendRefused("part_unsupported", "telegram_user shows text only"),
    );

    await expect(
      sendApprovalCard(target, {
        ...approval,
        channelContext: { channel: "telegram_user", threadId: "t1" },
      } as never),
    ).rejects.toMatchObject({ name: "ChannelSendRefused", reason: "part_unsupported" });
  });

  it("asks an approval from no conversation in the guardian's main chat, with its preview", async () => {
    const target = {
      list: async () => [{ name: "webchat", sendable: true }],
      send: rs.fn<ChannelsService["send"]>(async () => RECEIPT),
    };
    const preview = { kind: "generic", title: "Pay the invoice", summary: "Routine payment" };

    await sendApprovalCard(target, { ...approval, preview } as never);

    expect(target.send).toHaveBeenCalledWith("webchat", "concierge", {
      parts: [
        {
          type: "approval_card",
          approvalId: "ap-1",
          actionName: "send_email",
          preview,
          status: "pending",
          live: true,
        },
      ],
    });
  });

  it("sends nothing on a channel that cannot send", async () => {
    const unsendable = channels(false);

    await sendApprovalCard(unsendable, {
      ...approval,
      channelContext: { channel: "telegram_user", threadId: "t1" },
    } as never);

    expect(unsendable.send).not.toHaveBeenCalled();
  });
});

describe("recordedCardChannels", () => {
  it("sends on the connection that records its sends, and on Rome's own channels as they are", async () => {
    const recorded = rs.fn(async () => RECEIPT);
    const service = {
      list: async () => [],
      send: rs.fn<ChannelsService["send"]>(async () => RECEIPT),
    };
    const channels = recordedCardChannels(service, () => [
      { name: "telegram_user", send: { send: recorded } } as never,
    ]);
    const message = { text: "Approval needed" };

    await channels.send("telegram_user", "t1" as ChatId, message);
    await channels.send("webchat", "w1" as ChatId, message);

    expect(recorded).toHaveBeenCalledWith("t1", message);
    expect(service.send).toHaveBeenCalledTimes(1);
    expect(service.send).toHaveBeenCalledWith("webchat", "w1", message);
  });

  it("sends on the latest entry of a connection that joined again", async () => {
    const stale = rs.fn(async () => RECEIPT);
    const live = rs.fn(async () => RECEIPT);
    const recorded = [{ name: "slack", send: { send: stale } } as never];
    const service = { list: async () => [], send: rs.fn<ChannelsService["send"]>() };
    const channels = recordedCardChannels(service, () => recorded);
    recorded.push({ name: "slack", send: { send: live } } as never);

    await channels.send("slack", "c1" as ChatId, { text: "Approval needed" });

    expect(live).toHaveBeenCalledTimes(1);
    expect(stale).not.toHaveBeenCalled();
  });
});

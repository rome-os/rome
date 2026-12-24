// Messages between two accounts a person signed in to Rome with, such as their private
// and work accounts on one platform. Rome speaks on both as that person.

import type { ChannelMessage } from "@rome-os/app-runtime";
import type { ChannelRecordsRepository } from "../../db/repositories/channel-records.js";

/** Whether `message` reached a person's own account from another one connected now.
 *  `speaksAsRomesOwnAccount` tells the channels of accounts made for Rome, such as bots,
 *  which count as neither. */
export function saidByOwnOtherAccount(
  channels: Pick<ChannelRecordsRepository, "accountOf" | "platformOf" | "sendersOn">,
  speaksAsRomesOwnAccount: (channel: string) => boolean,
  message: Pick<ChannelMessage, "channel" | "senderId">,
): boolean {
  const platform = channels.platformOf(message.channel);
  if (platform === null || speaksAsRomesOwnAccount(message.channel)) return false;
  return (channels.sendersOn(platform) ?? []).some(
    (channel) =>
      channel !== message.channel &&
      channels.accountOf(channel)?.id === message.senderId &&
      !speaksAsRomesOwnAccount(channel),
  );
}

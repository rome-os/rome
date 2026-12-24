// Messages between two accounts on which Rome answers for the person who holds them, such
// as someone's private and work accounts on one platform.

import type { ChannelMessage } from "@rome-os/app-runtime";
import type { ChannelRecordsRepository } from "../../db/repositories/channel-records.js";

/** Whether `message` reached an account Rome answers on for a person, from another such
 *  account connected now. */
export function saidByOwnOtherAccount(
  channels: Pick<ChannelRecordsRepository, "byId" | "linkOf" | "sendersOn">,
  message: Pick<ChannelMessage, "channel" | "senderId">,
): boolean {
  const answeredForPerson = (channel: string) => {
    const record = channels.byId(channel);
    return record && channels.linkOf(record.connectionKind) === "delegate" ? record : null;
  };
  const heardOn = answeredForPerson(message.channel);
  if (!heardOn) return false;
  return (channels.sendersOn(heardOn.platform) ?? []).some(
    (channel) =>
      channel !== message.channel &&
      answeredForPerson(channel)?.platformAccountId === message.senderId,
  );
}

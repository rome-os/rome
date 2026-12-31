import { callerOf } from "../built-in-tool.js";
import { newMail, newMessageOf } from "../mail-events.js";
import type { MailReader } from "../mail-reader.js";
import type { PostedEvents } from "../posted-events.js";
import type { ServiceAdapter } from "../service-adapter.js";
import { GMAIL_ADDRESS, GMAIL_READ_SCOPE, Mailbox } from "./api.js";
import { gmailMail, readGmailRequest } from "./events.js";
import { gmailPull } from "./pull.js";
import { gmailTools } from "./tools.js";

/** The token stays in Core: no app gets it, so no mail goes out unapproved. */
export const gmail = (
  access: Pick<ServiceAdapter, "requestAccess" | "renewAccess">,
  posted: PostedEvents,
  gatewayUrl?: string,
): ServiceAdapter => ({
  ...access,
  tools: () => gmailTools,
  events: () => [newMessageOf("Gmail")],
  followWhileBroken: (connectionId) => posted.followWhileBroken(connectionId, readGmailRequest),
  createClient(address, credential, connectionId) {
    const mailbox = new Mailbox(address, credential, connectionId);
    return {
      callTool: callerOf(gmailTools, mailbox),
      followEvents: posted.follow("gmail", connectionId, newMail(gmailMail(mailbox, gatewayUrl))),
      close: mailbox.close,
    };
  },
});

export const gmailReader: MailReader = {
  open: ({ connection, credential }) =>
    credential.scopes?.includes(GMAIL_READ_SCOPE)
      ? gmailPull(new Mailbox(GMAIL_ADDRESS, credential, connection))
      : null,
};

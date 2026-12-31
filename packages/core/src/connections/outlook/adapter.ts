import { callerOf } from "../built-in-tool.js";
import { newMail, newMessageOf } from "../mail-events.js";
import type { MailReader } from "../mail-reader.js";
import type { PostedEvents } from "../posted-events.js";
import type { ServiceAdapter } from "../service-adapter.js";
import type { Credential } from "../types.js";
import { hasScope, Mailbox, OUTLOOK_ADDRESS } from "./api.js";
import { outlookMail, readOutlookRequest } from "./events.js";
import { outlookPull } from "./pull.js";
import { outlookTools } from "./tools.js";

const mailboxOf = (address: string, { material }: Credential) =>
  new Mailbox(address, material.accessToken?.trim() ?? "");

/** The token stays in Core: no app gets it, so no mail goes out unapproved. */
export const outlook = (
  access: Pick<ServiceAdapter, "requestAccess" | "renewAccess">,
  posted: PostedEvents,
  gatewayUrl?: string,
): ServiceAdapter => ({
  ...access,
  tools: () => outlookTools,
  events: () => [newMessageOf("Outlook")],
  followWhileBroken: (connectionId) => posted.followWhileBroken(connectionId, readOutlookRequest),
  createClient(address, credential, connectionId) {
    const mailbox = mailboxOf(address, credential);
    return {
      callTool: callerOf(outlookTools, mailbox),
      followEvents: posted.follow(
        "outlook",
        connectionId,
        newMail(outlookMail(mailbox, gatewayUrl)),
      ),
      close: mailbox.close,
    };
  },
});

export const outlookReader: MailReader = {
  open: ({ credential }) =>
    hasScope(credential.scopes, "Mail.Read")
      ? outlookPull(mailboxOf(OUTLOOK_ADDRESS, credential))
      : null,
};

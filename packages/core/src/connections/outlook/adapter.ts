import { callerOf } from "../built-in-tool.js";
import { newMail, newMessageOf } from "../mail-events.js";
import type { MailReader } from "../mail-reader.js";
import type { PostedEvents } from "../posted-events.js";
import type { ServiceAdapter } from "../service-adapter.js";
import type { Held } from "../types.js";
import { hasScope, Mailbox, OUTLOOK_ADDRESS } from "./api.js";
import { outlookMail } from "./events.js";
import { outlookPull } from "./pull.js";
import { outlookTools } from "./tools.js";

const mailboxOf = ({ credential }: Pick<Held, "credential">) =>
  new Mailbox(OUTLOOK_ADDRESS, credential.material.accessToken?.trim() ?? "");

/** The token stays in Core: no app gets it, so no mail goes out unapproved. */
export const outlook = (
  access: Pick<ServiceAdapter, "requestAccess" | "renewAccess">,
  posted: PostedEvents,
  gatewayUrl?: string,
): ServiceAdapter => ({
  ...access,
  tools: () => outlookTools,
  events: () => [newMessageOf("Outlook")],
  createClient(account) {
    const mailbox = mailboxOf(account);
    return {
      callTool: callerOf(outlookTools, mailbox),
      followEvents: posted.follow("outlook", account, newMail(outlookMail(mailbox, gatewayUrl))),
      close: mailbox.close,
    };
  },
});

export const outlookReader: MailReader = {
  open: (account) =>
    hasScope(account.credential.scopes, "Mail.Read") ? outlookPull(mailboxOf(account)) : null,
};

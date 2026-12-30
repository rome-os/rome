import { callerOf } from "../built-in-tool.js";
import { newMail, newMessageOf } from "../mail-events.js";
import type { PostedEvents } from "../posted-events.js";
import type { ServiceAdapter } from "../service-adapter.js";
import { hasScope, Mailbox } from "./api.js";
import { outlookMail, readOutlookRequest } from "./events.js";
import { outlookPull } from "./pull.js";
import { outlookTools } from "./tools.js";

/** The token stays in Core: no app gets it, so no mail goes out unapproved. */
export const outlook = (
  access: Pick<ServiceAdapter, "requestAccess" | "renewAccess">,
  posted: PostedEvents,
  gatewayUrl?: string,
): ServiceAdapter => ({
  ...access,
  tools: () => outlookTools,
  events: () => [newMessageOf("Outlook")],
  pulls: { granted: (scopes) => hasScope(scopes, "Mail.Read") },
  followWhileBroken: (connectionId) => posted.followWhileBroken(connectionId, readOutlookRequest),
  createClient(address, credential, connectionId) {
    const mailbox = new Mailbox(address, credential.material.accessToken?.trim() ?? "");
    return {
      callTool: callerOf(outlookTools, mailbox),
      pull: outlookPull(mailbox),
      followEvents: posted.follow(
        "outlook",
        connectionId,
        newMail(outlookMail(mailbox, gatewayUrl)),
      ),
      close: mailbox.close,
    };
  },
});

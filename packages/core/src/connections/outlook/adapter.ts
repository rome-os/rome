import { callerOf } from "../built-in-tool.js";
import { followNothing, type ServiceAdapter } from "../service-adapter.js";
import { hasScope, Mailbox } from "./api.js";
import { outlookPull } from "./pull.js";
import { startOutlookWatch } from "./subscription.js";
import { outlookTools } from "./tools.js";

/** The token stays in Core: no app gets it, so no mail goes out unapproved. */
export const outlook = (
  access: Pick<ServiceAdapter, "requestAccess" | "renewAccess">,
): ServiceAdapter => ({
  ...access,
  tools: () => outlookTools,
  events: () => [],
  pulls: { granted: (scopes) => hasScope(scopes, "Mail.Read") },
  createClient(address, credential) {
    const mailbox = new Mailbox(address, credential.material.accessToken?.trim() ?? "");
    return {
      callTool: callerOf(outlookTools, mailbox),
      pull: outlookPull(mailbox),
      watch: {
        start: (ask) => startOutlookWatch(mailbox, ask),
        read: (path, query) => mailbox.read(path, query),
      },
      followEvents: followNothing,
      close: mailbox.close,
    };
  },
});

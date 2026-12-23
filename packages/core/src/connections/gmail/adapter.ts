import { callerOf } from "../built-in-tool.js";
import { followNothing, type ServiceAdapter } from "../service-adapter.js";
import { GMAIL_READ_SCOPE, Mailbox } from "./api.js";
import { gmailPull } from "./pull.js";
import { gmailTools } from "./tools.js";
import { startGmailWatch } from "./watch.js";

/** The token stays in Core: no app gets it, so no mail goes out unapproved. */
export const gmail = (
  access: Pick<ServiceAdapter, "requestAccess" | "renewAccess">,
): ServiceAdapter => ({
  ...access,
  tools: () => gmailTools,
  events: () => [],
  pulls: { granted: (scopes) => scopes.includes(GMAIL_READ_SCOPE) },
  createClient(address, credential) {
    const mailbox = new Mailbox(address, credential.material.accessToken?.trim() ?? "");
    return {
      callTool: callerOf(gmailTools, mailbox),
      pull: gmailPull(mailbox),
      watch: {
        start: (ask) => startGmailWatch(mailbox, ask),
        read: (path, query) => mailbox.read(path, query),
      },
      followEvents: followNothing,
      close: mailbox.close,
    };
  },
});

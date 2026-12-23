import { callerOf } from "../built-in-tool.js";
import type { Service } from "../service.js";
import { hasScope, Mailbox } from "./api.js";
import { outlookPull } from "./pull.js";
import { startOutlookWatch } from "./subscription.js";
import { outlookTools } from "./tools.js";

/** The token stays in Core: no app gets it, so no mail goes out unapproved. */
export const outlook = (signIn: Pick<Service, "connect" | "renew">): Service => ({
  ...signIn,
  tools: () => outlookTools,
  events: [],
  pulls: { granted: (scopes) => hasScope(scopes, "Mail.Read") },
  open({ address, credential }) {
    const mailbox = new Mailbox(address, credential.material.accessToken?.trim() ?? "");
    return {
      callTool: callerOf(outlookTools, mailbox),
      pull: outlookPull(mailbox),
      watch: {
        start: (ask) => startOutlookWatch(mailbox, ask),
        read: (path, query) => mailbox.read(path, query),
      },
      close: mailbox.close,
    };
  },
});

import { Effect } from "effect";
import { callerOf } from "../built-in-tool.js";
import { promisedPull } from "../promised.js";
import type { Service } from "../service.js";
import { hasScope, Mailbox, outlookSenderAddress } from "./api.js";
import { outlookPull } from "./pull.js";
import { startOutlookWatch } from "./subscription.js";
import { outlookTools } from "./tools.js";

/** The token stays in Core: no app gets it, so no mail goes out unapproved. */
export const outlook = (signIn: Pick<Service, "connect" | "renew">): Service => ({
  ...signIn,
  tools: () => outlookTools,
  events: [],
  pulls: { granted: (scopes) => hasScope(scopes, "Mail.Read") },
  open({ profile }, { material }, host) {
    const mailbox = new Mailbox(
      material.accessToken?.trim() ?? "",
      typeof profile.email === "string" ? profile.email : undefined,
      (email) => host.saveProfile({ ...profile, email }),
    );
    return {
      callTool: callerOf(outlookTools, mailbox),
      // `outlookPull` asks and answers with promises (rome-os/rome#3984).
      pull: promisedPull(
        outlookPull(
          (path, query, signal) => Effect.runPromise(mailbox.read(path, query), { signal }),
          outlookSenderAddress,
        ),
      ),
      watch: {
        start: (ask) => startOutlookWatch(mailbox, ask),
        read: (path, query) => mailbox.read(path, query),
      },
      close: mailbox.close,
    };
  },
});

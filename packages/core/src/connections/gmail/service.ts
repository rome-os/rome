import { Effect } from "effect";
import { callerOf } from "../built-in-tool.js";
import { promisedPull } from "../promised.js";
import type { Service } from "../service.js";
import { GMAIL_READ_SCOPE, Mailbox } from "./api.js";
import { gmailPull } from "./pull.js";
import { gmailTools } from "./tools.js";
import { startGmailWatch } from "./watch.js";

/** The token stays in Core: no app gets it, so no mail goes out unapproved. */
export const gmail = (signIn: Pick<Service, "connect" | "renew">): Service => ({
  ...signIn,
  tools: () => gmailTools,
  events: [],
  pulls: { granted: (scopes) => scopes.includes(GMAIL_READ_SCOPE) },
  open({ profile }, { material }, host) {
    const mailbox = new Mailbox(
      material.accessToken?.trim() ?? "",
      typeof profile.email === "string" ? profile.email : undefined,
      (email) => host.saveProfile({ ...profile, email }),
    );
    return {
      callTool: callerOf(gmailTools, mailbox),
      // `gmailPull` asks and answers with promises (rome-os/rome#3984).
      pull: promisedPull(
        gmailPull(
          (path, query, signal, counted) =>
            Effect.runPromise(mailbox.read(path, query, counted), { signal }),
          mailbox.usage,
        ),
      ),
      watch: {
        start: (ask) => startGmailWatch(mailbox, ask),
        read: (path, query) => mailbox.read(path, query),
      },
      close: mailbox.close,
    };
  },
});

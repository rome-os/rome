import { Effect } from "effect";
import { callerOf } from "../built-in-tool.js";
import { promisedPull } from "../promised.js";
import type { Service } from "../service.js";
import type { SetupFn } from "../setup/types.js";
import { hasScope, Mailbox, outlookSenderAddress } from "./api.js";
import { outlookPull } from "./pull.js";
import { startOutlookWatch } from "./subscription.js";
import { outlookTools } from "./tools.js";

/** Records the address Graph sends from. Microsoft's sign-in may leave the email
 *  out, or give another one, and then the first card would show a wrong sender. */
const withSender =
  (connect: SetupFn): SetupFn =>
  (interact, ctx) =>
    Effect.gen(function* () {
      const grant = yield* connect(interact, ctx);
      const mailbox = new Mailbox(grant.credential.material.accessToken?.trim() ?? "");
      // Without an answer the account is connected all the same, and can be read.
      const me = yield* mailbox.read("/v1.0/me").pipe(Effect.orElseSucceed(() => null));
      const email = me?.status === 200 ? outlookSenderAddress(me.data) : null;
      return email ? { ...grant, profile: { ...grant.profile, email } } : grant;
    });

/** The token stays in Core: no app gets it, so no mail goes out unapproved. */
export const outlook = (signIn: Pick<Service, "connect" | "renew">): Service => ({
  ...signIn,
  connect: withSender(signIn.connect),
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

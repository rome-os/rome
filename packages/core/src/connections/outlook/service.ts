import { Effect } from "effect";
import { callerOf } from "../built-in-tool.js";
import { promisedPull } from "../promised.js";
import type { Service } from "../service.js";
import type { SetupFn } from "../setup/types.js";
import { hasScope, Mailbox, OUTLOOK_ADDRESS, outlookSenderAddress } from "./api.js";
import { outlookPull } from "./pull.js";
import { startOutlookWatch } from "./subscription.js";
import { outlookTools } from "./tools.js";

/** Microsoft's sign-in gives some work accounts no email, and two of them could
 *  then show the same name. A call names its account by what it shows, so the
 *  mailbox's own address is asked for. */
const withAddress =
  (connect: SetupFn): SetupFn =>
  (interact, ctx) =>
    Effect.gen(function* () {
      const grant = yield* connect(interact, ctx);
      if (grant.profile?.email) return grant;
      const token = grant.credential.material.accessToken?.trim() ?? "";
      const me = yield* new Mailbox(OUTLOOK_ADDRESS, token)
        .read("/v1.0/me")
        .pipe(Effect.orElseSucceed(() => null));
      const email = me?.status === 200 ? outlookSenderAddress(me.data) : null;
      if (!email)
        return yield* Effect.fail(
          new Error("Microsoft did not say which address this mailbox has. Connect Outlook again."),
        );
      return { ...grant, profile: { ...grant.profile, email } };
    });

/** The token stays in Core: no app gets it, so no mail goes out unapproved. */
export const outlook = (signIn: Pick<Service, "connect" | "renew">): Service => ({
  ...signIn,
  connect: withAddress(signIn.connect),
  tools: () => outlookTools,
  events: [],
  pulls: { granted: (scopes) => hasScope(scopes, "Mail.Read") },
  open({ address, credential }) {
    const mailbox = new Mailbox(address, credential.material.accessToken?.trim() ?? "");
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

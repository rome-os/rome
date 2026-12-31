import { Effect } from "effect";
import { accountOf, type OAuthKind, type SignedIn } from "../oauth/oauth-kind.js";
import { Mailbox, OUTLOOK_ADDRESS, outlookSenderAddress } from "./api.js";
import { outlook, outlookReader } from "./adapter.js";

/** Microsoft's sign-in gives some work accounts no email, and two of them could
 *  then show the same name. A call names its account by what it shows, so the
 *  mailbox's own address is asked for. */
const withAddress = Effect.fnUntraced(function* ({ credential, person }: SignedIn) {
  if (person.email) return { credential, account: accountOf(person, "Outlook") };
  const me = yield* new Mailbox(OUTLOOK_ADDRESS, credential.material.accessToken ?? "")
    .read("/v1.0/me")
    .pipe(Effect.orElseSucceed(() => null));
  const email = me?.status === 200 ? outlookSenderAddress(me.data) : null;
  if (!email)
    return yield* Effect.fail(
      new Error("Microsoft did not say which address this mailbox has. Connect Outlook again."),
    );
  return { credential, account: accountOf({ ...person, email }, "Outlook") };
});

export const outlookKind: OAuthKind = {
  accessOf: withAddress,
  serviceId: "outlook",
  agentSummary:
    "Reads mail. Sends new mail, each message approved by the guardian. It cannot change, move or delete mail, and has no attachments, drafts, calendar or contacts.",
  adapter: outlook,
  mailReader: outlookReader,
  address: OUTLOOK_ADDRESS,
};

import { Effect } from "effect";
import { z } from "zod";
import { accountProfile, identityField, type OAuthKind, scopesField } from "../oauth/oauth-kind.js";
import type { ProfileRecord } from "../types.js";
import { Mailbox, OUTLOOK_ADDRESS, outlookSenderAddress } from "./api.js";
import { outlook, outlookReader } from "./adapter.js";

/** Microsoft's grant profile: OIDC identity from the ID token. Like Google,
 *  no handle; Microsoft serves no avatar URL. */
const schema = z
  .object({
    /** OIDC `sub`, pairwise to Rome's Microsoft app. */
    subject: identityField,
    displayName: identityField,
    email: identityField,
    scopes: scopesField,
  })
  .strict();

/** Microsoft's sign-in gives some work accounts no email, and two of them could
 *  then show the same name. A call names its account by what it shows, so the
 *  mailbox's own address is asked for. */
const withAddress = Effect.fnUntraced(function* (record: ProfileRecord, accessToken: string) {
  if (record.email) return record;
  const me = yield* new Mailbox(OUTLOOK_ADDRESS, accessToken)
    .read("/v1.0/me")
    .pipe(Effect.orElseSucceed(() => null));
  const email = me?.status === 200 ? outlookSenderAddress(me.data) : null;
  if (!email)
    return yield* Effect.fail(
      new Error("Microsoft did not say which address this mailbox has. Connect Outlook again."),
    );
  return { ...record, email };
});

/** An old call that depended on the mailbox named its connection, which only ever
 *  reaches one account, whichever of its addresses `from` gave. Without one the
 *  address decides. Graph's own host is the only one a call may reach. */
const to =
  (tool: string) =>
  ({ connectionId, host: _host, ...args }: Record<string, unknown>) => ({
    tool,
    ...(typeof connectionId === "string" ? { connection: connectionId } : {}),
    ...(typeof args.from === "string" ? { account: args.from } : {}),
    args,
  });

export const outlookKind: OAuthKind = {
  grant: "user",
  profile: accountProfile(schema, (profile) => ({
    displayName: profile.displayName,
    handle: undefined,
    email: profile.email,
    avatarUrl: undefined,
  })),
  complete: withAddress,
  serviceId: "outlook",
  agentSummary:
    "Reads mail. Sends new mail, each message approved by the guardian. It cannot change, move or delete mail, and has no attachments, drafts, calendar or contacts.",
  adapter: outlook,
  mailReader: outlookReader,
  address: OUTLOOK_ADDRESS,
  oldCalls: {
    "core:outlook_read": to("read"),
    "core:outlook_send": to("send"),
  },
};

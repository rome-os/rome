import { z } from "zod";
import { accountProfile, identityField, type OAuthKind, scopesField } from "../oauth/oauth-kind.js";
import { gmail, gmailReader } from "./adapter.js";
import { GMAIL_ADDRESS } from "./api.js";

/** Google's grant profile: OIDC identity. Google mints no handle — there is
 *  deliberately no `login` key in this schema. */
const schema = z
  .object({
    /** OIDC `sub`. */
    subject: identityField,
    displayName: identityField,
    email: identityField,
    avatarUrl: identityField,
    scopes: scopesField,
  })
  .strict();

/** An old call that depended on the mailbox named its connection, which only ever
 *  reaches one account, whichever of its addresses `from` gave. Without one the
 *  address decides. Gmail's own host is the only one a call may reach. */
const to =
  (tool: string) =>
  ({ connectionId, host: _host, ...args }: Record<string, unknown>) => ({
    tool,
    ...(typeof connectionId === "string" ? { connection: connectionId } : {}),
    ...(typeof args.from === "string" ? { account: args.from } : {}),
    args,
  });

export const gmailKind: OAuthKind = {
  grant: "user",
  profile: accountProfile(schema, (profile) => ({
    displayName: profile.displayName,
    // Google mints no handle.
    handle: undefined,
    email: profile.email,
    avatarUrl: profile.avatarUrl,
  })),
  serviceId: "gmail",
  agentSummary:
    "Reads mail and downloads attachments. Sends mail, each message approved by the guardian. It cannot change, delete or label mail, and has no drafts.",
  adapter: gmail,
  mailReader: gmailReader,
  address: GMAIL_ADDRESS,
  oldCalls: {
    "core:gmail_read": to("read"),
    "core:gmail_download_attachment": to("download"),
    "core:gmail_send": to("send"),
  },
};

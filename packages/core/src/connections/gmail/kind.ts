import { z } from "zod";
import { accountProfile, identityField, type OAuthKind, scopesField } from "../oauth/oauth-kind.js";
import { gmail } from "./service.js";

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

/** The old calls named a connection, which may be gone, and might name Gmail's own
 *  host. A send also said in `from` whose mailbox it meant. */
const to =
  (tool: string) =>
  ({ connectionId: _connection, from, host: _host, ...args }: Record<string, unknown>) => ({
    tool,
    ...(typeof from === "string" ? { account: from } : {}),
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
  service: gmail,
  oldCalls: {
    "core:gmail_read": to("read"),
    "core:gmail_download_attachment": to("download"),
    "core:gmail_send": to("send"),
  },
};

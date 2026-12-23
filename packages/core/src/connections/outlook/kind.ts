import { z } from "zod";
import { accountProfile, identityField, type OAuthKind, scopesField } from "../oauth/oauth-kind.js";
import { outlook } from "./service.js";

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

/** The old calls named a connection, which may be gone, and might name Graph's own
 *  host. A send also said in `from` whose mailbox it meant. */
const to =
  (tool: string) =>
  ({ connectionId: _connection, from, host: _host, ...args }: Record<string, unknown>) => ({
    tool,
    ...(typeof from === "string" ? { account: from } : {}),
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
  service: outlook,
  oldCalls: {
    "core:outlook_read": to("read"),
    "core:outlook_send": to("send"),
  },
};

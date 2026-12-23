import { z } from "zod";
import { accountProfile, identityField, type OAuthKind, scopesField } from "../oauth/oauth-kind.js";
import { OUTLOOK_ADDRESS } from "./api.js";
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
  service: outlook,
  address: OUTLOOK_ADDRESS,
  oldCalls: {
    "core:outlook_read": to("read"),
    "core:outlook_send": to("send"),
  },
};

import { z } from "zod";
import { accountProfile, identityField, type OAuthKind, scopesField } from "../oauth/oauth-kind.js";
import { hasScope } from "./actions.js";
import { createOutlookActor } from "./api.js";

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

export const outlookKind: OAuthKind = {
  grant: "user",
  profile: accountProfile(schema, (profile) => ({
    displayName: profile.displayName,
    handle: undefined,
    email: profile.email,
    avatarUrl: undefined,
  })),
  actor: {
    build: createOutlookActor,
    pulls: { granted: (scopes) => hasScope(scopes, "Mail.Read") },
  },
};

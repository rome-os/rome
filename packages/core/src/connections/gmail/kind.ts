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
};

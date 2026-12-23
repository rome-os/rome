import { z } from "zod";
import { accountProfile, identityField, type OAuthKind, scopesField } from "../oauth/oauth-kind.js";
import { notion } from "./service.js";

/** Notion's grant profile: one authorization is one bot in a workspace. The
 *  person who authorized it is the display identity, the workspace and that
 *  person its handle. */
const schema = z
  .object({
    /** The integration's `bot_id`, unique to this authorization. */
    subject: identityField,
    /** The workspace name. */
    login: identityField,
    /** The authorizing person's name. */
    displayName: identityField,
    email: identityField,
    avatarUrl: identityField,
    scopes: scopesField,
  })
  .strict();

/** The account as a call names it: "Acme (yu@acme.com)". The name alone would not
 *  do, as two workspaces can share one. The `bot_id` is left out, as Notion does
 *  not say that it stays the same when the workspace is connected again. */
function accountText({ login, email, displayName }: z.infer<typeof schema>): string | undefined {
  const person = email ?? displayName;
  return login && person ? `${login} (${person})` : login;
}

export const notionKind: OAuthKind = {
  grant: "workspace",
  profile: accountProfile(schema, (profile) => ({
    displayName: profile.displayName,
    handle: accountText(profile),
    email: profile.email,
    avatarUrl: profile.avatarUrl,
  })),
  service: notion,
  address: "https://api.notion.com",
  oldCalls: {
    "core:notion_call": ({ host: _host, ...args }) => ({ tool: "call", args }),
    "core:notion_write": ({ connectionId, ...args }) => ({
      tool: "write",
      connection: String(connectionId),
      args,
    }),
  },
};

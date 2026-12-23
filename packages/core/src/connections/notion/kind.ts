import { z } from "zod";
import { accountProfile, identityField, type OAuthKind, scopesField } from "../oauth/oauth-kind.js";
import { notion } from "./service.js";

/** Notion's grant profile: one authorization is one bot in a workspace. The
 *  person who authorized it is the display identity, the workspace its handle. */
const schema = z
  .object({
    /** The integration's `bot_id`, unique to this authorization. */
    subject: identityField,
    /** The workspace name, the connection's label in Settings. */
    login: identityField,
    /** The authorizing person's name. */
    displayName: identityField,
    email: identityField,
    avatarUrl: identityField,
    scopes: scopesField,
  })
  .strict();

export const notionKind: OAuthKind = {
  grant: "workspace",
  profile: accountProfile(schema, (profile) => ({
    displayName: profile.displayName,
    /** The workspace name reads as Notion's handle. */
    handle: profile.login,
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

import { z } from "zod";
import { accountProfile, identityField, type OAuthKind, scopesField } from "../oauth/oauth-kind.js";
import type { ProfileRecord } from "../types.js";
import { notion } from "./adapter.js";

/** Notion's grant profile: one person's access to one workspace. The person is the
 *  display identity, the workspace its handle. */
const schema = z
  .object({
    /** The integration's `bot_id`. Notion does not say that it stays the same when
     *  the workspace is connected again. */
    subject: identityField,
    /** Absent on an account connected before Rome kept them. */
    workspaceId: identityField,
    userId: identityField,
    /** The workspace name, the connection's label in Settings. */
    login: identityField,
    /** The authorizing person's name. */
    displayName: identityField,
    email: identityField,
    avatarUrl: identityField,
    scopes: scopesField,
  })
  .strict();

const profile = accountProfile(schema, (profile) => ({
  displayName: profile.displayName,
  /** The workspace name reads as Notion's handle. */
  handle: profile.login,
  email: profile.email,
  avatarUrl: profile.avatarUrl,
}));

/** The part of Notion's answer to a sign-in that says whose access to what it is. */
const answerSchema = z.object({
  workspace_id: z.string().nullish(),
  owner: z.object({ user: z.object({ id: z.string() }).nullish() }).nullish(),
});

/** The person and the workspace, which stay the same at every sign-in. */
function lastingId({ workspaceId, userId }: ProfileRecord): string | null {
  return workspaceId && userId ? `${workspaceId}:${userId}` : null;
}

/** The account as a call names it: "Acme (yu@acme.com)". The name alone would not
 *  do, as two workspaces can share one. */
function accountText(record: ProfileRecord): string | undefined {
  const { login, email, displayName } = schema.parse(record);
  const person = email ?? displayName;
  return login && person ? `${login} (${person})` : login;
}

export const notionKind: OAuthKind = {
  grant: "workspace",
  profile: {
    ...profile,
    read(raw, scopes, answer) {
      const { data } = answerSchema.safeParse(answer);
      const ids = { workspaceId: data?.workspace_id, userId: data?.owner?.user?.id };
      return profile.read({ ...(raw as object), ...ids }, scopes);
    },
  },
  accountText,
  accountIdOf: (record) =>
    lastingId(record) ?? ((typeof record.subject === "string" && record.subject) || null),
  // An account connected before Rome kept the lasting id is known by what it has.
  knowsAgain(recorded, signedIn) {
    if (lastingId(recorded) && lastingId(signedIn)) return false;
    if (recorded.subject && recorded.subject === signedIn.subject) return true;
    const name = accountText(recorded);
    return name !== undefined && name === accountText(signedIn);
  },
  serviceId: "notion",
  listing: {
    agentSummary:
      "Reads and edits the pages and databases shared with it. Deleting, commenting and changes that can lose data need the guardian's approval.",
  },
  adapter: notion,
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

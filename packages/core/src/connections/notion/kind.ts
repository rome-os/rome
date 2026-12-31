import { Effect } from "effect";
import { z } from "zod";
import { accountOf, type OAuthKind, type SignedIn } from "../oauth/oauth-kind.js";
import { promised } from "../promised.js";
import { keepingLasting, notion } from "./adapter.js";

/** The part of Notion's answer to a sign-in that says whose access to what it is. */
const answerSchema = z.object({
  workspace_id: z.string().nullish(),
  owner: z.object({ user: z.object({ id: z.string() }).nullish() }).nullish(),
});

/** One person's access to one workspace. The workspace name reads as Notion's handle. */
const accessOf = Effect.fnUntraced(function* ({ credential, person, answer, held }: SignedIn) {
  const { subject: botId, login, email, displayName } = person;
  const { data } = answerSchema.safeParse(answer);
  const [workspace, user] = [data?.workspace_id, data?.owner?.user?.id];
  // The person and the workspace stay the same at every sign-in. Notion does not say
  // that of the bot.
  const lasting = workspace && user ? `${workspace}:${user}` : undefined;
  const who = email ?? displayName;
  // "Acme (yu@acme.com)". The workspace alone would not do, as two can share one name.
  const name = login && who ? `${login} (${who})` : (login ?? who ?? "Notion");
  const accounts = yield* promised(held);
  // An account connected before Rome kept the lasting id is known by the bot, or else by its
  // name, which two workspaces can share.
  const older = accounts.filter(({ credential }) => !lasting || !credential.material.lasting);
  const known =
    accounts.find(
      ({ credential, account }) =>
        lasting && (credential.material.lasting === lasting || account.id === lasting),
    ) ??
    older.find(({ account }) => botId && account.id === botId) ??
    (login && (lasting ?? botId) ? older.find(({ account }) => account.name === name) : undefined);
  return {
    credential: lasting
      ? { ...credential, material: { ...credential.material, lasting } }
      : credential,
    account: {
      ...accountOf(person, "Notion"),
      id: known?.account?.id ?? lasting ?? botId ?? null,
      name,
    },
  };
});

export const notionKind: OAuthKind = {
  accessOf,
  id: "notion",
  agentSummary:
    "Reads and edits the pages and databases shared with it. Deleting, commenting and changes that can lose data need the guardian's approval.",
  renewing: keepingLasting,
  works: notion,
};

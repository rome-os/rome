// The account in each profile an earlier version saved. A profile held what its
// service's sign-in said, in that service's own form.
//
// TODO: delete this file with older-grants.ts (#4387).

import type { Account, ProfileRecord } from "./types.js";

type Fields = Readonly<Record<string, string | undefined>>;

interface Older {
  /** The fields that hold the id, the first one set. */
  id: readonly string[] | ((profile: Fields) => string | undefined);
  shown(profile: Fields): Omit<Account, "id" | "name"> & { name?: string };
}

const person = ({ login, displayName, email, avatarUrl }: Fields) => ({
  displayName,
  handle: login,
  email,
  avatarUrl,
});
const oauth: Older = { id: ["subject"], shown: person };

const OLDER: Readonly<Record<string, Older>> = {
  github: oauth,
  github_app: oauth,
  google: oauth,
  microsoft: oauth,
  shopify: { ...oauth, id: ["subject", "login"] },
  notion: {
    id: ({ workspaceId, userId, subject }) =>
      workspaceId && userId ? `${workspaceId}:${userId}` : subject,
    shown: (profile) => {
      const { login, email, displayName } = profile;
      const who = email ?? displayName;
      return { name: login && who ? `${login} (${who})` : login, ...person(profile) };
    },
  },
  slack_app: {
    id: ({ teamId, botUserId }) => (teamId && botUserId ? `${teamId}/${botUserId}` : undefined),
    shown: ({ teamId, workspaceName }) => ({
      name: teamId && workspaceName ? `${workspaceName} (${teamId})` : teamId,
      displayName: workspaceName ? `Rome (${workspaceName})` : "Rome",
    }),
  },
  discord_app: {
    id: ["botId"],
    shown: ({ botUsername }) => ({ displayName: botUsername }),
  },
  discord: {
    id: ["botId"],
    shown: ({ botUsername }) => ({ handle: botUsername }),
  },
  telegram: {
    id: ["botId"],
    shown: ({ botUsername }) => ({ handle: botUsername }),
  },
  telegram_user: {
    id: ["userId"],
    shown: ({ username, displayName }) => ({ displayName, handle: username }),
  },
  feishu: {
    id: ["appId"],
    shown: ({ appId, botName }) => ({
      name: appId && botName ? `${botName} (${appId})` : appId,
      displayName: botName,
      handle: appId,
    }),
  },
  line: {
    id: ["botUserId"],
    shown: ({ basicId, displayName }) => ({ displayName, handle: basicId }),
  },
  linkedin: {
    id: ["plainId"],
    shown: ({ publicId, displayName }) => ({ displayName, handle: publicId }),
  },
  whatsapp: {
    id: ["jid"],
    shown: ({ phoneNumber }) => ({ handle: phoneNumber && `+${phoneNumber}` }),
  },
  email: {
    id: ["address"],
    shown: ({ address }) => ({ handle: address, email: address }),
  },
  agents: {
    id: ["agentId"],
    shown: ({ name, endpoint }) => ({ handle: name ?? endpoint }),
  },
};

/** A service the person added never says whose account it is. */
const ADDED: Older = {
  id: [],
  shown: ({ account }) => ({ displayName: account }),
};

/** The account that `profile` of a `kind` connection names, or `label` without a name. */
export function accountOfOlder(kind: string, profile: ProfileRecord, label: string): Account {
  const { id, shown } = OLDER[kind] ?? ADDED;
  const fields: Fields = Object.fromEntries(
    Object.entries(profile).filter(
      (field): field is [string, string] => typeof field[1] === "string" && field[1] !== "",
    ),
  );
  const account: Partial<Account> = shown(fields);
  return {
    id:
      (typeof id === "function" ? id(fields) : id.map((key) => fields[key]).find(Boolean)) ?? null,
    ...account,
    name: account.name || account.handle || account.email || account.displayName || label,
  };
}

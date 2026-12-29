// Where the guardian installs Rome's GitHub App and picks its repositories,
// whether they have, and whether each installation approved every permission
// the app asks for. Connecting by repository only signs the guardian in
// to the app; which repositories it reaches comes from installing the app on
// GitHub, a separate step. Contract of the gateway's `GET /v1/app`: rome-cloud
// docs/github-gateway.md.

import { Effect } from "effect";
import type { Connections } from "../connection-layer/connections.js";
import type { HttpResponse } from "../http-call.js";
import type { ConnectionRegistry } from "../registry.js";
import type { NeededSetting } from "../status.js";

/** Rome's GitHub App on the connection's view. */
export interface GithubAppInstall {
  /** GitHub's page that installs the app and picks its repositories, or null
   *  while the GitHub gateway does not name it. */
  url: string | null;
  /** How many installations of the app the connected GitHub account reaches.
   *  Null when it is not connected, or GitHub did not answer. */
  installations: number | null;
  /** Each installation's account and the repositories it reaches. Null
   *  whenever `installations` is. */
  accounts: GithubAppInstallAccount[] | null;
  /** The account permissions the app asks for, such as `gists`. They act on
   *  the person who signed in, so a token signed in before the app asked for
   *  one lacks it until the guardian connects again. Null when the app's
   *  permissions are unknown. */
  accountPermissions: string[] | null;
}

/** One installation of Rome's GitHub App: on which account, and which of its
 *  repositories the guardian picked. */
interface GithubAppInstallAccount {
  /** The user or organization the app is installed on. */
  login: string;
  /** Every repository of the account, present and future. */
  allRepositories: boolean;
  /** The first picked repositories' names, at most {@link REPOSITORIES_SHOWN}.
   *  Null for all repositories, or when GitHub did not list them. */
  repositories: string[] | null;
  /** How many repositories are picked. Null when `repositories` is. */
  repositoryCount: number | null;
  /** The account is an organization: only its owners approve new permissions. */
  organization: boolean;
  /** GitHub's settings page of this installation, where new permissions are
   *  approved. Null when GitHub did not name it. */
  settingsUrl: string | null;
  /** The permissions the app asks for that this installation has not approved
   *  yet, such as `actions`; empty when it has them all. Null when the app's
   *  permissions are unknown. */
  newPermissions: string[] | null;
}

export interface GithubAppInstallOptions {
  /** The GitHub gateway Worker's origin (`config.githubGatewayUrl`). */
  gatewayUrl: string;
  fetchImpl?: typeof fetch;
  registry: Pick<ConnectionRegistry, "grantOf">;
  /** Reaches GitHub as one connected account. */
  connections: Pick<Connections, "callTool">;
  /** The account a connection signed in to. */
  accountOf(connectionId: string): string | undefined;
  now?: () => number;
}

const REQUEST_TIMEOUT_MS = 5_000;
/** The repository lists wait on the installations, and the connections list
 *  waits on both, so a slow GitHub costs the names first: the line then says
 *  "picked repositories". */
const REPOSITORIES_TIMEOUT_MS = 2_000;
/** How long a count stands: the dashboard reads the connections every 30
 *  seconds, every half second while the count is unknown. */
const INSTALLATIONS_FRESH_MS = 15_000;
/** How long a count of none stands: the guardian is likely on GitHub's install
 *  page, and the iOS app closes that page once the count says they are done. */
const NOT_INSTALLED_FRESH_MS = 2_000;
/** How long to wait before asking the gateway again after it did not answer. */
const APP_RETRY_MS = 60_000;
/** How many picked repositories an installation names; the card shows these
 *  and how many more. */
const REPOSITORIES_SHOWN = 3;
/** How long an installation's picked repositories stand. They change only when
 *  the guardian picks again on GitHub, and an installation GitHub marks
 *  updated is asked again at once. */
const REPOSITORIES_FRESH_MS = 5 * 60_000;
/** How long the app's permissions stand. They change only when the app's
 *  owner edits the app on GitHub. */
const APP_PERMISSIONS_FRESH_MS = 10 * 60_000;

/** GitHub's permission levels, lowest first. */
const LEVELS = ["read", "write", "admin"];

/** Permissions that act on the person who signs in. GitHub lists them on no
 *  installation: they come with signing in, not with approving. */
const ACCOUNT_PERMISSIONS = new Set([
  "blocking",
  "codespaces_user_secrets",
  "copilot_editor_context",
  "copilot_messages",
  "email_addresses",
  "emails",
  "followers",
  "gists",
  "git_signing_ssh_public_keys",
  "git_ssh_keys",
  "gpg_keys",
  "interaction_limits",
  "keys",
  "knowledge_bases",
  "plan",
  "profile",
  "starring",
  "watching",
]);

/** Organization permissions, which an installation on a person's own account
 *  never holds. */
const isOrganizationPermission = (name: string) =>
  name === "members" || name.startsWith("organization_") || name.endsWith("_for_organizations");

/** The permissions the app asks for that an installation has not approved, or
 *  holds at a lower level. */
function unapproved(
  asked: Record<string, string>,
  granted: Record<string, string>,
  organization: boolean,
): string[] {
  return Object.entries(asked)
    .filter(
      ([name, level]) =>
        !ACCOUNT_PERMISSIONS.has(name) &&
        (organization || !isOrganizationPermission(name)) &&
        LEVELS.indexOf(granted[name] ?? "") < LEVELS.indexOf(level),
    )
    .map(([name]) => name)
    .sort();
}

/** An installation as read from GitHub, with what it approved. */
interface InstalledAccount extends Omit<GithubAppInstallAccount, "newPermissions"> {
  /** The permissions the installation holds. Null when GitHub did not list them. */
  granted: Record<string, string> | null;
}

interface Installations {
  count: number;
  accounts: InstalledAccount[];
}

interface Picked {
  names: string[];
  count: number;
}

/**
 * Returns a reader of the install state of one working connection, or of the app
 * alone when none is named. The install page is asked of the
 * gateway once and kept; the installations are asked of GitHub with the
 * connection's own tool, and GitHub's answer is kept 15 seconds for one
 * sign-in, and a count of none for 2. Each installation on picked repositories also names the first few,
 * kept 5 minutes so the dashboard's reads do not ask GitHub again each time.
 * The app's own permissions are kept 10 minutes, and each installation's are
 * compared with them: an installation approves new ones on GitHub. An
 * unanswered read is not kept, so the next look asks again.
 */
export function githubAppInstall(
  options: GithubAppInstallOptions,
): (connectionId: string | null) => Promise<GithubAppInstall> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const { registry, connections, accountOf } = options;
  const now = options.now ?? Date.now;

  let url: string | null = null;
  let slug: string | null = null;
  let appAskedAt = -Infinity;
  let appAnswer = Promise.resolve();
  async function installUrl(): Promise<string | null> {
    if (!url && now() - appAskedAt >= APP_RETRY_MS) {
      appAskedAt = now();
      appAnswer = askForApp();
    }
    // The page reads every connection at once, and each waits for the one answer.
    await appAnswer;
    return url;
  }
  async function askForApp(): Promise<void> {
    try {
      const response = await fetchImpl(new URL("/v1/app", options.gatewayUrl), {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const body = (await response.json().catch(() => null)) as {
        slug?: unknown;
        installUrl?: unknown;
      } | null;
      if (response.ok && typeof body?.installUrl === "string") {
        url = body.installUrl;
        slug = typeof body.slug === "string" ? body.slug : null;
      }
    } catch {
      // Unanswered: no install button until the gateway answers.
    }
  }

  /** Names the connection's sign-in, or null without one. Each sign-in is another,
   *  so nothing read before it counts: they may have come back from installing
   *  the app. */
  async function currentSignIn(connectionId: string): Promise<string | null> {
    const grant = await registry.grantOf(connectionId).catch(() => null);
    return grant ? `${connectionId}:${grant.grantEpoch}` : null;
  }

  /** What GitHub answers the connection's account, or null when it refuses, takes longer
   *  than `timeoutMs`, or the connection is gone: with no account named, the call would go
   *  out as the one that is left. */
  const githubGet = async (
    connectionId: string,
    path: string,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<unknown> => {
    const account = accountOf(connectionId);
    if (account === undefined) return null;
    return Effect.runPromise(
      connections
        .callTool({
          service: "github",
          account,
          tool: "call",
          args: { method: "GET", path },
        })
        .pipe(
          Effect.timeout(timeoutMs),
          Effect.map(({ structuredContent }) => {
            const answer = structuredContent as HttpResponse | undefined;
            return answer && answer.status < 300 ? answer.data : null;
          }),
          Effect.catchCause(() => Effect.succeed(null)),
        ),
    );
  };

  // An installation's picked repositories, kept by the sign-in, the
  // installation and its last update on GitHub: GitHub lists only the
  // repositories the user reaches. An unanswered list is not kept.
  const picked = new Map<string, { at: number; names: Promise<Picked | null> }>();
  function pickedRepositories(
    connectionId: string,
    id: number,
    key: string,
  ): Promise<Picked | null> {
    for (const [k, entry] of picked)
      if (now() - entry.at >= REPOSITORIES_FRESH_MS) picked.delete(k);
    const kept = picked.get(key);
    if (kept) return kept.names;
    // https://docs.github.com/en/rest/apps/installations#list-repositories-accessible-to-the-user-access-token
    const names = githubGet(
      connectionId,
      `/user/installations/${id}/repositories?per_page=${REPOSITORIES_SHOWN}`,
      REPOSITORIES_TIMEOUT_MS,
    )
      .then((answer) => {
        const body = (answer ?? {}) as {
          total_count?: unknown;
          repositories?: { name?: unknown }[];
        };
        if (typeof body.total_count !== "number" || !Array.isArray(body.repositories)) return null;
        return {
          names: body.repositories
            .map((repository) => repository.name)
            .filter((name): name is string => typeof name === "string"),
          count: body.total_count,
        };
      })
      .catch(() => null);
    picked.set(key, { at: now(), names });
    void names.then((answer) => {
      if (answer === null && picked.get(key)?.names === names) picked.delete(key);
    });
    return names;
  }

  async function installedOn(
    connectionId: string,
    signIn: string,
    installation: unknown,
  ): Promise<InstalledAccount> {
    const { id, account, repository_selection, updated_at, target_type, html_url, permissions } =
      (installation ?? {}) as {
        id?: unknown;
        account?: { login?: unknown } | null;
        repository_selection?: unknown;
        updated_at?: unknown;
        target_type?: unknown;
        html_url?: unknown;
        permissions?: unknown;
      };
    const login = typeof account?.login === "string" ? account.login : "";
    const approval = {
      organization: target_type === "Organization",
      settingsUrl: typeof html_url === "string" ? html_url : null,
      granted:
        permissions && typeof permissions === "object"
          ? (permissions as Record<string, string>)
          : null,
    };
    if (repository_selection === "all")
      return {
        login,
        allRepositories: true,
        repositories: null,
        repositoryCount: null,
        ...approval,
      };
    const repositories =
      typeof id === "number"
        ? await pickedRepositories(connectionId, id, `${signIn}:${id}:${String(updated_at)}`)
        : null;
    return {
      login,
      allRepositories: false,
      repositories: repositories?.names ?? null,
      repositoryCount: repositories?.count ?? null,
      ...approval,
    };
  }

  // The permissions the app asks for, from GitHub's public page of the app,
  // asked as an account for its higher rate limit, and the same for every
  // account. An unanswered read is not kept. https://docs.github.com/en/rest/apps/apps#get-an-app
  let asked: { at: number; permissions: Promise<Record<string, string> | null> } | null = null;
  async function appPermissions(connectionId: string): Promise<Record<string, string> | null> {
    if (!slug) return null;
    if (asked && now() - asked.at < APP_PERMISSIONS_FRESH_MS) return asked.permissions;
    const permissions = githubGet(
      connectionId,
      `/apps/${encodeURIComponent(slug)}`,
      REPOSITORIES_TIMEOUT_MS,
    ).then((answer) => {
      const body = (answer ?? {}) as { permissions?: unknown };
      return body.permissions && typeof body.permissions === "object"
        ? (body.permissions as Record<string, string>)
        : null;
    });
    const entry = { at: now(), permissions };
    asked = entry;
    void permissions.then((answer) => {
      if (answer === null && asked === entry) asked = null;
    });
    return permissions;
  }

  /** By connection. */
  const counted = new Map<
    string,
    { signIn: string; at: number; answer: Promise<Installations | null> }
  >();
  async function installations(connectionId: string): Promise<Installations | null> {
    const signIn = await currentSignIn(connectionId);
    if (!signIn) return null;
    const kept = counted.get(connectionId);
    if (kept?.signIn === signIn && now() - kept.at < INSTALLATIONS_FRESH_MS) return kept.answer;
    // A user access token of a GitHub App lists only that app's installations.
    // https://docs.github.com/en/rest/apps/installations#list-app-installations-accessible-to-the-user-access-token
    const answer = githubGet(connectionId, "/user/installations?per_page=100")
      .then(async (found) => {
        const body = (found ?? {}) as { total_count?: unknown; installations?: unknown };
        if (typeof body.total_count !== "number") return null;
        const listed = Array.isArray(body.installations) ? body.installations : [];
        return {
          count: body.total_count,
          accounts: await Promise.all(
            listed.map((installation) => installedOn(connectionId, signIn, installation)),
          ),
        };
      })
      .catch(() => null);
    counted.set(connectionId, { signIn, at: now(), answer });
    void answer.then((settled) => {
      const kept = counted.get(connectionId);
      if (kept?.answer !== answer) return;
      if (settled === null) counted.delete(connectionId);
      else if (settled.count === 0) kept.at -= INSTALLATIONS_FRESH_MS - NOT_INSTALLED_FRESH_MS;
    });
    return answer;
  }

  return async (connectionId) => {
    const [link, installed] = await Promise.all([
      installUrl(),
      connectionId ? installations(connectionId) : Promise.resolve(null),
    ]);
    // Compared once the gateway named the app, after both reads above.
    const permissions = connectionId && installed ? await appPermissions(connectionId) : null;
    return {
      url: link,
      installations: installed?.count ?? null,
      accounts:
        installed?.accounts.map(({ granted, ...account }) => ({
          ...account,
          newPermissions:
            permissions && granted ? unapproved(permissions, granted, account.organization) : null,
        })) ?? null,
      accountPermissions: permissions
        ? Object.keys(permissions)
            .filter((name) => ACCOUNT_PERMISSIONS.has(name))
            .sort()
        : null,
    };
  };
}

/**
 * The connections with the app's install state on each `github_app` one, as
 * `GET /api/connections` lists them and `system:read_connections` reads them.
 * GitHub is asked only for a connection that works.
 */
export async function withGithubAppInstall<
  T extends { id: string | null; connectionKind: string; state: unknown },
>(
  views: T[],
  install: ((connectionId: string | null) => Promise<GithubAppInstall>) | undefined,
): Promise<(T & { install?: GithubAppInstall })[]> {
  if (!install) return views;
  return Promise.all(
    views.map(async (view) =>
      view.connectionKind === "github_app"
        ? { ...view, install: await install(view.state === "working" ? view.id : null) }
        : view,
    ),
  );
}

/** What the guardian still sets on GitHub before the app does all it can: an
 *  installation on some repository, and each installation's approval of the
 *  permissions the app asks for since. Unknown counts ask for nothing. */
export function githubAppSettings(install: GithubAppInstall): NeededSetting[] {
  if (install.installations === 0) {
    return [
      {
        id: "github-app.install",
        params: {},
        text: "Install Rome's GitHub App on a repository",
        url: install.url,
      },
    ];
  }
  return (install.accounts ?? [])
    .filter((account) => (account.newPermissions?.length ?? 0) > 0)
    .map((account) => ({
      // Only an organization's owners approve its permissions, so its wording
      // names who does it.
      id: account.organization
        ? "github-app.permissions.organization"
        : "github-app.permissions.personal",
      params: { login: account.login },
      text: account.organization
        ? `An owner of ${account.login} approves its new permissions`
        : `Approve the new permissions for ${account.login}`,
      url: account.settingsUrl,
    }));
}

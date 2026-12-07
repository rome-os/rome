// Where the guardian installs Rome's GitHub App and picks its repositories,
// and whether they have. Connecting by repository only signs the guardian in
// to the app; which repositories it reaches comes from installing the app on
// GitHub, a separate step. Contract of the gateway's `GET /v1/app`: rome-cloud
// docs/github-gateway.md.

import { readGithubAccessTokenFile } from "../oauth/provider-token-files.js";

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
}

export interface GithubAppInstallOptions {
  /** The GitHub gateway Worker's origin (`config.githubGatewayUrl`). */
  gatewayUrl: string;
  fetchImpl?: typeof fetch;
  /** The guardian's GitHub App user access token, from GitHub's token file. */
  readToken?: () => Promise<string | null>;
  now?: () => number;
}

const GITHUB_API = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 5_000;
/** The repository lists wait on the installations, and the connections list
 *  waits on both, so a slow GitHub costs the names first: the line then says
 *  "picked repositories". */
const REPOSITORIES_TIMEOUT_MS = 2_000;
/** How long a count stands: the dashboard reads the connections every 30
 *  seconds, every half second while the count is unknown. */
const INSTALLATIONS_FRESH_MS = 15_000;
/** How long to wait before asking the gateway again after it did not answer. */
const APP_RETRY_MS = 60_000;
/** How many picked repositories an installation names; the card shows these
 *  and how many more. */
const REPOSITORIES_SHOWN = 3;
/** How long an installation's picked repositories stand. They change only when
 *  the guardian picks again on GitHub, and an installation GitHub marks
 *  updated is asked again at once. */
const REPOSITORIES_FRESH_MS = 5 * 60_000;

interface Installations {
  count: number;
  accounts: GithubAppInstallAccount[];
}

interface Picked {
  names: string[];
  count: number;
}

/**
 * Returns a reader of the install state. The install page is asked of the
 * gateway once and kept; the installations are asked of GitHub with the
 * connection's own token, and GitHub's answer is kept 15 seconds for one
 * token. Each installation on picked repositories also names the first few,
 * kept 5 minutes so the dashboard's reads do not ask GitHub again each time.
 * An unanswered read is not kept, so the next look asks again.
 */
export function githubAppInstall(
  options: GithubAppInstallOptions,
): (connected: boolean) => Promise<GithubAppInstall> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const readToken = options.readToken ?? readGithubAccessTokenFile;
  const now = options.now ?? Date.now;

  let url: string | null = null;
  let appAskedAt = -Infinity;
  async function installUrl(): Promise<string | null> {
    if (url || now() - appAskedAt < APP_RETRY_MS) return url;
    appAskedAt = now();
    try {
      const response = await fetchImpl(new URL("/v1/app", options.gatewayUrl), {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const body = (await response.json().catch(() => null)) as { installUrl?: unknown } | null;
      if (response.ok && typeof body?.installUrl === "string") url = body.installUrl;
    } catch {
      // Unanswered: no install button until the gateway answers.
    }
    return url;
  }

  function githubGet(
    path: string,
    token: string,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<Response> {
    return fetchImpl(`${GITHUB_API}${path}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  // An installation's picked repositories, kept by the token, the installation
  // and its last update on GitHub: GitHub lists only the repositories the
  // token's user reaches. An unanswered list is not kept.
  const picked = new Map<string, { at: number; names: Promise<Picked | null> }>();
  function pickedRepositories(token: string, id: number, key: string): Promise<Picked | null> {
    for (const [k, entry] of picked)
      if (now() - entry.at >= REPOSITORIES_FRESH_MS) picked.delete(k);
    const kept = picked.get(key);
    if (kept) return kept.names;
    // https://docs.github.com/en/rest/apps/installations#list-repositories-accessible-to-the-user-access-token
    const names = githubGet(
      `/user/installations/${id}/repositories?per_page=${REPOSITORIES_SHOWN}`,
      token,
      REPOSITORIES_TIMEOUT_MS,
    )
      .then(async (response) => {
        if (!response.ok) return null;
        const body = (await response.json()) as {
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
    token: string,
    installation: unknown,
  ): Promise<GithubAppInstallAccount> {
    const { id, account, repository_selection, updated_at } = (installation ?? {}) as {
      id?: unknown;
      account?: { login?: unknown } | null;
      repository_selection?: unknown;
      updated_at?: unknown;
    };
    const login = typeof account?.login === "string" ? account.login : "";
    if (repository_selection === "all")
      return { login, allRepositories: true, repositories: null, repositoryCount: null };
    const repositories =
      typeof id === "number"
        ? await pickedRepositories(token, id, `${token}:${id}:${String(updated_at)}`)
        : null;
    return {
      login,
      allRepositories: false,
      repositories: repositories?.names ?? null,
      repositoryCount: repositories?.count ?? null,
    };
  }

  let counted: { token: string; at: number; answer: Promise<Installations | null> } | null = null;
  async function installations(): Promise<Installations | null> {
    const token = await readToken().catch(() => null);
    if (!token) return null;
    if (counted?.token === token && now() - counted.at < INSTALLATIONS_FRESH_MS)
      return counted.answer;
    // A user access token of a GitHub App lists only that app's installations.
    // https://docs.github.com/en/rest/apps/installations#list-app-installations-accessible-to-the-user-access-token
    const answer = githubGet("/user/installations?per_page=100", token)
      .then(async (response) => {
        if (!response.ok) return null;
        const body = (await response.json()) as { total_count?: unknown; installations?: unknown };
        if (typeof body.total_count !== "number") return null;
        const listed = Array.isArray(body.installations) ? body.installations : [];
        return {
          count: body.total_count,
          accounts: await Promise.all(
            listed.map((installation) => installedOn(token, installation)),
          ),
        };
      })
      .catch(() => null);
    counted = { token, at: now(), answer };
    void answer.then((settled) => {
      if (settled === null && counted?.answer === answer) counted = null;
    });
    return answer;
  }

  return async (connected) => {
    const [link, installed] = await Promise.all([
      installUrl(),
      connected ? installations() : Promise.resolve(null),
    ]);
    return {
      url: link,
      installations: installed?.count ?? null,
      accounts: installed?.accounts ?? null,
    };
  };
}

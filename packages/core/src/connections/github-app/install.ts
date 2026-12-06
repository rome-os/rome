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
/** How long a count stands: the dashboard reads the connections every 30
 *  seconds, every half second while the count is unknown. */
const INSTALLATIONS_FRESH_MS = 15_000;
/** How long to wait before asking the gateway again after it did not answer. */
const APP_RETRY_MS = 60_000;

/**
 * Returns a reader of the install state. The install page is asked of the
 * gateway once and kept; the installations are asked of GitHub with the
 * connection's own token, and GitHub's answer is kept 15 seconds for one
 * token. An unanswered read is not kept, so the next look asks again.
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

  let counted: { token: string; at: number; count: Promise<number | null> } | null = null;
  async function installations(): Promise<number | null> {
    const token = await readToken().catch(() => null);
    if (!token) return null;
    if (counted?.token === token && now() - counted.at < INSTALLATIONS_FRESH_MS)
      return counted.count;
    // A user access token of a GitHub App lists only that app's installations.
    // https://docs.github.com/en/rest/apps/installations#list-app-installations-accessible-to-the-user-access-token
    const count = fetchImpl(`${GITHUB_API}/user/installations?per_page=1`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
      .then(async (response) => {
        if (!response.ok) return null;
        const body = (await response.json()) as { total_count?: unknown };
        return typeof body.total_count === "number" ? body.total_count : null;
      })
      .catch(() => null);
    counted = { token, at: now(), count };
    void count.then((answer) => {
      if (answer === null && counted?.count === count) counted = null;
    });
    return count;
  }

  return async (connected) => {
    const [link, count] = await Promise.all([
      installUrl(),
      connected ? installations() : Promise.resolve(null),
    ]);
    return { url: link, installations: count };
  };
}

import { Octokit } from "@octokit/rest";
import type { AppActionRuntimeDeps } from "@rome-os/app-runtime";

import type { ProxiedResponse } from "./composio.js";

/** Core's action that calls GitHub as the connected account and answers whatever
 *  GitHub said, a refusal included. */
export const GITHUB_CALL_ACTION = "system:call_github";

/** An Octokit whose every request core sends, so this app holds no token. */
export function githubOctokit(app: AppActionRuntimeDeps["appContext"]): Octokit {
  return new Octokit({
    request: {
      fetch: async (input: string, init: RequestInit): Promise<Response> => {
        const url = new URL(input);
        const result = await app.runAction(GITHUB_CALL_ACTION, {
          path: `${url.pathname}${url.search}`,
          host: url.host,
          method: init.method,
          headers: init.headers,
          ...(init.body != null ? { body: init.body } : {}),
        });
        if (result.status !== "ok") {
          throw new Error(result.status === "error" ? result.error : "GitHub did not answer.");
        }
        const { status, data, headers } = result.data as ProxiedResponse;
        // A Response takes no body with these statuses.
        const empty = status === 204 || status === 205 || status === 304;
        const text = typeof data === "string" ? data : JSON.stringify(data);
        return new Response(empty ? null : text, { status, headers });
      },
    },
  });
}

/** Core's own words when GitHub's connection stopped an Octokit call, or null
 *  when something else did. */
export function githubConnectionError(err: unknown): string | null {
  const cause = err instanceof Error ? err.cause : undefined;
  return cause instanceof Error && /^github_(not_connected|connection_)/.test(cause.message)
    ? cause.message
    : null;
}

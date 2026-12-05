// Events of a repository through Rome's GitHub App. The app's webhook reaches
// the GitHub gateway Worker on Rome Cloud, which passes a repository's events
// to the instances following it. Following needs no repository webhook, so no
// admin access: the guardian's user access token only has to reach the
// repository through an installation of the app. Contract: rome-cloud
// docs/github-gateway.md.

import { z } from "zod";
import type { ActionRegistry, ActionResult } from "../../apps/actions/types.js";
import { cloudBearer } from "../../instance/instance-identity.js";
import { readGithubAccessTokenFile } from "../oauth/provider-token-files.js";
import type { ConnectionRegistry } from "../registry.js";

export const GITHUB_APP_WATCH_ACTION = "core:github_app_watch";

/** How long one call to the gateway may take; it reads GitHub twice. */
const REQUEST_TIMEOUT_MS = 30_000;

const watchSchema = z
  .object({
    repo: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "repo must be 'owner/name'"),
    /** The relay mailbox address events go to, and the secret they are signed with,
     *  as for a repository webhook. Not needed to check or to stop. */
    depositUrl: z.string().url().optional(),
    depositSecret: z.string().min(32).optional(),
    /** Only check that the repository can be followed; record nothing. */
    dryRun: z.boolean().optional(),
    /** Stop receiving the repository's events. */
    stop: z.boolean().optional(),
  })
  .strict()
  .refine((value) => value.dryRun || value.stop || (value.depositUrl && value.depositSecret), {
    message: "depositUrl and depositSecret are required to follow a repository.",
  });

export interface GithubAppActionOptions {
  /** The GitHub gateway Worker's origin (`config.githubGatewayUrl`). */
  gatewayUrl: string;
  fetchImpl?: typeof fetch;
  /** The guardian's GitHub App user access token, from GitHub's token file. */
  readToken?: () => Promise<string | null>;
  bearer?: () => Promise<string | null>;
}

const NOT_CONNECTED: ActionResult = {
  status: "error",
  error:
    "github_app_not_connected: GitHub is not connected by repository. Use repository webhooks instead.",
};

/** What a refusal from the gateway means, in words an agent can act on. */
function refusal(repo: string, status: number, body: Record<string, unknown> | null): string {
  const code = typeof body?.error === "string" ? body.error : `http_${status}`;
  switch (code) {
    case "not_installed": {
      const installUrl = typeof body?.installUrl === "string" ? body.installUrl : null;
      return `github_app_not_installed: Rome's GitHub App is not installed on ${repo}, or this GitHub account can't read it. Ask the guardian to install the app on the repository's owner and pick ${repo}${installUrl ? ` at ${installUrl}` : ""}, then follow again.`;
    }
    case "bad_user_token":
      return "github_app_connection_broken: GitHub refused this Rome's GitHub token. Ask the guardian to reconnect GitHub (by repository) in Settings → Connections.";
    case "invalid_token":
      return "github_app_unavailable: Rome Cloud did not accept this Rome. Link it again in Settings.";
    default:
      return `github_app_unavailable: Rome's GitHub service answered ${status || "nothing"} (${code}). Try again later.`;
  }
}

export function registerGithubAppActions(
  actions: Pick<ActionRegistry, "register">,
  connections: Pick<ConnectionRegistry, "find">,
  options: GithubAppActionOptions,
): void {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const readToken = options.readToken ?? readGithubAccessTokenFile;
  const bearer = options.bearer ?? cloudBearer;
  actions.register({
    config: {
      name: GITHUB_APP_WATCH_ACTION,
      type: "system",
      description:
        "Receive, or stop receiving, a GitHub repository's events through Rome's GitHub App, without a repository webhook. Only when GitHub is connected by repository; github_app_not_connected means it is not, and repository webhooks apply. github_app_not_installed means the app is not installed on that repository: ask the guardian to install it there. The connector calls this when it follows a repository; agents normally use the connector's follow instead.",
      complexity: "simple",
      speed: "moderate",
      reliability: "high",
      sideEffects: "write",
    },
    inputSchema: z.toJSONSchema(watchSchema),
    async execute(args) {
      const parsed = watchSchema.safeParse(args);
      if (!parsed.success) return { status: "error", error: parsed.error.issues[0].message };
      const { repo, depositUrl, depositSecret, dryRun, stop } = parsed.data;
      const connected = connections
        .find("github_app")
        .some((connection) => connection.state() === "working");
      if (!connected) return NOT_CONNECTED;
      const userToken = await readToken();
      if (!userToken) return NOT_CONNECTED;
      const instanceToken = await bearer();
      if (!instanceToken)
        return {
          status: "error",
          error: "github_app_unavailable: This Rome is not linked to Rome Cloud.",
        };
      let response: Response;
      try {
        response = await fetchImpl(new URL("/v1/watch", options.gatewayUrl), {
          method: stop ? "DELETE" : "POST",
          headers: {
            Authorization: `Bearer ${instanceToken}`,
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
          },
          cache: "no-store",
          body: JSON.stringify(
            stop
              ? { repo }
              : dryRun
                ? { repo, userToken, dryRun: true }
                : { repo, depositUrl, depositSecret, userToken },
          ),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch {
        return { status: "error", error: refusal(repo, 0, null) };
      }
      const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      if (!response.ok) return { status: "error", error: refusal(repo, response.status, body) };
      return { status: "ok", data: body ?? {} };
    },
  });
}

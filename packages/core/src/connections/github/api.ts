import { Effect } from "effect";
import { callerOf, defineTool, toolData, toolError } from "../built-in-tool.js";
import { CredentialRejected, RenewalUnavailable } from "../errors.js";
import {
  exchange,
  type HttpCall,
  type HttpResponse,
  httpCallSchema,
  type NotSent,
} from "../http-call.js";
import { githubGateway, sharedFollows } from "../github-app/gateway.js";
import type { PostedEvents } from "../posted-events.js";
import type { NoAnswer, ServiceAdapter } from "../service-adapter.js";
import type { Credential } from "../types.js";
import { GITHUB_EVENTS, isOfTarget, keyOf, targetOf } from "./events.js";
import { followGithub, readGithubRequest } from "./follow.js";
import type { AskGithub } from "./webhooks.js";

// Under the 65 seconds a caller waits for a tool (CALL_TIMEOUT_MS).
const REQUEST_TIMEOUT_MS = 60_000;
// Under the 30 seconds a renewal has (ANSWER_LIMIT_MS).
const CONFIRM_TIMEOUT_MS = 10_000;
// A subscribe waits 30 seconds, and lists the webhooks before it changes one.
const WEBHOOK_TIMEOUT_MS = 10_000;

/** GitHub's API, and the token of the account that uses it. */
interface Api {
  address: string;
  token: string;
}

const apiOf = (address: string, credential: Credential): Api => ({
  address,
  token: credential.material.accessToken?.trim() ?? "",
});

/** Where a call goes, or why it may not: GitHub's token goes only to github.com
 *  and its subdomains. */
function endpointOf({ address }: Api, { path, host }: HttpCall): URL | string {
  if (!path.startsWith("/")) return `path must begin with "/"; got "${path}".`;
  const text = `${host === undefined ? address : `https://${host}`}${path}`;
  if (!URL.canParse(text)) return `"${text}" is not a valid URL.`;
  const url = new URL(text);
  // `host` has the port, and a login in the address would never be sent.
  const isGithub = url.host === "github.com" || url.host.endsWith(".github.com");
  return isGithub && !url.username && !url.password
    ? url
    : `"${host ?? address}" is not a GitHub host.`;
}

/** Whether GitHub refused the token itself. Its other 401s are about the
 *  endpoint, such as one that takes only an app's own JSON web token, and say
 *  nothing of the connection. */
const refusesToken = ({ status, data }: HttpResponse) =>
  status === 401 && (data as { message?: unknown } | null)?.message === "Bad credentials";

const rejected = ({ data }: HttpResponse) =>
  new CredentialRejected({ cause: new Error(JSON.stringify(data)) });

/** Sends `call` with the account's token. */
const send = (url: URL, call: HttpCall, { token }: Api, timeoutMs: number) =>
  exchange(url, call, {
    defaults: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "rome-connector",
    },
    timeoutMs,
  });

/** Asks GitHub whether it still takes a token that cannot be renewed. GitHub may
 *  refuse a good token for a moment, and only the guardian can replace this one. */
const confirm = Effect.fnUntraced(function* (address: string, credential: Credential) {
  const answer = yield* send(
    new URL("/user", address),
    { path: "/user", method: "GET" },
    apiOf(address, credential),
    CONFIRM_TIMEOUT_MS,
  ).pipe(
    Effect.mapError(
      (cause) => new RenewalUnavailable({ message: "GitHub could not be asked", cause }),
    ),
  );
  if (refusesToken(answer)) return yield* Effect.fail(rejected(answer));
  if (answer.status !== 200)
    return yield* Effect.fail(
      new RenewalUnavailable({ message: `GitHub answered ${answer.status}` }),
    );
  return credential;
});

/** An agent reads it when it searches for the actions of GitHub, or for the words of
 *  the refusal. `gh` and `git` run in a shell, where Rome adds nothing to their errors. */
const WHEN_REFUSED = [
  "When gh, git or this action gets one of these two refusals, do not retry.",
  'On the kind github_app, a repository not found (404, `Could not resolve to a Repository`) most likely does not have Rome\'s GitHub App installed: ask the guardian to add it in [Settings → Connections → GitHub](/settings/connections/github_app) → "Change repositories".',
  "`Resource not accessible by integration` (403) means that the app lacks a permission. system:read_connections says why under githubApp:",
  "(1) needsApproval names the repository's owner: the owner, or an owner of the organization, approves the new permissions at its approveAt page, so give the guardian that link.",
  "(2) The call acts on the guardian's own account, such as creating a gist, and accountPermissions lists that permission: ask the guardian to reconnect GitHub (by repository) in Settings → Connections.",
  "(3) Either is null: say that the permissions cannot be checked right now, not that the app lacks them.",
  "(4) Otherwise the app does not ask for that permission: say so.",
].join(" ");

const call = defineTool({
  name: "call",
  description: `Call GitHub's REST or GraphQL API as this account, for what gh and git cannot do. path is the endpoint, such as /user/repos. host defaults to api.github.com, and may be another GitHub host, such as uploads.github.com. Answers with GitHub's status, data and headers, also when GitHub refuses the call, so check the status. To act on or wait for what happens in a repository or an organization, find its event with system:search_event_catalog. ${WHEN_REFUSED}`,
  annotations: { readOnlyHint: false },
  // A webhook's body carries its signing secret, and headers may carry a token.
  rome: { secretArgs: ["body", "headers"] },
  input: httpCallSchema,
  run: Effect.fnUntraced(function* (api: Api, input) {
    if (!api.token) return toolError("The GitHub connection has no token. Reconnect GitHub.");
    const url = endpointOf(api, input);
    if (typeof url === "string") return toolError(`Refusing to proxy: ${url}`);
    // It would make the call as another account.
    if (Object.keys(input.headers ?? {}).some((name) => name.toLowerCase() === "authorization"))
      return toolError(
        "Refusing to proxy: a call may not carry an Authorization header. It runs as the connected GitHub account. Leave the header out.",
      );
    const answer = yield* send(url, input, api, REQUEST_TIMEOUT_MS).pipe(
      Effect.catchTag("NotSent", ({ message }) => Effect.succeed({ notSent: message })),
    );
    if ("notSent" in answer)
      return toolError(`The call was not sent to GitHub: ${answer.notSent}.`);
    if (refusesToken(answer)) return yield* Effect.fail(rejected(answer));
    return toolData(answer);
  }),
});

const tools = [call];

/** Calls GitHub about its webhooks. */
const askWith =
  (api: Api) =>
  (call: HttpCall): ReturnType<AskGithub<CredentialRejected | NoAnswer | NotSent>> =>
    send(new URL(call.path, api.address), call, api, WEBHOOK_TIMEOUT_MS).pipe(
      Effect.flatMap((answer) =>
        refusesToken(answer) ? Effect.fail(rejected(answer)) : Effect.succeed(answer),
      ),
    );

/** Both GitHub connections: the whole account, and by repository. Their tokens
 *  act for the same user. Only the second has a `gatewayUrl`, that of Rome's
 *  GitHub App. */
export const github = (
  access: Pick<ServiceAdapter, "requestAccess" | "renewAccess">,
  posted: PostedEvents,
  gatewayUrl?: string,
): ServiceAdapter => {
  const shared = sharedFollows();
  return {
    ...access,
    renewAccess: (address, credential) =>
      credential.expiresAt === "never" && !credential.material.refreshToken
        ? confirm(address, credential)
        : access.renewAccess(address, credential),
    tools: () => tools,
    events: () => GITHUB_EVENTS,
    isOf: isOfTarget,
    followWhileBroken: (connectionId) => posted.followWhileBroken(connectionId, readGithubRequest),
    createClient(address, credential, connectionId) {
      const api = apiOf(address, credential);
      return {
        callTool: callerOf(tools, api),
        followEvents: posted.follow(
          "github",
          connectionId,
          followGithub(
            askWith(api),
            () => posted.connectionsTo("github"),
            gatewayUrl
              ? shared(githubGateway(gatewayUrl, api.token), (repo) =>
                  posted
                    .wantedBeside("github_app", connectionId)
                    .some((source) => keyOf(targetOf(source)) === keyOf({ repo })),
                )
              : undefined,
          ),
        ),
        close: Effect.void,
      };
    },
  };
};

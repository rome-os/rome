import { Effect } from "effect";
import { callerOf, defineTool, toolData, toolError } from "../built-in-tool.js";
import { CredentialRejected, RenewalUnavailable } from "../errors.js";
import { exchange, type HttpCall, type HttpResponse, httpCallSchema } from "../http-call.js";
import { followNothing, type ServiceAdapter } from "../service-adapter.js";
import type { Credential } from "../types.js";

// Under the 65 seconds a caller waits for a tool (CALL_TIMEOUT_MS).
const REQUEST_TIMEOUT_MS = 60_000;
// Under the 30 seconds a renewal has (ANSWER_LIMIT_MS).
const CONFIRM_TIMEOUT_MS = 10_000;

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

const call = defineTool({
  name: "call",
  description:
    "Call GitHub's REST or GraphQL API as this account. path is the endpoint, such as /user/repos, and host defaults to api.github.com. Answers with GitHub's status, data and headers, also when GitHub refuses the call, so check the status.",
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

/** Both GitHub connections: the whole account, and by repository. Their tokens
 *  act for the same user. */
export const github = (
  access: Pick<ServiceAdapter, "requestAccess" | "renewAccess">,
): ServiceAdapter => ({
  ...access,
  renewAccess: (address, credential) =>
    credential.expiresAt === "never" && !credential.material.refreshToken
      ? confirm(address, credential)
      : access.renewAccess(address, credential),
  tools: () => tools,
  events: () => [],
  createClient: (address, credential) => ({
    callTool: callerOf(tools, apiOf(address, credential)),
    followEvents: followNothing,
    close: Effect.void,
  }),
});

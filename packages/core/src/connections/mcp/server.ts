// A remote MCP server, opened through the MCP SDK. The address may hold a key,
// so no error, log or trace made in this folder carries it: they name the host.

import {
  Client,
  extractWWWAuthenticateParams,
  type FetchLike,
  isJSONRPCErrorResponse,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { Data, Effect, type Scope } from "effect";
import { getBuildInfo } from "../../build-info.js";
import { withTracingSuppressed } from "../../telemetry.js";
import { neverSent } from "../http-call.js";
import type { ServiceTool } from "../service-adapter.js";

/** How long opening may take, and then how long reading the tools may take. */
const OPEN_LIMIT_MS = 60_000;
/** How long a tool may run. */
export const CALL_LIMIT_MS = 5 * 60_000;

export interface OpenServer {
  readonly client: Client;
  readonly transport: StreamableHTTPClientTransport;
}

export interface ServerContents {
  readonly tools: readonly ServiceTool[];
  /** The server's name for itself, which nobody checks. */
  readonly reportedName?: string;
}

/** The server answered 401, to a request with a token or without one. */
export class SignInAsked extends Data.TaggedError("SignInAsked")<{
  /** Where the server says how to sign in, when it says. */
  readonly resourceMetadataUrl?: URL;
  readonly scope?: string;
}> {}

class NotInTime extends Data.TaggedError("NotInTime") {}

/** The SDK's `fetch`. `ended` stops its requests. */
export const fetchUntil =
  (ended?: AbortSignal): FetchLike =>
  async (url, init) => {
    const signals = [init?.signal, ended].filter((signal) => signal != null);
    // A trace of the request would record its whole URL.
    const response = await withTracingSuppressed(() =>
      fetch(url, { ...init, signal: AbortSignal.any(signals) }),
    );
    // The web server replaces the global `Response`, which `fetch` does not
    // answer with, and the SDK reads an OAuth error from the global one only.
    return new Response(response.body, response);
  };

/** Opens the server at `address` until the scope closes, which ends every
 *  request on it. It fails with {@link SignInAsked} or with what went wrong,
 *  for {@link whyUnusable} to put into words. */
export const openServer = (
  address: string,
  token: string | undefined,
): Effect.Effect<OpenServer, unknown, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => ({
      client: new Client(
        { name: "Rome", version: getBuildInfo().version ?? "0.0.0" },
        { versionNegotiation: { mode: "auto" }, logger: {} },
      ),
      transport: new StreamableHTTPClientTransport(new URL(address), {
        fetch: fetchUntil(),
        authProvider: {
          token: async () => token,
          onUnauthorized: async ({ response }) => {
            const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(response);
            throw new SignInAsked({ resourceMetadataUrl, scope });
          },
        },
      }),
    })),
    ({ transport }) => Effect.promise(() => transport.close()),
  ).pipe(
    Effect.tap(({ client, transport }) =>
      Effect.tryPromise({ try: () => client.connect(transport), catch: (error) => error }).pipe(
        Effect.timeoutOrElse({
          duration: OPEN_LIMIT_MS,
          orElse: () => Effect.fail(new NotInTime()),
        }),
      ),
    ),
  );

/** The tools the server has now, whatever it said earlier about how long its
 *  list holds. */
export async function toolsOf(client: Client, signal: AbortSignal): Promise<ServiceTool[]> {
  const { tools } = await client.listTools(undefined, {
    cacheMode: "refresh",
    timeout: OPEN_LIMIT_MS,
    signal,
  });
  return tools.map(({ name, title, description, inputSchema, outputSchema, annotations }) => ({
    name,
    ...((title ?? annotations?.title) ? { title: title ?? annotations?.title } : {}),
    ...(description === undefined ? {} : { description }),
    inputSchema,
    ...(outputSchema ? { outputSchema } : {}),
    ...(annotations?.readOnlyHint === undefined
      ? {}
      : { annotations: { readOnlyHint: annotations.readOnlyHint } }),
    rome: { timeoutMs: CALL_LIMIT_MS },
  }));
}

/** Opens the server once to see what it has. It fails as {@link openServer} does. */
export const readServer = (
  address: string,
  token: string | undefined,
): Effect.Effect<ServerContents, unknown> =>
  Effect.scoped(
    Effect.gen(function* () {
      const { client } = yield* openServer(address, token);
      const tools = yield* Effect.tryPromise({
        try: (signal) => toolsOf(client, signal),
        catch: (error) => error,
      });
      const { title, name } = client.getServerVersion() ?? {};
      const reportedName = title?.trim() || name?.trim();
      return { tools, ...(reportedName ? { reportedName } : {}) };
    }),
  );

/** The message of the JSON-RPC error the server answered with, whatever the
 *  HTTP status it came with, or null when it gave no such answer. */
export function rpcErrorOf(error: unknown): string | null {
  if (error instanceof ProtocolError) return error.message;
  const text = error instanceof SdkHttpError ? error.data.text : undefined;
  if (typeof text !== "string") return null;
  try {
    // Its id is null when the server could not read the request's.
    const answer: unknown = { ...JSON.parse(text), id: 0 };
    return isJSONRPCErrorResponse(answer) ? answer.error.message : null;
  } catch {
    return null;
  }
}

/** Why Rome cannot connect the service at `host`, and what the person who gave its
 *  URL can do about it. */
export function whyNotConnected(host: string, error: unknown): string {
  if (neverSent(error))
    return `Rome could not reach ${host}. Check the URL for a typo, or try again later.`;
  const status = error instanceof SdkHttpError ? (error.status ?? 0) : 0;
  // `fetch` throws a TypeError when the line is cut after the request went out.
  if (status >= 500 || status === 429 || isTimeout(error) || error instanceof TypeError)
    return `${host} is not answering properly right now. Try again later.`;
  const said = rpcErrorOf(error);
  const answered = said ? ` It answered "${said}".` : "";
  if (status === 403)
    return `${host} refused access.${answered} Check that your account or key may use it.`;
  if (said) return `${host} did not let Rome connect.${answered}`;
  return `${host} answered, but Rome found no service to connect at this URL. Copy the whole URL from the service's help page. It often ends in /mcp.`;
}

const isTimeout = (error: unknown) =>
  error instanceof NotInTime ||
  (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout);

/** What went wrong with a server, as the end of a sentence. */
export function whyUnusable(error: unknown): string {
  const unsent = neverSent(error);
  if (unsent) return unsent;
  const said = rpcErrorOf(error);
  if (said) return `it answered "${said}"`;
  if (error instanceof SdkHttpError) return `it answered HTTP ${error.status}`;
  if (isTimeout(error)) return "it did not answer in time";
  return "it did not answer as an MCP server does";
}

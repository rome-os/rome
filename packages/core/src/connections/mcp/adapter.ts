// The adapter of a remote MCP server. What keeps its name, its account and its
// tools gives `requestAccess` and `tools`.

import {
  InsufficientScopeError,
  isInputRequiredResult,
  ProtocolError,
  SdkHttpError,
} from "@modelcontextprotocol/client";
import { Data, Deferred, Duration, Effect, Exit, Fiber, RcRef, Scope } from "effect";
import { toolError } from "../built-in-tool.js";
import { CredentialRejected } from "../errors.js";
import { neverSent } from "../http-call.js";
import {
  followNothing,
  NoAnswer,
  type ServiceAdapter,
  type ServiceClient,
  type ToolResult,
} from "../service-adapter.js";
import type { Credential } from "../types.js";
import { renewAccess, tokenOf } from "./credential.js";
import {
  CALL_LIMIT_MS,
  type OpenServer,
  openServer,
  rpcErrorOf,
  SignInAsked,
  toolsOf,
  whyUnusable,
} from "./server.js";

export const remoteMcp = (
  its: Pick<ServiceAdapter, "requestAccess" | "tools">,
): ServiceAdapter => ({
  ...its,
  renewAccess,
  events: () => [],
  createClient: (address, credential, connectionId) =>
    makeClient(address, credential, () => its.tools(connectionId)),
});

/** A request that came to nothing. */
class Failed extends Data.TaggedError("Failed")<{
  readonly error: unknown;
  /** The server may have run the request. */
  readonly sent: boolean;
  /** The server no longer knew the session, so it did not run the request. */
  readonly forgotten?: boolean;
}> {}

/** Whether the client is still good. Another HTTP error may mean that the server
 *  forgot the session, even when it comes with an answer. */
const staysOpen = (error: unknown) =>
  error instanceof InsufficientScopeError || error instanceof ProtocolError;

function makeClient(
  address: string,
  credential: Credential,
  tools: () => ReturnType<ServiceAdapter["tools"]>,
): ServiceClient {
  const { host } = new URL(address);
  const closed = Deferred.makeUnsafe<never, Failed>();
  const isClosed = () => Deferred.isDoneUnsafe(closed);
  const ended = (sent: boolean) => new Failed({ error: new Error("Rome closed it"), sent });
  // One client for every request, made at the first. `drop` lets go of it: the
  // next request makes another, and the old one closes after its last request.
  // Only `drop` ends a client, so the scope here never needs closing.
  const server = Effect.runSync(
    RcRef.make({
      acquire: openServer(address, tokenOf(credential)).pipe(
        Effect.mapError((error) => new Failed({ error, sent: false })),
      ),
      idleTimeToLive: Duration.infinity,
    }).pipe(Scope.provide(Scope.makeUnsafe())),
  );
  const drop = RcRef.invalidate(server);

  /** Runs `ask` on the client. A read ends when the caller stops waiting or this
   *  `ServiceClient` closes. Anything else may change something, so once sent it goes on
   *  to its end, on a fiber of its own that holds the client open. */
  const request = <A>(
    ask: (server: OpenServer, signal: AbortSignal) => Promise<A>,
    reads: boolean,
  ): Effect.Effect<A, Failed> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (isClosed()) return yield* Effect.fail(ended(false));
        const holding = Scope.makeUnsafe();
        const letGo = Scope.close(holding, Exit.void).pipe(
          // A `ServiceClient` closed while the client was still opening had none to drop.
          Effect.andThen(Effect.suspend(() => (isClosed() ? drop : Effect.void))),
        );
        const open = yield* restore(RcRef.get(server)).pipe(
          Scope.provide(holding),
          Effect.filterOrFail(
            () => !isClosed(),
            () => ended(false),
          ),
          Effect.onError(() => letGo),
        );
        const sent = yield* Effect.tryPromise({
          try: (signal) => ask(open, signal),
          catch: (error) => {
            const forgotten =
              error instanceof SdkHttpError &&
              error.status === 404 &&
              open.transport.sessionId !== undefined;
            return new Failed({ error, forgotten, sent: !forgotten && !neverSent(error) });
          },
        }).pipe(
          Effect.tapError(({ error }) => (staysOpen(error) ? Effect.void : drop)),
          Effect.ensuring(letGo),
          // At once: an interrupt before the fiber starts would skip `letGo`.
          Effect.forkDetach({ startImmediately: true }),
        );
        return yield* reads
          ? restore(Effect.raceFirst(Fiber.join(sent), Deferred.await(closed))).pipe(
              Effect.ensuring(Fiber.interrupt(sent)),
            )
          : restore(Fiber.join(sent));
      }),
    ).pipe(Effect.retry({ times: 1, while: ({ forgotten }) => forgotten === true }));

  const refused = () =>
    new CredentialRejected({ cause: new Error(`${host} refused the sign-in (HTTP 401)`) });
  const noAnswer = (error: unknown) =>
    new NoAnswer({ cause: new Error(`${host}: ${whyUnusable(error)}`) });

  return {
    callTool(name, args) {
      const tool = tools().find((each) => each.name === name);
      return request(
        ({ client }, signal) =>
          client.callTool(
            { name, arguments: args },
            {
              signal,
              timeout: CALL_LIMIT_MS,
              allowInputRequired: true,
              // Which arguments also go into headers. Without an output schema: a
              // result that breaks it is still the result of a call that ran.
              toolDefinition: { name, inputSchema: { ...tool?.inputSchema, type: "object" } },
            },
          ),
        tool?.annotations?.readOnlyHint === true,
      ).pipe(
        Effect.map(
          (result): ToolResult =>
            isInputRequiredResult(result)
              ? toolError(
                  `${host} asked for more input during the call, which Rome does not support.`,
                )
              : result,
        ),
        Effect.catch(
          ({ error, sent }): Effect.Effect<ToolResult, CredentialRejected | NoAnswer> => {
            if (error instanceof SignInAsked) return Effect.fail(refused());
            if (error instanceof InsufficientScopeError)
              return Effect.succeed(
                toolError(
                  `This sign-in to ${host} lacks a permission${error.requiredScope ? ` ("${error.requiredScope}")` : ""}, so the tool did not run. Reconnect the account in Settings → Connections to give it.`,
                ),
              );
            if (!sent)
              return Effect.succeed(
                toolError(
                  `${host} could not be reached, so the tool did not run: ${whyUnusable(error)}`,
                ),
              );
            const said = rpcErrorOf(error);
            return said === null ? Effect.fail(noAnswer(error)) : Effect.succeed(toolError(said));
          },
        ),
      );
    },
    listTools: () =>
      request(({ client }, signal) => toolsOf(client, signal), true).pipe(
        Effect.mapError(({ error }) =>
          error instanceof SignInAsked ? refused() : noAnswer(error),
        ),
      ),
    followEvents: followNothing,
    close: Deferred.fail(closed, ended(true)).pipe(Effect.andThen(drop)),
  };
}

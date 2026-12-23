// Signing in to a remote MCP server: none, a sign-in page, or a key.
// Design of the sign-in page: OAuth with PKCE, all of it from the MCP SDK.

import {
  auth,
  discoverOAuthServerInfo,
  type OAuthClientInformationMixed,
  type OAuthClientProvider,
  type OAuthServerInfo,
  type OAuthTokens,
  RegistrationRejectedError,
} from "@modelcontextprotocol/client";
import { Effect } from "effect";
import type { ServiceTool } from "../service.js";
import { askUntil } from "../setup/ask-until.js";
import type { SetupContext, SetupInteraction } from "../setup/types.js";
import type { Credential } from "../types.js";
import { keyCredential, oauthCredential } from "./credential.js";
import { fetchUntil, readServer, type ServerContents, SignInAsked, whyUnusable } from "./server.js";

/** What signing in to a server gives. Knows no name, account or stored data. */
export interface SignedIn {
  credential: Credential;
  tools: readonly ServiceTool[];
  /** The server's name for itself. Nobody checks it, so it only fills in a form. */
  reportedName?: string;
  /** The person signed in on the server's page, so with an account they know of. */
  onPage?: boolean;
}

export interface SignInTarget {
  /** The server's full URL. */
  address: string;
  /** Rome's page that the sign-in page sends the person back to. */
  returnTo: string;
}

const SIGN_IN_LIMIT_MS = 60_000;

/** One sign-in at an authorization server, as the SDK's `auth` keeps it from the
 *  page it sends the person to until the tokens. */
class PageSignIn implements OAuthClientProvider {
  readonly redirectUrl: string;
  readonly sdkLogger = {};
  readonly #state = crypto.randomUUID();
  page?: URL;
  client?: OAuthClientInformationMixed;
  issued?: OAuthTokens;
  resource?: string;
  #verifier = "";

  constructor(
    returnTo: string,
    private readonly server: OAuthServerInfo,
  ) {
    this.redirectUrl = returnTo;
  }

  get clientMetadata() {
    return { client_name: "Rome", redirect_uris: [this.redirectUrl] };
  }
  state = () => this.#state;
  discoveryState = () => this.server;
  clientInformation = () => this.client;
  saveClientInformation = (client: OAuthClientInformationMixed) => {
    this.client = client;
  };
  tokens = () => this.issued;
  saveTokens = (tokens: OAuthTokens) => {
    this.issued = tokens;
  };
  codeVerifier = () => this.#verifier;
  saveCodeVerifier = (verifier: string) => {
    this.#verifier = verifier;
  };
  saveResourceUrl = (resource: string) => {
    this.resource = resource;
  };
  redirectToAuthorization = (page: URL) => {
    this.page = page;
  };
}

/** Signs in to the server the way it asks for, and reads its tools. It fails
 *  with a message the person reads. */
export const signIn = (
  { address, returnTo }: SignInTarget,
  interact: SetupInteraction,
  ctx: Pick<SetupContext, "step">,
): Effect.Effect<SignedIn, Error> => {
  const { host } = new URL(address);
  const unusable = (error: unknown) =>
    new Error(`${host} cannot be used as an MCP server: ${whyUnusable(error)}`);
  const read = (token?: string) => ctx.step("mcp-read", readServer(address, token));

  /** Null where Rome cannot register itself. */
  const byPage = Effect.fnUntraced(function* ({ resourceMetadataUrl, scope }: SignInAsked) {
    const failed = new Error(`The sign-in at ${host} could not be completed`);
    /** One leg of the sign-in: to the page, then from its code to the tokens. */
    const leg = (signIn: PageSignIn, returned: { authorizationCode?: string; iss?: string } = {}) =>
      ctx.step(
        "mcp-sign-in",
        Effect.tryPromise({
          try: (signal) =>
            auth(signIn, {
              serverUrl: address,
              scope,
              resourceMetadataUrl,
              fetchFn: fetchUntil(signal),
              ...returned,
            }),
          catch: (error) => (error instanceof RegistrationRejectedError ? error : failed),
        }).pipe(
          Effect.timeoutOrElse({
            duration: SIGN_IN_LIMIT_MS,
            orElse: () => Effect.fail(failed),
          }),
        ),
      );

    // A server that describes no sign-in, or describes it wrongly, may still take a key.
    const server = yield* ctx.step(
      "mcp-discover",
      Effect.tryPromise((signal) =>
        discoverOAuthServerInfo(address, { resourceMetadataUrl, fetchFn: fetchUntil(signal) }),
      ).pipe(
        Effect.timeout(SIGN_IN_LIMIT_MS),
        Effect.orElseSucceed(() => null),
      ),
    );
    const metadata = server?.authorizationServerMetadata;
    if (!server || !metadata?.registration_endpoint) return null;

    const page = new PageSignIn(returnTo, server);
    const registered = yield* leg(page).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        error instanceof RegistrationRejectedError ? Effect.succeed(false) : Effect.fail(error),
      ),
    );
    if (!registered) return null;
    if (!page.page) return yield* Effect.fail(failed);

    const { code, iss, error } = yield* interact.redirect(page.page.href);
    if (error === "access_denied")
      return yield* Effect.fail(new Error(`The sign-in at ${host} was declined`));
    if (error || !code) return yield* Effect.fail(failed);
    yield* leg(page, { authorizationCode: code, iss });
    const { issued, client, resource } = page;
    if (!issued || !client) return yield* Effect.fail(failed);

    const contents = yield* read(issued.access_token).pipe(
      Effect.mapError((cause) =>
        cause instanceof SignInAsked
          ? new Error(`${host} refused the sign-in it had just given`)
          : unusable(cause),
      ),
    );
    const credential = yield* oauthCredential(issued, {
      issuer: metadata.issuer,
      client,
      resource,
    });
    return { credential, ...contents, onPage: true };
  });

  const byKey = askUntil(
    interact,
    {
      instructions: `${host} asks for a key. Create one in your account there, then paste it here.`,
      instructionsNeeded: true,
      fields: [{ name: "key", label: "Key", secret: true }],
    },
    ({ key = "" }) =>
      read(key.trim()).pipe(
        Effect.map((contents) => ({ credential: keyCredential(key.trim()), ...contents })),
        Effect.mapError((error) =>
          error instanceof SignInAsked ? new Error(`${host} refused this key`) : unusable(error),
        ),
      ),
  );

  return read().pipe(
    Effect.map(
      (contents: ServerContents): SignedIn => ({
        credential: keyCredential(),
        ...contents,
      }),
    ),
    Effect.catch((error) =>
      error instanceof SignInAsked
        ? Effect.flatMap(byPage(error), (signedIn) =>
            signedIn ? Effect.succeed<SignedIn>(signedIn) : byKey,
          )
        : Effect.fail(unusable(error)),
    ),
  );
};

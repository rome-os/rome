// Signing in to a remote MCP server: none, a sign-in page, or a key. At a server
// that works without a sign-in and also offers one, the guardian chooses.
// Design of the sign-in page: OAuth with PKCE, all of it from the MCP SDK.

import {
  auth,
  checkResourceAllowed,
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
  discoverOAuthServerInfo,
  type FetchLike,
  type OAuthClientInformationMixed,
  type OAuthClientProvider,
  type OAuthServerInfo,
  type OAuthTokens,
  RegistrationRejectedError,
} from "@modelcontextprotocol/client";
import { Effect } from "effect";
import type { ServiceTool } from "../service-adapter.js";
import { askUntil } from "../setup/ask-until.js";
import type { SetupContext, SetupInteraction } from "../setup/types.js";
import type { Credential } from "../types.js";
import { keyCredential, oauthCredential } from "./credential.js";
import { fetchUntil, readServer, SignInAsked, whyNotConnected } from "./server.js";

/** What signing in to a server gives. Knows no name, account or stored data. */
export interface SignedIn {
  credential: Credential;
  tools: readonly ServiceTool[];
  /** The server works without a sign-in and said that it offers none. */
  open?: true;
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
    return {
      client_name: "Rome",
      redirect_uris: [this.redirectUrl],
      // The SDK asks for `offline_access`, without which some servers give no
      // refresh token, only when `refresh_token` is named here.
      grant_types: ["authorization_code", "refresh_token"],
    };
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
  ctx: Pick<SetupContext, "step" | "renewing"> & {
    /** The server refused what Rome had for this address. */
    refused?: boolean;
    /** Another account than the one Rome has there. */
    adding?: boolean;
  },
): Effect.Effect<SignedIn, Error> => {
  const { host } = new URL(address);
  const unusable = (error: unknown) => new Error(whyNotConnected(host, error));
  const read = (token?: string) => ctx.step("mcp-read", readServer(address, token));

  /** One look at what the server or its authorization server says of a sign-in. */
  const discover = <A>(ask: (fetchFn: FetchLike) => Promise<A>) =>
    ctx.step(
      "mcp-discover",
      Effect.tryPromise((signal) => ask(fetchUntil(signal))).pipe(Effect.timeout(SIGN_IN_LIMIT_MS)),
    );

  /** Whether nobody answered what the server offers. */
  let offerUnknown = false;

  /** As {@link discover}, or null when there is nothing Rome can use. A reconnect
   *  fails when that is only because nobody answered: going on would replace the
   *  sign-in it renews with none. So does adding an account, which needs a sign-in. */
  const discoverOffer = <A>(ask: (fetchFn: FetchLike) => Promise<A>) =>
    Effect.suspend(() => {
      let unanswered = 0;
      return discover((fetchFn) =>
        ask(async (url, init) => {
          unanswered++;
          const response = await fetchFn(url, init);
          if (response.status < 500 && response.status !== 429) unanswered--;
          return response;
        }),
      ).pipe(
        Effect.orElseSucceed(() => null),
        Effect.tap((found) =>
          Effect.sync(() => {
            if (!found && unanswered > 0) offerUnknown = true;
          }),
        ),
        Effect.flatMap((found) =>
          !found && unanswered > 0 && (ctx.renewing || ctx.adding)
            ? Effect.fail(
                new Error(`The sign-in at ${host} cannot be reached now. Try again later.`),
              )
            : Effect.succeed(found ?? null),
        ),
      );
    });

  /** The sign-in that a server which works without one also offers, or null. */
  const offered = Effect.gen(function* () {
    const resourceMetadata = yield* discoverOffer((fetchFn) =>
      discoverOAuthProtectedResourceMetadata(address, undefined, fetchFn),
    );
    const authorizationServerUrl = resourceMetadata?.authorization_servers?.[0];
    // One host can hold several servers, and its metadata can be another's.
    if (
      !authorizationServerUrl ||
      !checkResourceAllowed({
        requestedResource: address,
        configuredResource: resourceMetadata.resource,
      })
    )
      return null;
    const authorizationServerMetadata = yield* discoverOffer((fetchFn) =>
      discoverAuthorizationServerMetadata(authorizationServerUrl, { fetchFn }),
    );
    return authorizationServerMetadata?.registration_endpoint
      ? { authorizationServerUrl, authorizationServerMetadata, resourceMetadata }
      : null;
  });

  /** Null where Rome cannot register itself. */
  const byPage = Effect.fnUntraced(function* (
    server: OAuthServerInfo | null,
    { resourceMetadataUrl, scope }: Partial<SignInAsked> = {},
  ) {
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
    return { credential, ...contents };
  });

  const byKey = askUntil(
    interact,
    {
      instructions: `${host} asks for a key, which it may call an API key or an access token. Look for it in the settings of your account there, or on the page that gave you the URL.`,
      instructionsNeeded: true,
      fields: [{ name: "key", label: "Key", secret: true }],
    },
    (answers) => {
      // Help pages show a key as the header it goes in.
      const key = (answers.key ?? "").trim().replace(/^bearer\s+/i, "");
      return read(key).pipe(
        Effect.map((contents) => ({ credential: keyCredential(key), ...contents })),
        Effect.mapError((error) =>
          error instanceof SignInAsked
            ? new Error(`${host} refused this key. Copy the whole key and paste it again.`)
            : unusable(error),
        ),
      );
    },
  );

  const wantsSignIn = interact
    .prompt({
      id: "added_service_sign_in",
      instructions:
        "This service also works without a sign-in. Sign in to use what is in your own account there.",
      instructionsNeeded: true,
      fields: [
        {
          name: "sign_in",
          label: "Sign-in",
          secret: false,
          options: [
            { value: "yes", label: "Sign in" },
            { value: "no", label: "Use without a sign-in" },
          ],
          value: "yes",
        },
      ],
    })
    .pipe(Effect.map((answers) => answers.sign_in !== "no"));

  return Effect.gen(function* () {
    const open = yield* read().pipe(
      Effect.catch((error) =>
        error instanceof SignInAsked ? Effect.succeed(error) : Effect.fail(unusable(error)),
      ),
    );
    if (open instanceof SignInAsked) {
      const { resourceMetadataUrl } = open;
      // A server that describes no sign-in, or describes it wrongly, may still take a key.
      const server = yield* discover((fetchFn) =>
        discoverOAuthServerInfo(address, { resourceMetadataUrl, fetchFn }),
      ).pipe(Effect.orElseSucceed(() => null));
      return (yield* byPage(server, open)) ?? (yield* byKey);
    }
    const server = yield* offered;
    if (!server && ctx.adding)
      return yield* Effect.fail(
        new Error(`${host} works without a sign-in, so it has no other account to add.`),
      );
    // Going without a sign-in is no choice where that is what the server refused.
    if (!server)
      return {
        credential: keyCredential(),
        ...open,
        ...(offerUnknown ? {} : { open: true as const }),
      };
    if (!(ctx.refused || ctx.adding || (yield* wantsSignIn)))
      return { credential: keyCredential(), ...open };
    // No key here, as the server never asked for one.
    return (
      (yield* byPage(server)) ??
      (yield* Effect.fail(new Error(`${host} did not let Rome sign in. Try again later.`)))
    );
  });
};

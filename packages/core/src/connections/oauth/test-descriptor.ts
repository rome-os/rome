import type { ConnectionDescriptor } from "../types.js";
import { makeOAuthProviderDescriptor } from "./descriptor.js";
import type { OAuthProvider } from "./oauth-providers.js";
import { NO_POSTED_EVENTS } from "../../test/no-posted-events.js";

const notHere = () => Promise.reject(new Error("this test connects by giving a grant"));

/** The provider's kind for a test that never runs its setup. */
export const oauthDescriptor = (provider: OAuthProvider): ConnectionDescriptor =>
  makeOAuthProviderDescriptor(
    provider,
    { beginRedirect: notHere, redeem: notHere },
    NO_POSTED_EVENTS,
  );

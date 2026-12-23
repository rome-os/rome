// The services whose accounts have tools, each with what the contract tests
// need to know of it. A service that moves here adds its own entry.

import { discordAppCase } from "../kinds/discord-app/test-case.js";
import { shopifyCase } from "../shopify/test-case.js";
import type { Credential, ConnectionDescriptor, ProfileRecord } from "../types.js";

export interface ServiceCase {
  descriptor(): ConnectionDescriptor;
  /** One of two accounts of the service. */
  account(which: "first" | "second"): {
    credential: Credential;
    profile: ProfileRecord;
    accountId: string;
    /** As a person reads it. */
    name: string;
  };
  /** The prefix of the second account, once the first has the service's name. */
  secondPrefix: string;
  /** A call that changes something and needs no approval. */
  call: { tool: string; args: Record<string, unknown> };
  answers(): Response;
  refusesSignIn(): Response;
  /** Whether the service took this request as one from the account. */
  isFrom(request: { url: URL; headers: Headers }, which: "first" | "second"): boolean;
}

export const SERVICE_CASES: readonly ServiceCase[] = [shopifyCase, discordAppCase];

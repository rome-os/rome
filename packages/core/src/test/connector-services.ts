// The services whose accounts have tools, each with what the contract tests
// need to know of it. A service that moves here adds its own entry.

import { GITHUB_CASES } from "../connections/github/test-case.js";
import { gmailCase } from "../connections/gmail/test-case.js";
import { discordAppCase } from "../connections/kinds/discord-app/test-case.js";
import { feishuCase } from "../connections/kinds/feishu/test-case.js";
import { slackCase } from "../connections/kinds/slack-app/test-case.js";
import { notionCase } from "../connections/notion/test-case.js";
import { outlookCase } from "../connections/outlook/test-case.js";
import { shopifyCase } from "../connections/shopify/test-case.js";
import type { Credential, ConnectionDescriptor, ProfileRecord } from "../connections/types.js";

interface SampleCall {
  tool: string;
  args: Record<string, unknown>;
}

export interface ServiceCase {
  descriptor(): ConnectionDescriptor;
  /** One of two accounts of the service. */
  account(which: "first" | "second"): {
    credential: Credential;
    profile: ProfileRecord;
    /** As a person reads it. A call names it so. */
    name: string;
  };
  /** The service's id, which leads the name of each of its tools: `shopify`. */
  id: string;
  /** A call that needs no approval. It changes something, unless the service
   *  has only `readOnly` ones without approval. */
  call: SampleCall & { readOnly?: true };
  /** A call that needs the guardian's approval, for a service that has one. */
  approved?: SampleCall & {
    /** The same call with arguments its schema refuses. */
    invalid: Record<string, unknown>;
  };
  /** What an agent is told to use when it is not connected. */
  connectWith: "connect_service" | "settings";
  /** Calls a routine may have saved under the names from before accounts had
   *  tools, each with what it is now. */
  old?: readonly {
    saved: { name: string; args: Record<string, unknown> };
    now: SampleCall & { account?: string };
  }[];
  answers(): Response;
  refusesSignIn(): Response;
  /** Whether the service took this request as one from the account. */
  isFrom(request: { url: URL; headers: Headers }, which: "first" | "second"): boolean;
}

export const SERVICE_CASES: readonly ServiceCase[] = [
  gmailCase,
  outlookCase,
  shopifyCase,
  discordAppCase,
  feishuCase,
  notionCase,
  slackCase,
  ...GITHUB_CASES,
];

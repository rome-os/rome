// The adapter layer: what turns an outside service into the one form Rome uses,
// the same for a built-in service and a remote MCP server. Everything above this
// file knows a service by its adapter alone.

import { Data, type Effect } from "effect";
import type { CredentialRejected, NotTakenBack, RenewalUnavailable } from "./errors.js";
import type { MailWatcher } from "./mail-watch.js";
import type { Puller } from "./pull.js";
import type { SetupFn } from "./setup/types.js";
import type { Credential, OperationDescriptor } from "./types.js";

/** The adapter of one service. An address says where the service is, such as
 *  `https://api.github.com` or `https://acme.myshopify.com`, and a credential is
 *  the access Rome has there. It knows no account and keeps nothing. */
export interface ServiceAdapter {
  /** Asks the service for access, through forms, views and pages where the
   *  person has a part in it. Making the connection is left to the layer above. */
  requestAccess: SetupFn;
  /** A new credential without the person. */
  renewAccess(
    address: string,
    credential: Credential,
  ): Effect.Effect<Credential, CredentialRejected | RenewalUnavailable>;
  /** Has the service end the access. Absent where Rome cannot. */
  revokeAccess?(address: string, credential: Credential): Effect.Effect<void, NotTakenBack>;
  /** What a connection can do, known also while it needs a new sign-in. */
  tools(): readonly ServiceTool[];
  /** Whether Rome may read the mail for its own copy, known also while it needs
   *  a new sign-in. Goes with `ServiceClient.pull`. */
  readonly pulls?: { granted(scopes: readonly unknown[]): boolean };
  /** What can happen at the service. */
  readonly events: readonly ServiceEventType[];
  /** A client that uses `credential` until it is closed. */
  createClient(address: string, credential: Credential): ServiceClient;
}

/** Calls the service for one connection. A renewed credential takes another. */
export interface ServiceClient {
  callTool(
    name: string,
    args: Record<string, unknown>,
  ): Effect.Effect<ToolResult, CredentialRejected | NoAnswer>;
  /** Reads the mail for Rome's own copy. Only Gmail and Outlook have it, and
   *  milestone 3 replaces it with events. */
  readonly pull?: Puller;
  /** Has the service announce new mail, and reads what is new. Goes with `pull`. */
  readonly watch?: MailWatcher;
  /** Reads what the connection can do now. Only a service that changes its
   *  tools by itself has it: `ServiceAdapter.tools()` then answers the list last read. */
  listTools?(): Effect.Effect<readonly ServiceTool[], CredentialRejected | NoAnswer>;
  readonly close: Effect.Effect<void>;
}

/** The request left Rome and nothing came back: it may have been carried out.
 *  A call that never left is a {@link ToolResult} with `isError`. */
export class NoAnswer extends Data.TaggedError("NoAnswer")<{
  readonly cause?: unknown;
}> {}

/** MCP's `Tool`, and what only Rome reads. */
export interface ServiceTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean };
  /** A remote server gives none of it. Rome sets only `timeoutMs` there. */
  rome?: {
    permission?: { granted(scopes: readonly unknown[]): boolean; detail?: string };
    /** Present, each call needs the person's approval of its exact arguments. */
    approval?: {
      untouched: string;
      card(
        args: Record<string, unknown>,
        account: string,
      ): { title: string; summary: string; fields?: { label: string; value: string }[] };
    };
    /** Arguments no execution record keeps. */
    secretArgs?: readonly string[];
    timeoutMs?: number;
    /** Present, an app may call it (App SDK). */
    appAccess?: OperationDescriptor["appAccess"];
  };
}

/** MCP's `CallToolResult`. */
export interface ToolResult {
  content: readonly ({ type: "text"; text: string } | { type: string; [field: string]: unknown })[];
  structuredContent?: unknown;
  isError?: boolean;
}

/** An event as MCP's events extension lists it. */
export interface ServiceEventType {
  name: string;
  description: string;
}

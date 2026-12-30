// The adapter layer: what turns an outside service into the one form Rome uses,
// the same for a built-in service and a remote MCP server. Everything above this
// file knows a service by its adapter alone.

import { Data, Effect } from "effect";
import type { CredentialRejected, NotTakenBack, RenewalUnavailable } from "./errors.js";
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
  /** What a connection can do, known also while it needs a new sign-in. The
   *  connections of one service differ only where the service gives its tools itself. */
  tools(connectionId: string): readonly ServiceTool[];
  /** Whether Rome may read the mail, known also while it needs
   *  a new sign-in. Goes with `ServiceClient.pull`. */
  readonly pulls?: { granted(scopes: readonly unknown[]): boolean };
  /** What can happen at the service. */
  events(): readonly ServiceEventType[];
  /** Whether an event with this `data` comes from the part of the account that `args` names,
   *  such as from that repository. Absent where the events take no arguments. */
  isOf?(data: Readonly<Record<string, unknown>>, args: EventSource["args"]): boolean;
  /** A client that uses `credential` until it is closed. `connectionId` tells the
   *  connections of one service apart where the service itself has to, such as in
   *  the URL it posts events to. */
  createClient(address: string, credential: Credential, connectionId: string): ServiceClient;
  /** `ServiceClient.followEvents` while the connection has no client, as when it needs a new
   *  sign-in: it takes what the service sends by itself, and asks the service nothing. Absent
   *  where nothing comes without a sign-in, as for a service that Rome polls. */
  followWhileBroken?(connectionId: string): ServiceClient["followEvents"];
}

/** Calls the service for one connection. A renewed credential takes another. */
export interface ServiceClient {
  callTool(
    name: string,
    args: Record<string, unknown>,
  ): Effect.Effect<ToolResult, CredentialRejected | NoAnswer>;
  /** Reads mail that is there already, such as for a search or Dream. Only Gmail and
   *  Outlook have it. */
  readonly pull?: Puller;
  /** Reads what the connection can do now. Only a service that changes its
   *  tools by itself has it: `ServiceAdapter.tools()` then answers the list last read. */
  listTools?(): Effect.Effect<readonly ServiceTool[], CredentialRejected | NoAnswer>;
  /** Follows `wanted` until it is interrupted, and hands over what happens
   *  through `save`. How the service tells of it, when a subscription at the
   *  service must be renewed and when to try again are its own business.
   *
   *  It starts where `syncState` stopped, or from now on when that is null. What
   *  `syncState` lists and `wanted` does not is ended at the service. Interrupted,
   *  it leaves the subscriptions at the service as they are. It ends by itself
   *  only when the sign-in is refused. */
  followEvents(ask: {
    /** All that is wanted of this account. Empty ends everything. */
    wanted: readonly EventSource[];
    syncState: unknown;
    /** Done once it is saved. Only then may the client let go of its source,
     *  such as a request that waits for an answer. */
    save(progress: Progress): Effect.Effect<void>;
  }): Effect.Effect<never, CredentialRejected>;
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
  /** Of `EventSource.args`. */
  inputSchema: Record<string, unknown>;
}

/** Where events come from. Named as a tool call is: `event` beside `args`. */
export interface EventSource {
  event: string;
  /** Which part of the account, such as `{ repo: "acme/web" }`. */
  args: Record<string, unknown>;
}

/** The first one comes once the service has what is wanted, also without events. */
export interface Progress {
  /** The same event read again has the same id. */
  events: readonly { name: string; id: string; data: Record<string, unknown> }[];
  /** The client's own, as JSON. It may hold a secret, so it is kept as closely as
   *  a credential. It never passes an event that was not handed over. */
  syncState: unknown;
  /** All that the service does not accept now, and why. The others go on. */
  refused: readonly { source: EventSource; message: string }[];
}

/** `ServiceClient.followEvents` of a service that has no events. */
export const followNothing: ServiceClient["followEvents"] = ({ save }) =>
  Effect.andThen(save({ events: [], syncState: null, refused: [] }), Effect.never);

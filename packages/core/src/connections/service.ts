// The contract between the connection layer and an outside service, the same for a
// built-in service and a remote MCP server. Everything above this file knows a service
// by it alone. Its members are listed in service-contract.test.ts, which refuses a new
// one. Vocabulary: docs/design/connections.md.

import { Data, Effect } from "effect";
import type { CredentialRejected, NotTakenBack, RenewalUnavailable } from "./errors.js";
import type { SetupFn } from "./setup/types.js";
import type { Credential, Held, OperationDescriptor, ServiceInfo } from "./types.js";

/** One outside service. It keeps nothing: each use hands it the account whole. */
export interface Service extends ServiceInfo {
  /** Asks the service for access, through forms, views and pages where the
   *  person has a part in it. Making the connection is left to the layer above. */
  signIn: SetupFn;
  /** A new credential without the person. `CredentialRejected` breaks the account: the
   *  service refused, or only the person can give a new one (`guardianOnly` in
   *  schemes.ts). `RenewalUnavailable`, like a throw, says nothing of the credential, so
   *  the renewal is tried again. An interrupt ends it when its time is up. */
  renew(account: Held): Effect.Effect<Credential, CredentialRejected | RenewalUnavailable>;
  /** Has the service end the access, when the person disconnects and only then. Absent
   *  where Rome cannot. It is tried up to three times and again after a restart, so a run
   *  finishes what is left, and succeeds when nothing is. The account goes also when the
   *  last try fails, and the person hears why. An interrupted run must change nothing more
   *  at the service. */
  revoke?(account: Held): Effect.Effect<void, NotTakenBack>;
  /** What Rome can do there. A service whose accounts differ in it leaves this out, and its
   *  client has `listTools`. */
  readonly tools?: readonly ServiceTool[];
  /** What can happen at the service. Absent for a service that tells of nothing. */
  readonly events?: readonly ServiceEventType[];
  /** A client for the account's calls and events, until it is closed. Absent for a service
   *  that Rome only chats on. A renewed credential takes another. While the account is
   *  broken only `followEvents` is used: it takes what the service sends by itself, and asks
   *  the service nothing. */
  open?(account: Held): ServiceClient;
}

/** Calls the service for one connection. */
export interface ServiceClient {
  callTool(
    name: string,
    args: Record<string, unknown>,
  ): Effect.Effect<ToolResult, CredentialRejected | NoAnswer>;
  /** Reads what the connection can do now, for a service that leaves out
   *  `Service.tools`. */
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
  /** Whether an event with this `data` comes from the part of the account that `args` names,
   *  such as from that repository. Absent for an event that takes no arguments. */
  isOf?(data: Readonly<Record<string, unknown>>, args: EventSource["args"]): boolean;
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

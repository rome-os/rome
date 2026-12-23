// What Rome needs from an outside service, the same for a built-in one and a
// remote MCP server. Everything above this file knows a service by it alone.

import { Data, type Effect } from "effect";
import type { CredentialRejected, NotTakenBack, RenewalUnavailable } from "./errors.js";
import type { MailWatcher } from "./mail-watch.js";
import type { Puller } from "./pull.js";
import type { SetupFn } from "./setup/types.js";
import type { ConnectionId, Credential, OperationDescriptor, ProfileRecord } from "./types.js";

/** One service. Holds nothing of any account. */
export interface Service {
  /** The flow that connects an account, made of forms, views and pages. */
  connect: SetupFn;
  /** A new credential without the person. */
  renew(credential: Credential): Effect.Effect<Credential, CredentialRejected | RenewalUnavailable>;
  /** Takes back at the service what connecting gave. */
  disconnect?(account: AccountRecord, credential: Credential): Effect.Effect<void, NotTakenBack>;
  /** What an account can do. Answered also while it needs a new sign-in. */
  tools(account: AccountRecord): readonly ServiceTool[];
  /** Whether Rome may read an account's mail for its own copy, known also while
   *  it needs a new sign-in. Goes with `AccountSession.pull`. */
  readonly pulls?: { granted(scopes: readonly unknown[]): boolean };
  /** What can happen in an account. */
  readonly events: readonly ServiceEventType[];
  /** Opens an account with the credential it uses until it is closed. */
  open(account: AccountRecord, credential: Credential, host: SessionHost): AccountSession;
}

/** One open account. A renewed credential opens another. */
export interface AccountSession {
  callTool(
    name: string,
    args: Record<string, unknown>,
  ): Effect.Effect<ToolResult, CredentialRejected | NoAnswer>;
  /** Reads the account's mail for Rome's own copy. Only Gmail and Outlook have
   *  it, and milestone 3 replaces it with events. */
  readonly pull?: Puller;
  /** Has the service announce the account's new mail, and reads what is new.
   *  Goes with `pull`. */
  readonly watch?: MailWatcher;
  readonly close: Effect.Effect<void>;
}

/** What a connection records of its account. */
export interface AccountRecord {
  readonly connectionId: ConnectionId;
  /** Nothing secret. The service alone reads its fields. */
  readonly profile: ProfileRecord;
}

/** What an open account tells Rome. */
export interface SessionHost {
  /** The service says something new of the account, such as other tools. */
  saveProfile(profile: ProfileRecord): void;
}

/** The request left Rome and nothing came back: it may have been carried out.
 *  A call that never left is a {@link ToolResult} with `isError`. */
export class NoAnswer extends Data.TaggedError("NoAnswer")<{
  readonly cause?: unknown;
}> {}

/** MCP's `Tool`, and what only Rome reads. */
export interface ServiceTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean };
  /** Left out by a remote server. */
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

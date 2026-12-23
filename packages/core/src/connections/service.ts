// What Rome needs from an outside service, the same for a built-in one and a
// remote MCP server. Everything above this file knows a service by it alone.

import { Data, type Effect } from "effect";
import type { CredentialRejected, NotTakenBack, RenewalUnavailable } from "./errors.js";
import type { MailWatcher } from "./mail-watch.js";
import type { Puller } from "./pull.js";
import type { SetupFn } from "./setup/types.js";
import type { Credential, OperationDescriptor } from "./types.js";

/** One service. Knows an address and a key, and no account. Keeps nothing. */
export interface Service {
  /** The flow that connects, made of forms, views and pages. */
  connect: SetupFn;
  /** A new credential without the person. */
  renew(link: Link): Effect.Effect<Credential, CredentialRejected | RenewalUnavailable>;
  /** Takes back at the service what connecting gave. */
  disconnect?(link: Link): Effect.Effect<void, NotTakenBack>;
  /** What a connection can do, known also while it needs a new sign-in. */
  tools(): readonly ServiceTool[];
  /** Whether Rome may read the mail for its own copy, known also while it needs
   *  a new sign-in. Goes with `Session.pull`. */
  readonly pulls?: { granted(scopes: readonly unknown[]): boolean };
  /** What can happen at the service. */
  readonly events: readonly ServiceEventType[];
  /** Opens the connection with the credential it uses until it is closed. */
  open(link: Link): Session;
}

/** All a service needs to reach the other side. */
export interface Link {
  /** Where: `https://api.github.com`, `https://acme.myshopify.com`. The kind's
   *  own file gives it, as a fixed text or from the stored profile. */
  readonly address: string;
  /** With what key. */
  readonly credential: Credential;
}

/** One open connection. A renewed credential opens another. */
export interface Session {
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
   *  tools by itself has it: `Service.tools()` then answers the list last read. */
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

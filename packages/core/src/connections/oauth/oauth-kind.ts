// What a provider whose sign-in Rome Cloud brokers says of itself, in its own
// folder. Everything the providers share is in descriptor.ts.

import type { Effect } from "effect";
import { z } from "zod";
import type { MailReader } from "../mail-reader.js";
import type { PostedEvents } from "../posted-events.js";
import type { ServiceAdapter } from "../service-adapter.js";
import type { SetupInteraction } from "../setup/types.js";
import type { ConnectionDescriptor, GrantName, ProfileDisplay, ProfileRecord } from "../types.js";

export interface OAuthKind {
  /** What the one credential is for: a `user`, a `store`, a `workspace`. */
  grant: GrantName;
  profile: AccountProfile;
  /** The record with what the sign-in left out of it, asked of the provider.
   *  Fails when it cannot be had, which fails the grant before anything is
   *  saved. */
  complete?(record: ProfileRecord, accessToken: string): Effect.Effect<ProfileRecord, Error>;
  accountText?: ConnectionDescriptor["accountText"];
  /** The record's `subject` where a kind gives none. */
  accountIdOf?: ConnectionDescriptor["accountIdOf"];
  knowsAgain?: ConnectionDescriptor["knowsAgain"];
  /** Asks what the provider needs before the guardian can be sent to it. */
  asksFirst?(interact: SetupInteraction): Effect.Effect<{ shop: string }>;
  oldCalls?: ConnectionDescriptor["oldCalls"];
  serviceId: NonNullable<ConnectionDescriptor["serviceId"]>;
  agentSummary: NonNullable<ConnectionDescriptor["agentSummary"]>;
  /** The service its accounts' tools are of. */
  adapter(
    access: Pick<ServiceAdapter, "requestAccess" | "renewAccess">,
    /** For a service that posts its events to Rome. */
    posted: PostedEvents,
    /** Rome Cloud's gateway for the provider, where it has one. */
    gatewayUrl?: string,
  ): ServiceAdapter;
  /** Reads the mail of its accounts, for a service that keeps mail. */
  mailReader?: MailReader;
  /** Where it is reached (`ConnectionDescriptor.address`). */
  address: NonNullable<ConnectionDescriptor["address"]>;
}

/** What a connection records of the provider's account. */
export interface AccountProfile {
  /** The record from the raw account Rome Cloud hands over. Throws when it does
   *  not fit, which fails the grant before anything is saved. `answer` is what
   *  Rome Cloud keeps of the provider's own answer to the sign-in, if anything. */
  read(raw: unknown, scopes: readonly string[], answer?: unknown): ProfileRecord;
  /** What people see of a stored record. Throws when the record no longer
   *  fits, in place of showing it sparsely. */
  revive(record: ProfileRecord): ProfileDisplay;
}

/** A present identity value: a non-empty string. Absent keys are the sparse
 *  case; null / "" never land ({@link accountProfile} makes them absent). */
export const identityField = z.string().min(1).optional();
export const scopesField = z.array(z.string().min(1)).optional();

/** An {@link AccountProfile} whose records are what `schema` parses. */
export function accountProfile<Shape extends z.ZodRawShape>(
  schema: z.ZodObject<Shape>,
  display: (profile: z.infer<z.ZodObject<Shape>>) => ProfileDisplay,
): AccountProfile {
  return {
    read(raw, scopes) {
      const source = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
      // Only an empty value is dropped here: a wrong one must fail the parse.
      const present = Object.keys(schema.shape).flatMap((key) =>
        key === "scopes" || source[key] == null || source[key] === "" ? [] : [[key, source[key]]],
      );
      return schema.parse({
        ...Object.fromEntries(present),
        ...(scopes.length > 0 ? { scopes } : {}),
      }) as ProfileRecord;
    },
    revive: (record) => Object.freeze(display(schema.parse(record))),
  };
}

// What a provider whose sign-in Rome Cloud brokers says of itself, in its own
// folder. Everything the providers share is in descriptor.ts.

import type { Effect } from "effect";
import { z } from "zod";
import type { MailReader } from "../mail-reader.js";
import type { PostedEvents } from "../posted-events.js";
import type { ServiceAdapter } from "../service-adapter.js";
import type { SetupInteraction } from "../setup/types.js";
import type { HeldGrant } from "../registry.js";
import type { Account, ConnectionDescriptor, Credential } from "../types.js";

export interface OAuthKind {
  /** What the sign-in gives, for a provider that says more of the account or the
   *  credential than `accountOf` reads. A failure fails the sign-in before
   *  anything is saved. */
  accessOf?(signedIn: SignedIn): Effect.Effect<{ credential: Credential; account: Account }, Error>;
  /** Asks what the provider needs before the guardian can be sent to it. */
  asksFirst?(interact: SetupInteraction): Effect.Effect<{ shop: string }>;
  serviceId: NonNullable<ConnectionDescriptor["serviceId"]>;
  agentSummary: ConnectionDescriptor["agentSummary"];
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

/** What Rome Cloud hands over of a sign-in. */
export interface SignedIn {
  credential: Credential;
  /** Who signed in, as Rome Cloud names them. */
  person: Person;
  /** What Rome Cloud keeps of the provider's own answer, if anything. */
  answer?: unknown;
  /** The accounts of the provider Rome has. */
  held(): Promise<readonly HeldGrant[]>;
}

const field = z.string().min(1).optional();
const personSchema = z.object({
  /** The provider's own id for the user or the store. */
  subject: field,
  /** The handle, where the provider has one. */
  login: field,
  displayName: field,
  email: field,
  avatarUrl: field,
});
export type Person = z.infer<typeof personSchema>;

/** The person in what Rome Cloud hands over. Only an empty value is left out: a wrong one
 *  throws. */
export function personIn(raw: unknown): Person {
  const present = Object.entries((raw && typeof raw === "object" ? raw : {}) as object).filter(
    ([, value]) => value != null && value !== "",
  );
  return personSchema.parse(Object.fromEntries(present));
}

/** The account of `person`, named by the handle, else by the address. */
export const accountOf = ({ subject, login, ...shown }: Person, service: string): Account => ({
  id: subject ?? null,
  name: login ?? shown.email ?? shown.displayName ?? service,
  handle: login,
  ...shown,
});

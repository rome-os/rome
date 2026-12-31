// The contract the connection layer declares and every service implements.
import type { FinishesOn } from "@rome/api-types/connection-kinds";
import type { Effect, Scope } from "effect";
import type { CredentialRejected, NotTakenBack, RenewalUnavailable } from "../errors.js";
import type { ServiceClient as Today, ServiceEventType, ServiceTool } from "../service-adapter.js";
import type { SetupInteraction, SetupView } from "../setup/types.js";
import type { ProfileDisplay, SecretRecord } from "../types.js";

export interface Service {
  /** Leads the name of its tools, `gmail:send`. Never changes: routines store it. */
  readonly id: string;
  readonly name: string;
  /** Its sign-in goes through Rome Cloud. The connection layer knows whether Rome is linked to it. */
  readonly needsRomeCloud?: boolean;
  /** The account is Rome's own and nobody signs in to it, as Rome's mail address. So there is one. */
  readonly romesOwnAccount?: boolean;
  /** Where the sign-in can be finished, when not everywhere. */
  readonly finishesOn?: FinishesOn;

  /** Has a person give Rome access to one account. */
  signIn(
    person: Person,
    on: SignIn,
  ): Effect.Effect<{ access: Access; summary?: SetupView }, Error, Scope.Scope>;
  /** The credential that replaces the account's, without the person. */
  renew(account: Held): Effect.Effect<Credential, CredentialRejected | RenewalUnavailable>;
  /** Ends the access at the service. Absent where Rome cannot. It may be interrupted and run
   *  again, and is done when nothing is left. */
  revoke?(account: Held): Effect.Effect<void, NotTakenBack>;

  /** What Rome can do there. A service whose accounts differ in it
   *  leaves this out, and its client has `listTools`. */
  readonly tools?: readonly ServiceTool[];
  /** What can happen in an account. */
  readonly events?: readonly EventType[];
  /** Whether what the person allowed lets Rome read the mail, with the client's `pull`. */
  readonly pulls?: { granted(scopes: readonly string[]): boolean };
  /** Opens the service for one account, for its calls, its mail and its events. A renewed
   *  credential takes another client. While the account is broken only `followEvents` is used,
   *  and tells what the service sends by itself. Absent for an app that is only talked through. */
  open?(account: Held): ServiceClient;
}

/** What a sign-in gives. */
export interface Access {
  credential: Credential;
  account: Account;
  /** The service works without a sign-in and offers none, so there is no second account. */
  noSignIn?: true;
}

/** An account Rome has. The connection layer hands it back whole with each use. */
export interface Held extends Access {
  readonly connection: string;
  /** It needs a new sign-in. */
  readonly broken: boolean;
  /** The address the person gave, for a service they added. It may hold a key, so only its host
   *  is shown. */
  readonly address?: string;
  /** What the client's `listTools` answered last, for a service whose accounts differ in tools.
   *  The connection layer reads it before it saves a sign-in, and again every hour. */
  readonly tools?: readonly ServiceTool[];
}

export interface Credential {
  /** The service's own. Nobody else reads it. */
  material: SecretRecord;
  expiresAt: Date | "never";
  /** What the person allowed. A renewal that says nothing of it leaves it as it was. */
  scopes?: readonly string[];
}

export interface Account extends Partial<ProfileDisplay> {
  /** The service's own id for it, the same at every sign-in. Null for a service that never says.
   *  One that does say fails the sign-in that leaves it out. */
  id: string | null;
  /** What people and calls name it by, unique in the service: `yu@acme.com`. */
  name: string;
}

export interface SignIn {
  /** The account that is signed in to again. Absent for a new one. */
  again?: Held;
  /** The accounts of the service Rome has at the moment it is asked. */
  held(): readonly Held[];
  /** Where to sign in, for a service the person added. */
  address?: string;
}

/** The person at the page of the sign-in. */
export interface Person extends SetupInteraction {
  /** Their Rome Cloud account, when they have one. */
  readonly romeCloudAccount?: string;
  /** Wraps each wait for the service, so that the page shows that it goes on. */
  step<A, E, R>(wait: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>;
}

export interface EventType extends ServiceEventType {
  /** Whether an event with this `data` is of the part of the account that `args` names, such as of
   *  that repository. Absent for an event that takes no arguments. */
  isOf?(data: Readonly<Record<string, unknown>>, args: Record<string, unknown>): boolean;
}

/** Today's client, where a service without events leaves out `followEvents`. */
export type ServiceClient = Omit<Today, "followEvents"> & Partial<Pick<Today, "followEvents">>;

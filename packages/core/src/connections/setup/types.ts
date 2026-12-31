// Connection setup contracts. Vocabulary: docs/design/connections.md.
//
// A setup is a server-owned coroutine that walks a guardian through
// connecting one grant of one connection kind. Builders write one linear Effect
// (`signIn(person, on)`) suspended at interaction points; the runtime runs
// it and clients poll the resulting state. The verb set is
// deliberately closed — `prompt` (blocking input), `show` (non-blocking
// presentation), `redirect` (blocking hand-off out and back) — and every
// external-event wait flows through `person.step` so clients see the setup working
// and (later) journal replay can resurrect a setup across restarts.
//
// Content payloads are the HARD RULE: they are semantically complete
// (copy authored server-side, next to the setup), so any surface — the
// dashboard, a chat-driven grant — can narrate any setup from the payload
// alone. Custom per-`(connectionKind, state)` components override RENDERING only.

import type { Effect, Scope } from "effect";
import type { DrizzleTx } from "../../db/index.js";
import type { Access, Held } from "../types.js";

/** One selectable option on a `SetupFormField`: a bare value or a `{ value, label }` pair. */
export type SetupFormFieldOption = string | { value: string; label: string };

/** One field the guardian fills in a `prompt`. */
export interface SetupFormField {
  /** The answer key this field lands under in the returned record. */
  name: string;
  label: string;
  /** Optional helper text displayed beneath this field's control. */
  description?: string;
  /** Credentials default to secret; a plain identifier passes `secret: false`. */
  secret: boolean;
  format?: "line" | "multiline" | "file";
  /** Presented as a select when set. */
  options?: SetupFormFieldOption[];
  /** The answer already picked when the form shows, which the guardian can
   *  change. Absent, the field starts empty. */
  value?: string;
}

/** A labeled external link inside a view (e.g. "Open the Developer Portal"). */
export interface SetupViewLink {
  /** Optional stable key so localized clients can translate the link label. */
  id?: string;
  label: string;
  url: string;
}

/** One step in a view's checklist. `done` marks completed steps for progress
 *  views; omit it for plain instructions. */
export interface SetupViewStep {
  text: string;
  done?: boolean;
  /** A page the step is taken on. Where `text` contains the link's label, that
   *  part of the text is the link; otherwise the link follows the text. */
  link?: SetupViewLink;
}

/** A prompt's form — the instructional preamble plus the fields to collect. The
 *  preamble mirrors {@link SetupView}'s narrative slots (`steps`, `links`) so a
 *  token-paste prompt can carry a full "how to get this credential" guide
 *  (create the bot, copy the token) next to the field — the standard renderer
 *  shows the numbered steps and links above the inputs. */
export interface SetupForm {
  /** Optional stable identifier so localized clients can translate the form copy. */
  id?: string;
  instructions?: string;
  /** A numbered how-to shown above the fields (e.g. the BotFather walkthrough). */
  steps?: SetupViewStep[];
  /** The guardian cannot fill the fields without these steps, so a dialog
   *  that leaves out how-to copy still shows them. */
  stepsNeeded?: boolean;
  /** The guardian cannot answer without the instructions (where a code was
   *  sent, a password's hint), so a dialog that leaves out how-to copy still
   *  shows them. */
  instructionsNeeded?: boolean;
  /** Labeled external links shown with the guide (e.g. @BotFather, the Portal). */
  links?: SetupViewLink[];
  fields: SetupFormField[];
  /** A closing aside shown below the fields (e.g. a troubleshooting note). */
  note?: string;
}

/**
 * The capped content schema for a presented view. Deliberately small: a title,
 * paragraphs of structured text, labeled links, and a step checklist. Anything
 * richer justifies a custom renderer rather than widening this schema.
 * `progress: true` flags a view the standard renderer shows in its
 * progress/working flavor (rendered while the coroutine awaits an external
 * event inside `Person.step`).
 */
/** A view body paragraph: plain text, or a stable `id` + fallback `text` for localized clients. */
export type SetupViewBodyItem = string | { id: string; text: string };

export interface SetupView {
  /** Optional stable identifier so localized clients can translate the view copy. */
  id?: string;
  /** Interpolation values accompanying `id` for localized clients (e.g. `{ appId }`). */
  params?: Record<string, string>;
  title?: string;
  /** Paragraphs of plain structured text. */
  body?: SetupViewBodyItem[];
  links?: SetupViewLink[];
  steps?: SetupViewStep[];
  /** A QR code for the guardian to scan, as a `data:` image URL. First-class
   *  because several connection kinds grant by QR code: the server
   *  renders the image once and every surface — dashboard `<img>`, a chat
   *  message — presents it without its own QR encoder. The raw content string
   *  rides along in `links` so a surface that prefers a tappable link has it. */
  qr?: string;
  /** True for the working/progress flavor of the standard renderer. */
  progress?: boolean;
}

/**
 * What a sign-in ends in. Rome writes the access once, when the sign-in returns it, so
 * nothing half-granted is ever observable, and one abandoned or cancelled writes nothing.
 */
export interface SetupGrant {
  access: Access;
  /** The success view the standard "done" renderer presents. */
  summary?: SetupView;
}

/**
 * The poll-able setup state — exactly what `GET /api/setups/:cid`
 * returns. `presenting` is both the `show` result AND the snapshot rendered
 * while the coroutine awaits an external event inside `Person.step` (the last
 * shown view, or a default working view).
 */
export type SetupState =
  /** `step` numbers the forms and links of one setup, a form asked again
   *  included, so an answer names the one it answers. */
  | { status: "awaiting-input"; form: SetupForm; error?: string; step: number }
  | { status: "awaiting-redirect"; url: string }
  | { status: "presenting"; view: SetupView }
  | { status: "done"; grant: SetupDoneView }
  | { status: "failed"; reason: string }
  | { status: "cancelled" };

/** The client-visible half of a terminal grant — the summary view only.
 *  The credential never crosses to the client. */
export interface SetupDoneView {
  summary?: SetupView;
  /** The connection the grant wrote, so a setup for a new account can
   *  name the account it made. */
  connectionId?: string;
  /** The connection the setup was to fix, when the guardian signed in to another
   *  account. `connectionId` is that account's, and this one is as it was. */
  insteadOf?: string;
}

/** The guardian-facing verbs handed to a setup coroutine. Deliberately
 *  closed: no `poll`, no RPC. */
export interface SetupInteraction {
  /**
   * Blocking: present a form and answer what the guardian filled in. Re-prompt
   * by calling `prompt` again with an `error` — the runtime re-renders the same
   * form carrying the error until the guardian submits acceptable input.
   */
  prompt(form: SetupForm & { error?: string }): Effect.Effect<Record<string, string>>;
  /** Non-blocking: present a view. The coroutine continues immediately; the view
   *  becomes the snapshot rendered during subsequent `Person.step` waits. */
  show(view: SetupView): void;
  /**
   * Blocking: hand the guardian off to an external URL and answer the
   * return-leg payload once they come back (the OAuth round-trip): `state`,
   * with `handoff` from Rome Cloud, or `code` and `iss` from a server Rome signs
   * in to directly, or `error`. Only `state` has been checked.
   */
  redirect(url: string): Effect.Effect<Record<string, string>>;
}

/** The person at the page of the sign-in. */
export interface Person extends SetupInteraction {
  /** Their Rome Cloud account, when they signed in to Rome through Rome Cloud. */
  readonly romeCloudAccount?: string;
  /** Wraps every wait for something outside Rome: until it ends, the page shows the last
   *  view. */
  step<A, E, R>(wait: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>;
}

/** What Rome has where the person signs in. */
export interface SignIn {
  /** The account that is signed in to again, as it was when the sign-in started. Absent when
   *  a new one is connected. */
  readonly again?: Held;
  /** The new address of a service the person added, when a reconnect changes it. May hold a
   *  key, so no error, log or view carries it. */
  readonly address?: string;
  /** The accounts of the service Rome has at the moment it is asked. The one signed in to
   *  again comes first. */
  held(): Promise<readonly Held[]>;
}

/**
 * Has a person give Rome access to one account: one Effect that suspends at what it asks
 * them. A cancel interrupts it, and it fails with a message the person reads. What it
 * acquires in its scope is released once the setup has ended, after the access is written.
 */
export type SetupFn = (person: Person, on: SignIn) => Effect.Effect<SetupGrant, Error, Scope.Scope>;

/** What a setup's terminal write made: the connection it wrote. */
export interface SetupCommitted {
  connectionId: string;
  /** As in {@link SetupDoneView}. */
  insteadOf?: string;
}

/** A connect signed in as the account that gave Rome the access: the account
 *  the connection reaches is the one that connected it, as for a person's
 *  own signed-in account, and unlike a bot or an app. */
export interface OwnAccountConnect {
  /** The platform of the connection's kind. */
  platform: string;
  /** The platform's own id for that account. */
  accountId: string;
}

/**
 * A write outside Connections that joins an own-account connect's
 * transaction, so it and the credential commit together or not at all.
 *
 * `prepare` runs before the transaction opens and may read. The write it
 * returns runs inside the transaction and must be synchronous. A throw from
 * either fails the connect and leaves nothing written.
 */
export interface ConnectParticipant {
  prepare(connect: OwnAccountConnect): Promise<((tx: DrizzleTx) => void) | undefined>;
}

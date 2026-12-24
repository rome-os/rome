// Connection setup contracts. Vocabulary: docs/design/connections.md.
//
// A setup is a server-owned coroutine that walks a guardian through
// connecting one grant of one connection kind. Builders write one linear Effect
// (`setup(interact, ctx)`) suspended at interaction points; the runtime runs
// it and clients poll the resulting state. The verb set is
// deliberately closed — `prompt` (blocking input), `show` (non-blocking
// presentation), `redirect` (blocking hand-off out and back) — and every
// external-event wait flows through `ctx.step` so clients see the setup working
// and (later) journal replay can resurrect a setup across restarts.
//
// Content payloads are the HARD RULE: they are semantically complete
// (copy authored server-side, next to the setup), so any surface — the
// dashboard, a chat-driven grant — can narrate any setup from the payload
// alone. Custom per-`(connectionKind, state)` components override RENDERING only.

import type { Effect, Scope } from "effect";
import type { DrizzleTx } from "../../db/index.js";
import type { ServiceTool } from "../service-adapter.js";
import type { Credential, ProfileRecord } from "../types.js";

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
 * event inside `ctx.step`).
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
   *  because QR grant recurs across connection kinds (WhatsApp, Feishu): the server
   *  renders the image once and every surface — dashboard `<img>`, a chat
   *  message — presents it without its own QR encoder. The raw content string
   *  rides along in `links` so a surface that prefers a tappable link has it. */
  qr?: string;
  /** True for the working/progress flavor of the standard renderer. */
  progress?: boolean;
}

/**
 * The one durable outcome a setup coroutine returns — the terminal
 * grant. The runtime performs a SINGLE ledger write from it (credential +
 * profile), plus whatever a {@link ConnectParticipant} joins to it, only once
 * the coroutine returns; nothing half-granted is ever observable. Abandoning or
 * cancelling a setup runs no write at all.
 */
export interface SetupGrant {
  /** The proven credential for this grant. */
  credential: Credential;
  /** The non-secret grant outcome written in the same update as the
   *  credential. Omit when there is no identity to record. */
  profile?: ProfileRecord;
  /** The platform account that gave Rome this access, as the platform
   *  reported it. Omit when the platform did not say. The account becomes the
   *  guardian's only when its id equals `accountIdOf(profile)`, as for a
   *  connection signed in as the guardian's own account. */
  connectedBy?: ConnectedBy;
  /** What Rome keeps of a service the person added, written in the same
   *  transaction as the credential. */
  added?: {
    /** May hold a key, so no error, log or view carries it. */
    address: string;
    /** Left out by a reconnect, which keeps the name. */
    name?: string;
    tools: readonly ServiceTool[];
  };
  /** The success view the standard "done" renderer presents. */
  summary?: SetupView;
}

/**
 * The poll-able setup state — exactly what `GET /api/setups/:cid`
 * returns. `presenting` is both the `show` result AND the snapshot rendered
 * while the coroutine awaits an external event inside `ctx.step` (the last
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
 *  The credential and raw profile never cross to the client. */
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
   *  becomes the snapshot rendered during subsequent `ctx.step` waits. */
  show(view: SetupView): void;
  /**
   * Blocking: hand the guardian off to an external URL and answer the
   * return-leg payload once they come back (the OAuth round-trip): `state`,
   * with `handoff` from Rome Cloud, or `code` and `iss` from a server Rome signs
   * in to directly, or `error`. Only `state` has been checked.
   */
  redirect(url: string): Effect.Effect<Record<string, string>>;
}

/** The runtime context handed to a setup coroutine alongside the verbs. */
export interface SetupContext {
  /**
   * Wrap EVERY external-event wait: until it ends, clients see the last shown
   * view. `label` is the future journal key.
   */
  step<A, E, R>(label: string, wait: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>;
  /** The setup renews a connection that already names its account. Another
   *  account would be refused, so a flow that
   *  always creates a new account offers only the existing one's credentials
   *  here. */
  readonly renewing?: boolean;
  /** The connection the setup fixes. Absent when it connects a new one. */
  readonly connectionId?: string;
  /** The Rome Cloud account of the person who started the setup, when they
   *  signed in through Rome Cloud. Absent for a setup no such person started. */
  readonly startedBy?: string;
  /** The new address of a service the person added, when a reconnect changes
   *  it. May hold a key, so no error, log or view carries it. */
  readonly address?: string;
}

/**
 * A builder-written setup coroutine: one Effect that suspends at the verbs and
 * answers its terminal grant. A cancel interrupts it, and it fails with a
 * message the guardian reads. What it acquires in its scope is released once
 * the setup has ended, after the grant is written. Lives on the integration
 * descriptor next to the grant it grants.
 */
export type SetupFn = (
  interact: SetupInteraction,
  ctx: SetupContext,
) => Effect.Effect<SetupGrant, Error, Scope.Scope>;

/** What a setup's terminal write made: the connection it wrote. */
export interface SetupCommitted {
  connectionId: string;
  /** As in {@link SetupDoneView}. */
  insteadOf?: string;
}

/**
 * The platform account that gave Rome a connection's access: the signed-in
 * account for a user session, the person who approved the app for an app. A
 * kind reports it in the form its `accountIdOf` records, so a connection
 * signed in as the guardian's own account names one account in both.
 */
interface ConnectedBy {
  /** The platform's own id for the account, in the form the kind records it. */
  id: string;
}

/** A connect signed in as the account that gave Rome the access: the account
 *  the connection reaches is the one that connected it, as for a signed-in
 *  WhatsApp or Telegram account, and unlike a bot or an app. */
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

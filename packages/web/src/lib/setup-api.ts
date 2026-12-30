/**
 * Client types + fetchers for the generic grant-setup surface.
 * The state/content types mirror the backend `SetupState` verbatim — payloads
 * are semantically complete (copy authored server-side), so the standard
 * renderers narrate any setup from these shapes alone. Per-`(connection kind, state)`
 * custom components override rendering only; they never need extra data.
 */

import { isElectronShell } from "@/lib/electron-shell";

// ── Content schema (mirror of packages/core/.../setup/types.ts) ──────────

export type SetupFormFieldOption = string | { value: string; label: string };

export interface SetupFormField {
  name: string;
  label: string;
  description?: string;
  secret: boolean;
  format?: "line" | "multiline" | "file";
  options?: SetupFormFieldOption[];
  /** The answer already picked when the form shows. */
  value?: string;
}

export interface SetupViewLink {
  id?: string;
  label: string;
  url: string;
}

export interface SetupViewStep {
  text: string;
  done?: boolean;
  /** A page the step is taken on. Where `text` contains the link's label, that
   *  part of the text is the link; otherwise the link follows the text. */
  link?: SetupViewLink;
}

export interface SetupForm {
  id?: string;
  instructions?: string;
  /** A numbered how-to shown above the fields (e.g. the BotFather walkthrough). */
  steps?: SetupViewStep[];
  /** The guardian cannot fill the fields without these steps, so a dialog
   *  that leaves out how-to copy still shows them. */
  stepsNeeded?: boolean;
  /** The answer depends on the instructions, so a plain dialog shows them. */
  instructionsNeeded?: boolean;
  /** Labeled external links shown with the guide (e.g. @BotFather, the Portal). */
  links?: SetupViewLink[];
  fields: SetupFormField[];
  /** A closing aside shown below the fields (e.g. a troubleshooting note). */
  note?: string;
}

export type SetupViewBodyItem = string | { id: string; text: string };

export interface SetupView {
  id?: string;
  params?: Record<string, string>;
  title?: string;
  body?: SetupViewBodyItem[];
  links?: SetupViewLink[];
  steps?: SetupViewStep[];
  /** A QR code for the guardian to scan, as a `data:` image URL (the raw
   *  content string rides along in `links`). */
  qr?: string;
  progress?: boolean;
}

export interface SetupDoneView {
  summary?: SetupView;
  /** The connection the setup connected, so a setup for a new account can
   *  open the account it made. Absent from a core that predates it. */
  connectionId?: string;
  /** The connection the setup was to fix, when the guardian signed in to another
   *  account. `connectionId` is that account's, and this one is as it was. */
  insteadOf?: string;
}

export type SetupState =
  /** `step` numbers the forms and links of one setup, so an answer names
   *  the form it answers. */
  | { status: "awaiting-input"; form: SetupForm; error?: string; step: number }
  | { status: "awaiting-redirect"; url: string }
  | { status: "presenting"; view: SetupView }
  | { status: "done"; grant: SetupDoneView }
  | { status: "failed"; reason: string }
  | { status: "cancelled" };

/** A setup that has reached a terminal state needs no further polling. */
export function isTerminalSetup(state: SetupState): boolean {
  return state.status === "done" || state.status === "failed" || state.status === "cancelled";
}

// ── Fetchers (non-throwing where the caller drives UI on the result) ────────

export interface SetupStart {
  /** Absent when the start only hands the guardian to a page, with no setup
   *  behind it to follow (a Composio service's authorize page, Shopify's install page). */
  cid?: string;
  state: SetupState;
  reattached: boolean;
}

export type SetupStartResult = { ok: true; start: SetupStart } | { ok: false; error: string };

/** Start or re-attach a setup for one grant. `idOrKind` is the connection
 *  id, to fix it, or the connection kind, to connect a new one. */
export async function startSetup(
  idOrKind: string,
  grant: string,
  opts: { force?: boolean } = {},
): Promise<SetupStartResult> {
  return postSetupStart(
    `/api/connections/${encodeURIComponent(idOrKind)}/grants/${encodeURIComponent(grant)}/setup`,
    { force: opts.force ?? false },
  );
}

/** Start connecting at a kind's `connect.start`, or an account's
 *  `reconnect.start`, as core names it. It answers as `startSetup` does. */
export async function startSetupAt(
  start: string,
  opts: { force?: boolean; chatId?: string; address?: string; name?: string } = {},
): Promise<SetupStartResult> {
  return postSetupStart(start, {
    ...(opts.force ? { force: true } : {}),
    // The service `start` adds, or the new address of the one it reconnects.
    ...(opts.address !== undefined ? { address: opts.address } : {}),
    ...(opts.name ? { name: opts.name } : {}),
    // The chat that asked, which Rome tells once the account connects.
    ...(opts.chatId ? { chatId: opts.chatId } : {}),
  });
}

async function postSetupStart(
  url: string,
  body: Record<string, unknown>,
): Promise<SetupStartResult> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...body,
      // Where an OAuth return that lands on another origin (the instance's
      // public one) brings the guardian back. The Mac app hands sign-in to
      // the system browser, which has no session here, so it names none.
      ...(isElectronShell() || !globalThis.location
        ? {}
        : { returnOrigin: globalThis.location.origin }),
    }),
  }).catch(() => null);
  if (!res) return { ok: false, error: "Failed to start the setup." };
  if (!res.ok) {
    const payload = (await res.json().catch(() => null)) as { error?: string } | null;
    return { ok: false, error: payload?.error || "Failed to start the setup." };
  }
  return { ok: true, start: (await res.json()) as SetupStart };
}

/** Poll a setup's current state; null when the setup is unknown (404). */
export async function getSetupState(cid: string): Promise<SetupState | null> {
  const res = await fetch(`/api/setups/${encodeURIComponent(cid)}`);
  if (!res.ok) return null;
  const payload = (await res.json()) as { state: SetupState };
  return payload.state;
}

/** A setup's current state; null only when the server has no such setup
 *  (404), and undefined when the server could not say. */
export async function readSetupState(cid: string): Promise<SetupState | null | undefined> {
  const res = await fetch(`/api/setups/${encodeURIComponent(cid)}`).catch(() => null);
  if (res?.status === 404) return null;
  if (!res?.ok) return undefined;
  return ((await res.json()) as { state: SetupState }).state;
}

export interface SetupInputOutcome {
  accepted: boolean;
  reason?: string;
  state: SetupState;
}

export type SetupInputResult =
  | { ok: true; outcome: SetupInputOutcome }
  | { ok: false; error: string };

/** Submit the guardian's answers to the form numbered `step`. An answer the
 *  setup refuses (409: that form has passed, or the setup ended) still returns
 *  `ok: true`, with how the setup stands now. */
export async function submitSetupInput(
  cid: string,
  answers: Record<string, string>,
  step: number,
): Promise<SetupInputResult> {
  const res = await fetch(`/api/setups/${encodeURIComponent(cid)}/input`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ answers, step }),
  });
  if (res.status === 404) {
    return { ok: false, error: "This setup is no longer active." };
  }
  if (!res.ok && res.status !== 409) {
    const failed = (await res.json().catch(() => null)) as { error?: string } | null;
    return { ok: false, error: failed?.error || "Failed to submit." };
  }
  const payload = (await res.json().catch(() => null)) as SetupInputOutcome | null;
  if (!payload) return { ok: false, error: "Failed to submit." };
  return { ok: true, outcome: payload };
}

/** The outcome of delivering a redirect return leg (the OAuth callback). */
export interface SetupReturnResult {
  /** A setup owns this redirect `state` — live, already finished with it, or
   *  cancelled while holding it. The last two return `matched:true,
   *  accepted:false` so a replayed leg (a reload of the callback page) cannot
   *  fall through to the sign-in redeem. When false, no setup owns the state
   *  (unknown/expired, or a flow that never started a setup, e.g. sign-in). */
  matched: boolean;
  /** Whether THIS delivery resumed the coroutine (200) vs. lost a race to a
   *  concurrent delivery (409, `accepted:false`). Preserved distinct from
   *  `matched` so the caller isn't forced to treat a race like a clean accept:
   *  either way a setup owns this `state`, so the caller must NOT fall through to
   *  the redeem (the handoff is being consumed), but the signal is available. */
  accepted?: boolean;
  /** True when the delivery could NOT be resolved — a network failure or a 5xx —
   *  as opposed to a DEFINITIVE no-match (404). The request may have reached the
   *  server and consumed the handoff, so the caller must NOT dead-end on the
   *  sign-in redeem (which would fail on the already-consumed attempt and show a
   *  confusing error for a setup that actually connected); it re-polls instead. */
  ambiguous?: boolean;
  cid?: string;
  /** The connection kind of the matched setup — where the guardian returns to
   *  watch it settle. Absent when nothing matched. */
  connectionKind?: string;
  /** The dashboard origin the setup was started on, when it named one. */
  returnOrigin?: string;
  state?: SetupState;
  /** For a finished connect of Rome's GitHub App: GitHub's page to install it
   *  on, or null when the account needs none. Absent while GitHub has not said. */
  installPage?: string | null;
}

/** What a sign-in page sends back. `handoff` is Rome Cloud's. `code` and `iss`
 *  come from a server Rome signs in to directly. */
export interface ReturnLeg {
  state: string;
  handoff?: string;
  code?: string;
  iss?: string;
  error?: string;
}

/** Deliver a redirect return leg to whichever setup is awaiting this `state` (the
 *  OAuth out-and-back). Non-throwing: a network failure or 5xx reports
 *  `matched:false, ambiguous:true`; a 404 is a definitive `matched:false` so the
 *  caller can safely fall through to the sign-in redeem. */
export async function submitSetupReturn(leg: ReturnLeg): Promise<SetupReturnResult> {
  const res = await fetch(`/api/setups/return`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    cache: "no-store",
    credentials: "include",
    body: JSON.stringify(leg),
  }).catch(() => null);
  // A network failure is ambiguous — the server may have received it.
  if (!res) return { matched: false, ambiguous: true };
  const payload = (await res.json().catch(() => null)) as
    | (SetupReturnResult & Record<string, unknown>)
    | null;
  if (payload?.matched) {
    return {
      matched: true,
      accepted: payload.accepted === true,
      cid: payload.cid,
      ...(typeof payload.connectionKind === "string"
        ? { connectionKind: payload.connectionKind }
        : {}),
      ...(typeof payload.returnOrigin === "string" ? { returnOrigin: payload.returnOrigin } : {}),
      state: payload.state,
      ...(payload.installPage === undefined ? {} : { installPage: payload.installPage }),
    };
  }
  // Not matched. A 5xx is ambiguous (the grant may have landed); a 404 (or any
  // 4xx) is a definitive no-match the caller can fall back on.
  return res.status >= 500 ? { matched: false, ambiguous: true } : { matched: false };
}

/** Cancel a setup; returns its terminal state, or null when unknown. */
export async function cancelSetup(cid: string): Promise<SetupState | null> {
  const res = await fetch(`/api/setups/${encodeURIComponent(cid)}/cancel`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  if (!res.ok) return null;
  const payload = (await res.json()) as { state: SetupState };
  return payload.state;
}

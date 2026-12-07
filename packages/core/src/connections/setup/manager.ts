// In-memory connection setup sessions keyed by addressed grant.
//
// One active setup per addressed grant. The key is the connection id the setup
// route resolved (real connection) or the bare connection kind (offerable
// placeholder that has no row yet), joined with the grant. A duplicate start on
// a live setup re-attaches to it; `force` cancels-and-replaces (explicit cancel
// then start begins fresh). Sessions do NOT survive a process restart
// (resurrection is deferred — `ctx.step` keeps the door open). A finished setup
// stays reachable by `cid` for a final poll, but no longer counts as the grant's
// active setup, so the next start begins fresh.
//
// The manager owns the terminal write: when a coroutine returns its grant,
// the manager hands it to `registry.giveGrant` inside the registry's per-(connection kind,
// grant) critical section. `grant` resolves the ADDRESSED connection (never
// blindly `find()[0]`, which could clobber a different connection of the same
// connection kind), mints the placeholder for the offerable flow, persists the
// credential + profile, and runs the write a `ConnectParticipant` joins to an
// own-account connect — ALL in
// one DB transaction. A failed joined write rolls the credential and the mint
// back with it, so a failed grant leaves zero residual state instead of a
// credential authorized while the setup reports `failed`.

import { randomUUID } from "node:crypto";
import { platformOf } from "@rome/api-types/platform";
import { KeyedMutex } from "../../lib/keyed-mutex.js";
import type { GiveGrantOptions } from "../registry.js";
import type { Connection, ConnectionDescriptor, Credential, ProfileRecord } from "../types.js";
import { SetupAbortError, SetupSession, type SetupInputOutcome } from "./session.js";
import type { ConnectParticipant, SetupCommitted, SetupGrant, SetupState } from "./types.js";

/** The narrow registry surface the manager drives — every real
 *  `ConnectionRegistry` satisfies it structurally, and tests fake it directly. */
export interface SetupRegistry {
  getDescriptor(connectionKind: string): ConnectionDescriptor | null;
  withGrantSection<T>(connectionKind: string, grant: string, fn: () => Promise<T>): Promise<T>;
  /** The atomic terminal grant: resolve/mint the addressed connection,
   *  persist the credential + profile, and run `opts.inTx` (a joined write)
   *  in ONE transaction, then start the adapter. See `ConnectionRegistry.giveGrant`. */
  giveGrant(
    connectionKind: string,
    connectionId: string | undefined,
    grant: string,
    credential: Credential,
    profile: ProfileRecord | undefined,
    opts?: GiveGrantOptions,
  ): Promise<Connection>;
}

export interface SetupManagerDeps {
  registry: SetupRegistry;
  /** Joins each connect signed in as the account that gave the access. */
  participant?: ConnectParticipant;
}

/** What a setup addresses: the connection kind, plus the connection id when the route
 *  targeted an existing connection (absent for an offerable placeholder — the
 *  terminal grant mints the row). `another` asks for a new account of the
 *  connection kind, minted by the terminal grant like a placeholder's, so an
 *  abandoned setup leaves no account behind. */
export interface SetupTarget {
  connectionKind: string;
  connectionId?: string;
  another?: boolean;
}

/** Raised when a start targets a grant whose descriptor declares no setup. */
export class NoSetupError extends Error {
  constructor(
    readonly connectionKind: string,
    readonly grant: string,
  ) {
    super(`No setup for grant "${grant}" of connection kind "${connectionKind}".`);
    this.name = "NoSetupError";
  }
}

/** The result of starting (or re-attaching to) a setup. */
export interface SetupStart {
  cid: string;
  state: SetupState;
  /** True when this start re-attached to a setup already in progress. */
  reattached: boolean;
}

interface Managed {
  cid: string;
  target: SetupTarget;
  grant: string;
  session: SetupSession;
  /** The Rome Cloud account of the person who started the setup. */
  startedBy?: string;
  /** The dashboard origin the latest start came from. The OAuth return leg
   *  lands on the instance's public origin; when that is another origin, the
   *  callback sends the guardian back here. */
  returnOrigin?: string;
  /** A redirect state this setup owned, kept past the moment the session stops
   *  advertising it — cancellation erases the URL, and an accepted leg moves the
   *  session off `awaiting-redirect`. Either way the correlation is the only
   *  route back to THIS setup, and without it a repeat delivery reads as a flow
   *  that never started a setup: the caller then falls through to the sign-in
   *  redeem, which shares the OAuth primitive and would race the redemption
   *  already in flight. */
  ownedRedirectState?: string;
}

/** The active-setup key: the addressed connection id, or the connection kind for a
 *  placeholder, joined with the grant. */
function keyOf(idOrKind: string, grant: string): string {
  return `${idOrKind}\u0000${grant}`;
}

/** What a new account of `connectionKind` is keyed by in place of a connection id. A
 *  connection kind never holds the separator, so it names no connection or
 *  placeholder. */
export function anotherAccountKey(connectionKind: string): string {
  return `${connectionKind}\u0001another`;
}

function keyOfTarget(target: SetupTarget, grant: string): string {
  const address =
    target.connectionId ??
    (target.another ? anotherAccountKey(target.connectionKind) : target.connectionKind);
  return keyOf(address, grant);
}

/** The `state` query param carried by a redirect URL — the return-leg
 *  correlation token. Null for a URL that carries none or does not parse (a
 *  redirect with no return correlation is not resumable by state). */
function redirectStateOf(url: string): string | null {
  try {
    return new URL(url).searchParams.get("state");
  } catch {
    return null;
  }
}

export class SetupManager {
  readonly #deps: SetupManagerDeps;
  readonly #byKey = new Map<string, Managed>();
  readonly #byCid = new Map<string, Managed>();
  /** Per-key serialization for start(): the whole lookup/cancel/create sequence
   *  runs to completion before the next start on the same key begins, so two
   *  concurrent `force` starts cannot both cancel the same session and then each
   *  install a fresh one (which would leave two grantable sessions live).
   *  Keyed by `${idOrKind} ${grant}`; entries evict when idle. */
  readonly #startMutex = new KeyedMutex();

  constructor(deps: SetupManagerDeps) {
    this.#deps = deps;
  }

  /** Start a setup for the addressed `(target, grant)`, or re-attach to the one
   *  already running there. `force` cancels a live setup and starts a fresh one.
   *  Serialized per key so the one-active-setup invariant holds under concurrent
   *  starts. A start by someone other than the live setup's `startedBy`
   *  starts a fresh setup, as `force` does, because what the live one showed,
   *  such as a link only its starter may finish, is not theirs. */
  start(
    target: SetupTarget,
    grant: string,
    opts: { force?: boolean; startedBy?: string; returnOrigin?: string } = {},
  ): Promise<SetupStart> {
    const key = keyOfTarget(target, grant);
    return this.#startMutex.runExclusive(key, () => this.#startLocked(key, target, grant, opts));
  }

  async #startLocked(
    key: string,
    target: SetupTarget,
    grant: string,
    opts: { force?: boolean; startedBy?: string; returnOrigin?: string },
  ): Promise<SetupStart> {
    const existing = this.#byKey.get(key);
    if (existing && !existing.session.isTerminal) {
      if (opts.force || existing.startedBy !== opts.startedBy) {
        await this.#cancelManaged(existing);
        // Leave it reachable by cid for a final poll; it is no longer active.
      } else {
        // The guardian is now on the page that re-attached.
        if (opts.returnOrigin) existing.returnOrigin = opts.returnOrigin;
        else delete existing.returnOrigin;
        return { cid: existing.cid, state: existing.session.state, reattached: true };
      }
    }

    const descriptor = this.#deps.registry.getDescriptor(target.connectionKind);
    const fn = descriptor?.grant === grant ? descriptor.auth.setup : undefined;
    if (!fn) throw new NoSetupError(target.connectionKind, grant);

    const cid = randomUUID();
    const session = new SetupSession({
      fn,
      commit: (given, signal) => this.#commit(target, grant, given, signal),
      renewing: target.connectionId !== undefined,
      ...(opts.startedBy ? { startedBy: opts.startedBy } : {}),
    });
    const managed: Managed = {
      cid,
      target,
      grant,
      session,
      ...(opts.startedBy ? { startedBy: opts.startedBy } : {}),
      ...(opts.returnOrigin ? { returnOrigin: opts.returnOrigin } : {}),
    };
    this.#byKey.set(key, managed);
    this.#byCid.set(cid, managed);
    await session.started();
    return { cid, state: session.state, reattached: false };
  }

  /** The current state of a setup by id, or null when unknown. */
  state(cid: string): SetupState | null {
    return this.#byCid.get(cid)?.session.state ?? null;
  }

  /** The id of the live setup addressed by `idOrKind` (a connection id, or a
   *  connection kind for a placeholder) and `grant`, or null when none is active. */
  activeFor(idOrKind: string, grant: string): string | null {
    const managed = this.#byKey.get(keyOf(idOrKind, grant));
    return managed && !managed.session.isTerminal ? managed.cid : null;
  }

  /** The id of the live setup addressed by `idOrKind` and `grant` that
   *  `startedBy` started, or null when none is. A page lists only this one,
   *  because another person's setup may show a link only its starter may
   *  finish. */
  activeStartedBy(idOrKind: string, grant: string, startedBy: string | undefined): string | null {
    const managed = this.#byKey.get(keyOf(idOrKind, grant));
    if (!managed || managed.session.isTerminal) return null;
    return managed.startedBy === startedBy ? managed.cid : null;
  }

  /** Cancel the live setup addressed by `(idOrKind, grant)`, if any, and wait
   *  for it to unwind. Teardown uses this so a revoke cannot be silently undone
   *  by an in-flight setup's terminal write. Answers the state the setup ended
   *  in, which is `done` when its write was already committing, or null when
   *  nothing was active. */
  async cancelActive(idOrKind: string, grant: string): Promise<SetupState | null> {
    const cid = this.activeFor(idOrKind, grant);
    return cid ? ((await this.cancel(cid)) ?? null) : null;
  }

  /** Feed the guardian's answers to a setup awaiting input. */
  provideInput(cid: string, answers: Record<string, string>): Promise<SetupInputOutcome> | null {
    const session = this.#byCid.get(cid)?.session;
    return session ? session.provideInput(answers) : null;
  }

  /** Feed a redirect return-leg payload to a setup awaiting a redirect. */
  provideReturn(cid: string, payload: Record<string, string>): Promise<SetupInputOutcome> | null {
    const session = this.#byCid.get(cid)?.session;
    return session ? session.provideReturn(payload) : null;
  }

  /**
   * Feed a redirect return-leg to whichever setup is suspended at a `redirect`
   * whose URL carries this `state` — the OAuth out-and-back correlation. The
   * browser fully navigates away to the broker and back, so the return leg
   * cannot carry the `cid`; it correlates by the `state` query param the
   * broker echoes.
   *
   * The lookup is a scan (active setups are few; `state` values are 24-byte
   * opaque codes, so a match is unambiguous). Because it resolves ONLY a session
   * still parked at `awaiting-redirect`, the idempotency guarantees fall out for
   * free: once a return leg has resumed a coroutine it is no longer awaiting a
   * redirect, so a double/late delivery finds no live match, and a delivery to a
   * session that already advanced is rejected by the session's own pending-kind
   * guard.
   *
   * A setup keeps its state after that, so the repeat still matches — with
   * `accepted:false` and the setup's current state. Not keeping it would report
   * "no setup owns this", and the callback page treats that as sign-in and
   * redeems the handoff itself. That page now stays put in the system browser,
   * so a plain reload is enough to hit it: mid-redemption the two paths race,
   * and the guardian can be shown a failure while the credential lands.
   *
   * Returns `{ cid, connectionKind, returnOrigin, outcome }` for the setup that owns the state (live,
   * finished, or cancelled), or `null` when none does (unknown/expired, or a
   * flow that never started a setup). `connectionKind` names the connection the leg
   * belongs to, so the browser can return to that connection's own page rather
   * than a fixed destination, on the origin it started from (`returnOrigin`).
   */
  provideReturnByState(
    state: string,
    payload: Record<string, string>,
  ): {
    cid: string;
    connectionKind: string;
    returnOrigin?: string;
    outcome: Promise<SetupInputOutcome>;
  } | null {
    let owner: Managed | null = null;
    for (const managed of this.#byCid.values()) {
      const current = managed.session.state;
      if (current.status === "awaiting-redirect" && redirectStateOf(current.url) === state) {
        // Claim the correlation before resuming: the session is about to leave
        // `awaiting-redirect`, and from then on this retained value is the only
        // thing that can still identify the leg as belonging here.
        managed.ownedRedirectState = state;
        return {
          cid: managed.cid,
          connectionKind: managed.target.connectionKind,
          ...(managed.returnOrigin ? { returnOrigin: managed.returnOrigin } : {}),
          outcome: managed.session.provideReturn(payload),
        };
      }
      if (managed.ownedRedirectState === state) owner = managed;
    }
    if (owner) {
      const current = owner.session.state;
      return {
        cid: owner.cid,
        connectionKind: owner.target.connectionKind,
        ...(owner.returnOrigin ? { returnOrigin: owner.returnOrigin } : {}),
        outcome: Promise.resolve({
          accepted: false,
          reason:
            current.status === "cancelled"
              ? "Setup was cancelled."
              : "This return leg was already delivered.",
          state: current,
        }),
      };
    }
    return null;
  }

  /** Cancel a setup by id. Returns its terminal state, or null when unknown. */
  cancel(cid: string): Promise<SetupState> | null {
    const managed = this.#byCid.get(cid);
    return managed ? this.#cancelManaged(managed) : null;
  }

  /** Preserve ownership of a parked redirect before cancellation erases the URL
   *  from the session's public state. Deliberately in-memory, matching the
   *  lifetime of setup sessions themselves. */
  #cancelManaged(managed: Managed): Promise<SetupState> {
    const current = managed.session.state;
    if (current.status === "awaiting-redirect") {
      const state = redirectStateOf(current.url);
      if (state) managed.ownedRedirectState = state;
    }
    return managed.session.cancel();
  }

  /** The terminal write: hand the setup's grant to `registry.giveGrant`, which mints
   *  the addressed placeholder if needed, persists the credential + profile, and
   *  runs the participant's write — ALL in one transaction, so a failed joined
   *  write rolls the credential (and the mint) back with it rather than leaving a
   *  credential authorized while the setup reports `failed`. Wrapped in the
   *  per-(connection kind, grant) critical section so a competing setup or teardown
   *  cannot interleave; the participant prepares from async reads BEFORE the
   *  transaction, and its write runs as a synchronous participant inside it. */
  async #commit(
    target: SetupTarget,
    grant: string,
    given: SetupGrant,
    signal: AbortSignal,
  ): Promise<SetupCommitted> {
    return this.#deps.registry.withGrantSection(target.connectionKind, grant, async () => {
      // A cancel that landed while the write waited for the section wins, so
      // an abandoned setup leaves nothing behind.
      if (signal.aborted) throw new SetupAbortError();
      const ownAccount = ownAccountOf(
        this.#deps.registry.getDescriptor(target.connectionKind),
        given,
      );
      const joined =
        ownAccount && this.#deps.participant
          ? await this.#deps.participant.prepare({
              platform: platformOf(target.connectionKind),
              accountId: ownAccount,
            })
          : undefined;
      const opts = {
        ...(joined ? { inTx: joined } : {}),
        ...(target.another ? { another: true } : {}),
      };
      let ended: string | undefined;
      const connection = await this.#deps.registry.giveGrant(
        target.connectionKind,
        target.connectionId,
        grant,
        given.credential,
        given.profile,
        {
          ...opts,
          onEnded: (id) => {
            ended = id;
          },
        },
      );
      return { connectionId: connection.id, ...(ended ? { ended } : {}) };
    });
  }
}

/** The account a grant reaches when the account that gave the access is that
 *  same account, as for a signed-in user session, or null for a bot or an
 *  app, whose account is not the one that connected it. */
function ownAccountOf(descriptor: ConnectionDescriptor | null, grant: SetupGrant): string | null {
  const reached = grant.profile ? descriptor?.accountIdOf?.(grant.profile) : null;
  return reached && reached === grant.connectedBy?.id ? reached : null;
}

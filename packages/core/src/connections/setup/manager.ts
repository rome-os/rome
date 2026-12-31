// In-memory connection setup sessions keyed by addressed grant.
//
// One active setup per addressed grant. A setup's start, answers and cancel
// are each a turn of its kind's mailbox, ordered with the grant it ends in and
// with every other command on the kind; the turn only decides, and the setup
// runs on outside it. The key is the connection id the setup
// route resolved (real connection) or the bare connection kind (offerable
// placeholder that has no row yet), joined with the grant. A duplicate start on
// a live setup re-attaches to it; `force` cancels-and-replaces (explicit cancel
// then start begins fresh). Sessions do NOT survive a process restart
// (resurrection is deferred — `ctx.step` keeps the door open). A finished setup
// stays reachable by `cid` for a final poll, but no longer counts as the grant's
// active setup, so the next start begins fresh.
//
// The manager owns the terminal write: when a coroutine returns its grant,
// the manager hands it to `registry.giveGrant`, a turn of the kind's mailbox
// that first checks the setup was not cancelled. `grant` resolves the ADDRESSED connection (never
// blindly `find()[0]`, which could clobber a different connection of the same
// connection kind), mints the placeholder for the offerable flow, persists the
// credential + profile, and runs the write a `ConnectParticipant` joins to an
// own-account connect — ALL in
// one DB transaction. A failed joined write rolls the credential and the mint
// back with it, so a failed grant leaves zero residual state instead of a
// credential authorized while the setup reports `failed`.

import { randomUUID } from "node:crypto";
import { platformOf } from "@rome/api-types/platform";
import type { AddedServices } from "../added-services.js";
import type { ConnectOrigin } from "../connect-origins.js";
import type { GiveGrantOptions, SetupAdmission } from "../registry.js";
import { accessOf } from "../access.js";
import type { MessagingAdapter } from "../messaging/adapter.js";
import type { Connection, ConnectionDescriptor, Credential, ProfileRecord } from "../types.js";
import { SetupAbortError, SetupSession, type SetupInputOutcome } from "./session.js";
import type { ConnectParticipant, SetupCommitted, SetupGrant, SetupState } from "./types.js";

/** The narrow registry surface the manager drives — every real
 *  `ConnectionRegistry` satisfies it structurally, and tests fake it directly. */
export interface SetupRegistry {
  getDescriptor(connectionKind: string): ConnectionDescriptor | null;
  messagingOf(connectionKind: string): MessagingAdapter | null;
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
  /** Runs `work` as a turn of the mailbox of `connectionKind`'s group. */
  inGroup<T>(connectionKind: string, work: () => Promise<T>): Promise<T>;
  /** In a turn: whether the connection a setup for `target` grants into
   *  takes it, after removing an account a disconnect left behind. */
  admitSetup(target: SetupTarget): Promise<SetupAdmission>;
}

export interface SetupManagerDeps {
  registry: SetupRegistry;
  /** Joins each connect signed in as the account that gave the access. */
  participant?: ConnectParticipant;
  /** Saves what a grant keeps of a service the person added. */
  addedServices?: Pick<AddedServices, "save">;
}

/** What a setup addresses: the connection id of the connection it fixes, or
 *  only the connection kind to connect a new one, which its grant mints, so an
 *  abandoned setup leaves no connection behind. */
export interface SetupTarget {
  connectionKind: string;
  connectionId?: string;
}

/** How a return leg was taken, and the dashboard origin to send the
 *  guardian back to. */
export type SetupReturnOutcome = SetupInputOutcome & { returnOrigin?: string };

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

const REFUSED = {
  gone: () => "This account was disconnected. Connect it again from Connections.",
  disconnecting: (label: string) =>
    `${label} is being disconnected. Connect it again once that finishes.`,
  stuck: () =>
    "Rome could not clear this disconnected account. Restart Rome, then connect it again.",
  held: (label: string) =>
    `This Rome already has a ${label} connection. Fix it, or disconnect it first.`,
  stopping: () => "Rome is restarting. Connect again once it is back.",
} as const;

/** Raised when a start fixes a connection being disconnected, or one a
 *  disconnect ended, or connects a new one of a kind that holds one, or comes
 *  after the manager stopped. */
export class SetupRefusedError extends Error {
  constructor(
    readonly why: keyof typeof REFUSED,
    label: string,
  ) {
    super(REFUSED[why](label));
    this.name = "SetupRefusedError";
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
  /** The new address the setup connects an added service to. */
  address?: string;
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
  /** When a setup first took its return leg. */
  returnedAt?: number;
  /** Who started this setup and from which chat: its first start's. A start
   *  that joins it keeps this, so the chat it began in hears how it ended. */
  origin?: ConnectOrigin;
}

/** How a setup starts: `force` cancels a live one first; `origin` is where
 *  Connect was pressed. */
export interface SetupStartOptions {
  force?: boolean;
  startedBy?: string;
  /** The new address of an added service, when a reconnect changes it. */
  address?: string;
  returnOrigin?: string;
  origin?: ConnectOrigin;
}

/** The active-setup key: the addressed connection id, or the connection kind for a
 *  placeholder, joined with the grant. */
function keyOf(idOrKind: string, grant: string): string {
  return `${idOrKind}\u0000${grant}`;
}

/** A fix is keyed by its connection, a new connection by its kind. */
function keyOfTarget(target: SetupTarget, grant: string): string {
  return keyOf(target.connectionId ?? target.connectionKind, grant);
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
  #stopped = false;
  constructor(deps: SetupManagerDeps) {
    this.#deps = deps;
  }

  /** Start a setup for the addressed `(target, grant)`, or re-attach to the one
   *  already running there. `force` cancels a live setup and starts a fresh one.
   *  A start by someone other than the live setup's `startedBy`
   *  starts a fresh setup, as `force` does, because what the live one showed,
   *  such as a link only its starter may finish, is not theirs. So does a
   *  start to another address than the live setup's. Answers once the setup has
   *  reached its first state, such as a form or a link. */
  async start(
    target: SetupTarget,
    grant: string,
    opts: SetupStartOptions = {},
  ): Promise<SetupStart> {
    if (this.#stopped) throw new SetupRefusedError("stopping", target.connectionKind);
    const { managed, reattached } = await this.#deps.registry.inGroup(
      target.connectionKind,
      async () => this.#startInTurn(target, grant, opts),
    );
    // A new setup answers with its first form or link; one joined answers
    // with the form or link it shows, else with the next.
    await (reattached ? managed.session.standing() : managed.session.started());
    return { cid: managed.cid, state: managed.session.state, reattached };
  }

  /** In a turn: join the live setup, or end it and install a fresh one. A
   *  connection being disconnected, or one a disconnect ended, takes no
   *  setup. */
  async #startInTurn(
    target: SetupTarget,
    grant: string,
    opts: SetupStartOptions,
  ): Promise<{ managed: Managed; reattached: boolean }> {
    if (this.#stopped) throw new SetupRefusedError("stopping", target.connectionKind);
    const admission = await this.#deps.registry.admitSetup(target);
    // Checked after the await: `stop()` runs outside the mailbox, and from
    // here to the session's install nothing awaits, so a stop either sees the
    // session or this start sees the stop.
    if (this.#stopped) {
      throw new SetupRefusedError("stopping", target.connectionKind);
    }
    if (!admission.admitted) {
      const descriptor = this.#deps.registry.getDescriptor(target.connectionKind);
      throw new SetupRefusedError(admission.why, descriptor?.label ?? target.connectionKind);
    }
    // Read before a live setup ends: the kind of a service being added is
    // registered only while a setup of it runs.
    const descriptor = this.#deps.registry.getDescriptor(target.connectionKind);
    const fn = descriptor?.grant === grant ? accessOf(descriptor).requestAccess : undefined;
    if (!fn) throw new NoSetupError(target.connectionKind, grant);
    const key = keyOfTarget(target, grant);
    const existing = this.#byKey.get(key);
    if (existing && !existing.session.isTerminal) {
      if (
        opts.force ||
        existing.startedBy !== opts.startedBy ||
        existing.address !== opts.address
      ) {
        // Ended now, and left reachable by cid for a final poll.
        void this.#cancelManaged(existing);
      } else {
        // The guardian is now on the page that joined; where the setup
        // started stays as it was.
        if (opts.returnOrigin) existing.returnOrigin = opts.returnOrigin;
        else delete existing.returnOrigin;
        return { managed: existing, reattached: true };
      }
    }

    const cid = randomUUID();
    const session = new SetupSession({
      fn,
      commit: (given, signal) => this.#commit(managed, given, signal),
      renewing: target.connectionId !== undefined,
      ...(target.connectionId ? { connectionId: target.connectionId } : {}),
      ...(opts.startedBy ? { startedBy: opts.startedBy } : {}),
      ...(opts.address ? { address: opts.address } : {}),
    });
    const managed: Managed = {
      cid,
      target,
      grant,
      session,
      ...(opts.startedBy ? { startedBy: opts.startedBy } : {}),
      ...(opts.address ? { address: opts.address } : {}),
      ...(opts.returnOrigin ? { returnOrigin: opts.returnOrigin } : {}),
      ...(opts.origin ? { origin: opts.origin } : {}),
    };
    this.#byKey.set(key, managed);
    this.#byCid.set(cid, managed);
    return { managed, reattached: false };
  }

  /** In the turn of a disconnect of `connectionId`: end every setup on it. */
  endSetupsOf(connectionId: string): void {
    for (const managed of this.#byKey.values()) {
      if (managed.target.connectionId === connectionId && !managed.session.isTerminal) {
        void this.#cancelManaged(managed);
      }
    }
  }

  /** At shutdown: end every live setup as `cancelled`, interrupting what it
   *  waits on, and refuse every later start. A setup whose grant is already
   *  being written, a replaced one included, ends as that write does; this
   *  resolves once all have ended. */
  async stop(): Promise<void> {
    this.#stopped = true;
    const live = [...this.#byCid.values()].filter((managed) => !managed.session.isTerminal);
    await Promise.all(live.map((managed) => this.#cancelManaged(managed)));
  }

  /** Runs `command` on `managed`'s setup as a turn of its kind's mailbox, and
   *  waits for what it settles outside the turn, since the setup answers only
   *  once it runs on to its next state. */
  async #inTurn<T>(managed: Managed, command: () => Promise<T>): Promise<T> {
    const { settled } = await this.#deps.registry.inGroup(
      managed.target.connectionKind,
      async () => ({ settled: command() }),
    );
    return settled;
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

  /** Feed the guardian's answers to a setup awaiting input. `step` is the
   *  form they answer, as the state showing it numbered it. */
  provideInput(
    cid: string,
    answers: Record<string, string>,
    step?: number,
  ): Promise<SetupInputOutcome> | null {
    const managed = this.#byCid.get(cid);
    if (!managed) return null;
    // The form this answer was sent for: the one its sender names, else the
    // one the setup shows as it arrives.
    const asked = step ?? managed.session.asking;
    return this.#inTurn(managed, () => managed.session.provideInput(answers, asked));
  }

  /** Feed a redirect return-leg payload to a setup awaiting a redirect. */
  provideReturn(cid: string, payload: Record<string, string>): Promise<SetupInputOutcome> | null {
    const managed = this.#byCid.get(cid);
    if (!managed) return null;
    const asked = managed.session.asking;
    return this.#inTurn(managed, () => managed.session.provideReturn(payload, asked));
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
   * Returns `{ cid, connectionKind, outcome }` for the setup that owns the state (live,
   * finished, or cancelled), or `null` when none does (unknown/expired, or a
   * flow that never started a setup). `connectionKind` names the connection the leg
   * belongs to, so the browser can return to that connection's own page rather
   * than a fixed destination, on the origin it started from (the outcome's `returnOrigin`).
   */
  provideReturnByState(
    state: string,
    payload: Record<string, string>,
  ): {
    cid: string;
    connectionKind: string;
    /** When the setup first took a leg; undefined when it never did. */
    returnedAt?: number;
    outcome: Promise<SetupReturnOutcome>;
  } | null {
    let owner: Managed | null = null;
    for (const managed of this.#byCid.values()) {
      const current = managed.session.state;
      if (current.status === "awaiting-redirect" && redirectStateOf(current.url) === state) {
        // Claim the correlation before resuming: the session is about to leave
        // `awaiting-redirect`, and from then on this retained value is the only
        // thing that can still identify the leg as belonging here.
        managed.ownedRedirectState = state;
        managed.returnedAt = Date.now();
        const asked = managed.session.asking;
        return {
          cid: managed.cid,
          connectionKind: managed.target.connectionKind,
          returnedAt: managed.returnedAt,
          outcome: this.#inTurn(managed, () => {
            // Read in the turn that resumes it, after any start before it.
            const { returnOrigin } = managed;
            return managed.session
              .provideReturn(payload, asked)
              .then((outcome) => ({ ...outcome, ...(returnOrigin ? { returnOrigin } : {}) }));
          }),
        };
      }
      if (managed.ownedRedirectState === state) owner = managed;
    }
    if (owner) {
      const answered = owner;
      return {
        cid: answered.cid,
        connectionKind: answered.target.connectionKind,
        returnedAt: answered.returnedAt,
        // Answered in a turn, after every command posted before it.
        outcome: this.#inTurn(answered, async () => {
          const current = answered.session.state;
          return {
            ...(answered.returnOrigin ? { returnOrigin: answered.returnOrigin } : {}),
            accepted: false,
            reason:
              current.status === "cancelled"
                ? "Setup was cancelled."
                : "This return leg was already delivered.",
            state: current,
          };
        }),
      };
    }
    return null;
  }

  /** Cancel a setup by id. Returns its terminal state, or null when unknown. */
  cancel(cid: string): Promise<SetupState> | null {
    const managed = this.#byCid.get(cid);
    return managed ? this.#inTurn(managed, () => this.#cancelManaged(managed)) : null;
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
   *  credential authorized while the setup reports `failed`. The grant is a turn
   *  of the kind's mailbox, and it first checks the setup was not cancelled, so
   *  a cancel that lands before that turn leaves nothing behind. The
   *  participant prepares from async reads BEFORE the turn, and its write runs
   *  as a synchronous participant inside the transaction. */
  async #commit(managed: Managed, given: SetupGrant, signal: AbortSignal): Promise<SetupCommitted> {
    const { target, grant } = managed;
    if (signal.aborted) throw new SetupAbortError();
    const ownAccount = ownAccountOf(this.#deps.registry, target.connectionKind, given);
    const joined =
      ownAccount && this.#deps.participant
        ? await this.#deps.participant.prepare({
            platform: platformOf(target.connectionKind),
            accountId: ownAccount,
          })
        : undefined;
    const { added } = given;
    const { addedServices } = this.#deps;
    if (added && !addedServices) throw new Error("This Rome keeps no added services.");
    const connection = await this.#deps.registry.giveGrant(
      target.connectionKind,
      target.connectionId,
      grant,
      given.credential,
      given.profile,
      {
        inTx: (tx, connectionId) => {
          joined?.(tx);
          if (added) addedServices?.save(tx, target.connectionKind, connectionId, added);
        },
        ...(target.connectionId ? {} : { newConnection: true }),
        wanted: () => managed.session.takeGrant(),
        origin: () => managed.origin,
      },
    );
    const asked = target.connectionId;
    return {
      connectionId: connection.id,
      ...(asked && asked !== connection.id ? { insteadOf: asked } : {}),
    };
  }
}

/** The account a grant reaches when it is the person's own, as for a signed-in
 *  user session, or null for one made for Rome, such as a bot. */
function ownAccountOf(
  registry: Pick<SetupRegistry, "getDescriptor" | "messagingOf">,
  kind: string,
  grant: SetupGrant,
): string | null {
  if (registry.messagingOf(kind)?.whose !== "person" || !grant.profile) return null;
  return registry.getDescriptor(kind)?.accountIdOf?.(grant.profile) || null;
}

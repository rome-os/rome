// Watching the connected mailboxes of a kind for new mail, each by itself. Rome Cloud's gateway
// for the kind says in the relay mailbox that a mailbox changed, and not what
// changed. So each request, and each check, reads from where the last read
// stopped, and the events are kept in one transaction with the new position: a
// request lost or sent twice does no harm. Gmail's and Outlook's own parts are
// in gmail/watch.ts and outlook/watch.ts. Contract: docs/architecture/mail-watch.md.

import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { cloudBearer } from "../instance/instance-identity.js";
import { createLogger } from "../logger.js";
import type { ConnectorEvent } from "./connectors/tool.js";
import { headerOf, type MailboxAnswer, type MailboxDelivery } from "./mailbox.js";
import type { ConnectionRegistry } from "./registry.js";
import type { Actor } from "./types.js";

const log = createLogger("mail-watch");

export type MailKind = "google" | "microsoft";

/** The topic each kind's new mail is published on. */
export const MAIL_TOPICS: Record<MailKind, string> = {
  google: "provider:event:google.gmail_new_message",
  microsoft: "provider:event:microsoft.outlook_new_message",
};

/** The event a new mail raises, as the kinds' descriptors declare it. */
export const NEW_MAIL = "new_mail";

/** The Connector's id. Routines can match an event's publisher, so it is part of the topic's contract. */
export const MAIL_PUBLISHER = "connector";

/** The gateway keeps a watch for a day, so one failed renewal, or two, ends nothing. */
const CHECK_INTERVAL_MS = 6 * 60 * 60_000;
const FIRST_CHECK_MS = 60_000;
const GATEWAY_TIMEOUT_MS = 30_000;
/** Pages read in one go. The next request or check reads on. */
const MAX_PAGES = 50;

/** What is kept of one watched mailbox. */
export interface MailWatchState<Position = unknown> {
  connectionId: string;
  /** How the gateway names the mailbox, in lower case. */
  mailbox: string;
  emailAddress: string;
  /** What the gateway signs its requests with. */
  secret: string;
  position: Position;
  /** What the Actor needs to renew the watch at the service. */
  subscription?: Record<string, string>;
}

export interface MailWatchStore {
  list(kind: MailKind): MailWatchState[];
  /** Keeps the one state of its connection. */
  put(kind: MailKind, state: MailWatchState): void;
  remove(kind: MailKind, connectionId: string): void;
}

/** New mail that one page of changes told of, and where to read on after it. */
export interface MailChanges<Position> {
  mails: { messageId: string; [field: string]: unknown }[];
  position: Position;
}

/** One GET of the connection's Actor. */
export type MailRead = (
  path: string,
  query?: Record<string, string | number>,
) => Promise<{ status: number; data: Record<string, unknown> }>;

/** What a kind adds to the shared watch. */
export interface MailWatchKind<Position> {
  kind: MailKind;
  label: string;
  /** Who runs the service, as a refusal names it. */
  company: string;
  /** The first word of each refusal's name, as in `gmail_not_connected`. */
  code: string;
  /** The gateway's name for a mailbox, in what it answers and in an event. */
  mailboxField: "emailAddress" | "mailboxId";
  signatureHeader: string;
  granted(scopes: unknown): boolean;
  /** Where the mailbox's own address is read, and how. */
  profile: { path: string; address(data: unknown): string | null };
  /** Where reading starts, from what the Actor's `watch` answered. */
  start(watched: Record<string, unknown>, now: number): Position;
  /** What the Actor's next `watch` takes of this one. */
  renewal?(watched: Record<string, unknown>): Record<string, string>;
  /** What is new in the inbox since `position`, a page at a time. Throws when it cannot be read. */
  changes(read: MailRead, position: Position, now: number): AsyncIterable<MailChanges<Position>>;
}

export interface MailWatchDeps {
  gatewayUrl: string;
  connections: Pick<ConnectionRegistry, "find" | "grantOf">;
  store: MailWatchStore;
  /** Where the gateway posts to; null while this Rome has no relay mailbox. */
  endpointUrl(): Promise<string | null>;
  /** Keeps the relay mailbox drained until the function it returns is called. */
  claimMailbox(): () => void;
  /** Runs `write` in one transaction. */
  transaction(write: () => void): void;
  /** Publishes in the transaction that is open. */
  publish(connectionId: string, event: ConnectorEvent): void;
  bearer?: () => Promise<string | null>;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/** Whether the mailbox can be watched now, and whose it is. */
export type MailWatchStatus =
  | { status: "ready"; account: string }
  | { status: "not_connected" | "no_relay" | "error"; reason: string };

export type MailWatchAnswer = { ok: true; subscription: string } | { ok: false; error: string };

export type MailWatch = ReturnType<typeof createMailWatch>;

class Refused extends Error {
  constructor(
    message: string,
    /** The person disconnected it, or never connected it. */
    readonly gone = false,
  ) {
    super(message);
  }
}

export const NO_RELAY =
  "This Rome has no relay mailbox, so outside events cannot reach it. Connect it to Rome Cloud, or fix Relay health in Settings.";

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function signedWith(secret: string, body: Uint8Array, signature: string | undefined): boolean {
  if (!signature || !/^[0-9a-f]{64}$/.test(signature)) return false;
  const expected = createHmac("sha256", secret).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(signature, "hex"));
}

/** Runs a task after those before it, for no caller. */
type InTurn = <T>(task: () => Promise<T>) => Promise<T>;

/** Watches the mailbox of one connection. */
function watchMailbox<Position>(
  own: MailWatchKind<Position>,
  deps: MailWatchDeps,
  connectionId: string,
  inTurn: InTurn,
  isStarted: () => boolean,
) {
  const { kind, label, code } = own;
  const { store } = deps;
  const bearer = deps.bearer ?? cloudBearer;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const now = deps.now ?? (() => Date.now());
  const stateOf = () =>
    store.list(kind).find((state) => state.connectionId === connectionId) as
      | MailWatchState<Position>
      | undefined;

  let release: (() => void) | undefined;
  /** Holds the relay mailbox while there is a mailbox to hear of. */
  const claim = () => {
    if (isStarted() && stateOf()) release ??= deps.claimMailbox();
    else {
      release?.();
      release = undefined;
    }
  };

  const broken = (why = `${label} needs reconnecting`) =>
    new Refused(
      `${code}_connection_broken: ${why}. Ask the guardian to reconnect ${label} in Settings → Connections.`,
    );
  const unavailable = (why: string) => new Refused(`${code}_watch_unavailable: ${why}`);

  /** What a refusal of the gateway or the service means, in words an agent can act on. */
  const refusalOf = (status: number, body: Record<string, unknown> | null): Refused => {
    const error = typeof body?.error === "string" ? body.error : `http_${status}`;
    switch (error) {
      case "bad_user_token":
        return broken(`${own.company} refused this Rome's token`);
      case "no_gmail_access":
        return new Refused(
          `${code}_not_connected: This ${own.company} account has no mailbox this connection can read. Ask the guardian to reconnect ${label} to grant it.`,
        );
      case "invalid_token":
        return unavailable("Rome Cloud did not accept this Rome. Link it again in Settings.");
      case "gateway_unconfigured":
        return unavailable(
          `Rome Cloud has not set up ${label} announcements yet. New mail cannot be followed until it does.`,
        );
      case "gmail_watch_refused":
      case "graph_subscription_refused":
        return unavailable(
          `${own.company} refused to announce this mailbox (${status}). Try again later.`,
        );
      default:
        return unavailable(
          `Rome's ${own.company} service answered ${status || "nothing"} (${error}). Try again later.`,
        );
    }
  };

  /** The connected mailbox. Throws a {@link Refused} when there is none to read. */
  const connected = async (): Promise<Actor> => {
    const connection = deps.connections
      .find(kind)
      .find((each) => each.id === connectionId && each.state() !== null);
    if (!connection) throw new Refused(`${code}_not_connected: ${label} is not connected.`, true);
    const { act } = connection;
    if (connection.state() !== "working" || !act) throw broken();
    if (!own.granted((await deps.connections.grantOf(connectionId))?.profile?.scopes))
      throw new Refused(
        `${code}_not_connected: ${label} is connected without read permission. Ask the guardian to reconnect ${label} to grant it.`,
      );
    return act;
  };

  /** The Actor's `watch`: the connection's token stays there. */
  const callWatch = async (
    act: Actor,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown> & { mailbox: string }> => {
    const instanceToken = await bearer();
    if (!instanceToken) throw unavailable("This Rome is not linked to Rome Cloud.");
    const answer = (await act
      .invoke({
        operation: "watch",
        input: { gatewayUrl: deps.gatewayUrl, instanceToken, ...input },
      })
      .catch((error: unknown) => {
        log.warn("mail watch failed", { kind, error: messageOf(error) });
        throw refusalOf(0, null);
      })) as { ok: boolean; status?: number; body?: Record<string, unknown> | null };
    if (!answer.ok) throw refusalOf(answer.status ?? 0, answer.body ?? null);
    const watched = answer as Record<string, unknown>;
    return { ...watched, mailbox: String(watched[own.mailboxField]).toLowerCase() };
  };

  /** Has the gateway pass a mailbox's changes on no more. The service's own watch
   *  lapses by itself: another Rome on the same mailbox may share it. */
  const stopAtGateway = async (mailbox: string): Promise<void> => {
    // The mailbox was connected again, and its new connection hears of it now.
    if (store.list(kind).some((s) => s.connectionId !== connectionId && s.mailbox === mailbox))
      return;
    try {
      const instanceToken = await bearer();
      if (!instanceToken) throw new Error("not linked to Rome Cloud");
      const response = await fetchImpl(new URL("/v1/watch", deps.gatewayUrl), {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${instanceToken}`,
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        },
        cache: "no-store",
        body: JSON.stringify({ [own.mailboxField]: mailbox }),
        signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
    } catch (error) {
      log.warn("watch of a former mailbox not stopped", { kind, error: messageOf(error) });
    }
  };

  /** Starts the watch, or renews it, with the address the relay mailbox has now. */
  const subscribe = async (): Promise<"created" | "existing"> => {
    const act = await connected();
    const depositUrl = await deps.endpointUrl();
    if (!depositUrl) throw new Refused(NO_RELAY);
    const before = stateOf();
    const depositSecret = before?.secret ?? randomBytes(32).toString("hex");
    const at = now();
    const watched = await callWatch(act, { depositUrl, depositSecret, ...before?.subscription });
    const { mailbox } = watched;
    if (before && before.mailbox !== mailbox) await stopAtGateway(before.mailbox);
    const same = before?.mailbox === mailbox;
    store.put(kind, {
      connectionId,
      mailbox,
      emailAddress: String(watched.emailAddress).toLowerCase(),
      secret: depositSecret,
      position: same ? before.position : own.start(watched, at),
      ...(own.renewal ? { subscription: own.renewal(watched) } : {}),
    });
    claim();
    return same ? "existing" : "created";
  };

  /** Publishes what is new since the last read. Throws when it cannot be read. */
  const readNew = async (): Promise<void> => {
    const act = await connected();
    const state = stateOf();
    if (!state) return;
    const read: MailRead = async (path, query) => {
      const { status, data } = (await act.invoke({
        operation: "read",
        input: { path, ...(query ? { query } : {}) },
      })) as { status: number; data: unknown };
      return { status, data: (data ?? {}) as Record<string, unknown> };
    };
    const { mailbox, emailAddress } = state;
    let pages = 0;
    for await (const { mails, position } of own.changes(read, state.position, now())) {
      deps.transaction(() => {
        for (const mail of mails) {
          deps.publish(connectionId, {
            name: NEW_MAIL,
            id: `${kind}:${mailbox}:${mail.messageId}`,
            data: { [own.mailboxField]: mailbox, emailAddress, ...mail },
          });
        }
        store.put(kind, { ...state, position });
      });
      if (mails.length > 0) log.info("new mail", { kind, mails: mails.length });
      if (++pages === MAX_PAGES) break;
    }
  };

  /** Renews the watch, and reads what no request told of. Ends it once nothing is connected. */
  const check = () =>
    inTurn(async () => {
      if (!isStarted()) return;
      try {
        // A gateway that cannot renew may announce nothing either, so the read matters more then.
        await subscribe().catch((error: unknown) => {
          if (error instanceof Refused && error.gone) throw error;
          log.warn("mail watch not renewed", { kind, error: messageOf(error) });
        });
        await readNew();
      } catch (error) {
        const state = stateOf();
        if (error instanceof Refused && error.gone) {
          if (!state) return;
          await stopAtGateway(state.mailbox);
          store.remove(kind, connectionId);
          claim();
        } else log.warn("mail not read", { kind, error: messageOf(error) });
      }
    });

  let address: string | undefined;
  const accountOf = async (act: Actor) => {
    const state = stateOf();
    if (state) return state.emailAddress;
    if (!address) {
      const { data } = (await act.invoke({
        operation: "read",
        input: { path: own.profile.path },
      })) as { data: unknown };
      const of = own.profile.address(data);
      if (!of) throw new Error(`${label} did not say which mailbox is connected.`);
      address = of.toLowerCase();
    }
    return address;
  };

  return {
    claim,

    /** For a connection that was made, fixed or removed. */
    check,

    /** Checks whether the mailbox is watched, or watches it: what a follow or a wait asks for. */
    async ensure(dryRun: boolean): Promise<MailWatchAnswer> {
      try {
        if (dryRun) {
          const act = await connected();
          if (!(await deps.endpointUrl())) throw new Refused(NO_RELAY);
          const { mailbox } = await callWatch(act, { dryRun: true });
          return {
            ok: true,
            subscription: stateOf()?.mailbox === mailbox ? "active" : "inactive",
          };
        }
        return await inTurn(async () => {
          const subscription = await subscribe();
          // A new watch has nothing to catch up on.
          if (subscription === "existing")
            await readNew().catch((error: unknown) =>
              log.warn("catch-up read failed", { kind, error: messageOf(error) }),
            );
          return { ok: true, subscription };
        });
      } catch (error) {
        return { ok: false, error: messageOf(error) };
      }
    },

    async status(): Promise<MailWatchStatus> {
      const mailbox = await connected().catch(() => null);
      if (!mailbox)
        return {
          status: "not_connected",
          reason: `${label} is not connected. Connect it in Settings → Connections.`,
        };
      if (!(await deps.endpointUrl())) return { status: "no_relay", reason: NO_RELAY };
      try {
        return { status: "ready", account: await accountOf(mailbox) };
      } catch (error) {
        return {
          status: "error",
          reason: `${label} did not say which account is connected: ${messageOf(error)}`,
        };
      }
    },

    /** Whether the gateway signed a request with this mailbox's secret. */
    signed(bytes: Uint8Array, signature: string | undefined): boolean {
      const state = stateOf();
      return state !== undefined && signedWith(state.secret, bytes, signature);
    },

    /**
     * Takes one request of the gateway, already known to be signed. The relay mailbox holds the requests
     * behind one it sends again, so only a read that may work in seconds asks
     * for that. What is missed otherwise is read by the next request or check.
     */
    async receive(bytes: Uint8Array): Promise<MailboxAnswer> {
      return inTurn(async () => {
        let request: { resubscribe?: unknown } | null;
        try {
          request = JSON.parse(new TextDecoder().decode(bytes)) as typeof request;
        } catch {
          return "rejected";
        }
        try {
          await connected();
          // Graph wants the subscription renewed.
          if (request?.resubscribe === true)
            await subscribe().catch((error: unknown) =>
              log.warn("mail watch not renewed", { kind, error: messageOf(error) }),
            );
          await readNew();
          return "taken";
        } catch (error) {
          log.warn("mail watch request not read", { kind, error: messageOf(error) });
          // Refused, or found broken by this read: asking again soon cannot help.
          return connected().then(
            () => (error instanceof Refused ? "taken" : "not_yet"),
            () => "taken",
          );
        }
      });
    },
  };
}

/** Create it at boot: what it publishes reaches routines in the async context it is created in. */
export function createMailWatch<Position>(own: MailWatchKind<Position>, deps: MailWatchDeps) {
  const { kind, label, code } = own;
  let started = false;
  let timers: ReturnType<typeof setTimeout>[] = [];

  // Everything that moves a position or changes a watch takes turns, and runs
  // for no caller: a wait's agent turn must not carry on into the routines it wakes.
  const outside = AsyncLocalStorage.snapshot();
  let queue: Promise<unknown> = Promise.resolve();
  const inTurn: InTurn = (task) => {
    const next = outside(() => queue.then(task));
    queue = next.catch(() => undefined);
    return next;
  };

  type Mailbox = ReturnType<typeof watchMailbox<Position>>;
  const mailboxes = new Map<string, Mailbox>();
  const mailboxOf = (connectionId: string): Mailbox => {
    const known = mailboxes.get(connectionId);
    if (known) return known;
    const mailbox = watchMailbox(own, deps, connectionId, inTurn, () => started);
    mailboxes.set(connectionId, mailbox);
    return mailbox;
  };
  const connected = () =>
    deps.connections
      .find(kind)
      .filter((c) => c.state() !== null)
      .map(({ id }) => mailboxOf(id));
  const watched = () => deps.store.list(kind).map(({ connectionId }) => mailboxOf(connectionId));

  /** The connected ones first, so a mailbox connected again is heard of throughout. */
  const check = async () => {
    await Promise.all([...new Set([...connected(), ...watched()])].map((each) => each.check()));
  };

  return {
    kind,
    label,
    topic: MAIL_TOPICS[kind],

    /** Call it once routines listen: a mail read before that would reach none of them. */
    start(): void {
      started = true;
      for (const mailbox of watched()) mailbox.claim();
      timers = [setTimeout(check, FIRST_CHECK_MS), setInterval(check, CHECK_INTERVAL_MS)];
      for (const timer of timers) timer.unref?.();
    },
    stop(): void {
      started = false;
      for (const timer of timers) clearTimeout(timer);
    },

    /** For a connection that was made, fixed or removed. */
    check,

    /** Checks whether the mailboxes are watched, or watches them. One that cannot
     *  be watched keeps nobody from the others. */
    async ensure(dryRun: boolean): Promise<MailWatchAnswer> {
      const all = connected();
      if (all.length === 0)
        return { ok: false, error: `${code}_not_connected: ${label} is not connected.` };
      const answers = await Promise.all(all.map((mailbox) => mailbox.ensure(dryRun)));
      return answers.find(({ ok }) => ok) ?? answers[0]!;
    },

    async status(): Promise<MailWatchStatus> {
      const all = await Promise.all(connected().map((mailbox) => mailbox.status()));
      const ready = all.flatMap((each) => (each.status === "ready" ? [each.account] : []));
      if (ready.length > 0) return { status: "ready", account: ready.join(", ") };
      return (
        all[0] ?? {
          status: "not_connected",
          reason: `${label} is not connected. Connect it in Settings → Connections.`,
        }
      );
    },

    /** Takes one request of the gateway, for the mailbox whose secret signed it. */
    async receive({ headers, body }: MailboxDelivery): Promise<MailboxAnswer> {
      if (!started) return "not_yet";
      const all = watched();
      if (all.length === 0) return "taken";
      const bytes = body ?? new Uint8Array(0);
      const signature = headerOf(headers, own.signatureHeader);
      const mailbox = all.find((each) => each.signed(bytes, signature));
      if (mailbox && connected().includes(mailbox)) return mailbox.receive(bytes);
      if (mailbox) {
        // Its connection is gone; the mailbox may be connected again.
        await check();
        return "taken";
      }
      log.warn("mail watch request with a bad signature", { kind });
      return "rejected";
    },
  };
}

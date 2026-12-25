// Asks Connections for the new mail of every connected mailbox, whether or not anyone
// follows it: routines and event waits listen for it and ask for nothing themselves.
// Contract: docs/architecture/mail-watch.md.

import { Cause, Effect, Fiber, Option, Queue, Result } from "effect";
import type {
  Connection,
  Connections,
  HeldConnections,
  NotRun,
} from "../connections/connection-layer/connections.js";
import { sameAccount } from "../connections/connection-layer/following.js";
import { type PullConnections, pullOf } from "../connections/pull-actions.js";
import { NO_RELAY } from "../connections/posted-events.js";
import type { NoAnswer } from "../connections/service-adapter.js";
import { createLogger } from "../logger.js";
import type { MailAnswer, MailSource, MailStatus } from "./watch-sources.js";

const log = createLogger("new-mail");

/** How long it waits after a mailbox could not be subscribed to: twice as long each time. */
const AGAIN_MS = 60_000;
const LONGEST_MS = 60 * 60_000;
const ADDRESS_MS = 30_000;

interface Mailbox extends Pick<MailSource, "kind" | "label"> {
  service: string;
  /** What its new mail is published on. */
  topic: string;
}

/** The services whose new mail Rome asks for. */
export const MAILBOXES: readonly Mailbox[] = [
  {
    kind: "google",
    service: "gmail",
    label: "Gmail",
    topic: "provider:event:gmail.new_message",
  },
  {
    kind: "microsoft",
    service: "outlook",
    label: "Outlook",
    topic: "provider:event:outlook.new_message",
  },
];

/** The one subscription to an account's new mail, whoever asks for it. */
export const newMailOf = ({ service, account }: Pick<Connection, "service" | "account">) => ({
  id: `core:new-mail:${service}:${account.toLowerCase()}`,
  service,
  account,
  event: "new_message",
  args: {},
});

export interface NewMailDeps {
  connections: Pick<Connections, "list" | "subscribe">;
  /** Whether the subscription is stored. One that is needs no more asking: Connections
   *  follows it by itself. */
  subscribed(id: string): boolean;
  mailboxes: PullConnections;
  held: Pick<HeldConnections, "all">;
  /** The URL of Rome's relay mailbox. Null while there is none. */
  relayUrl(): Promise<string | null>;
}

export class NewMail {
  readonly #changed = Effect.runSync(Queue.sliding<void>(1));
  #running?: Fiber.Fiber<never>;
  /** The address each mailbox gave last, by connection, for while it cannot say. */
  readonly #addresses = new Map<string, { address: string; turn: number }>();
  #turns = 0;

  constructor(private readonly deps: NewMailDeps) {}

  /** Call it once `Connections` follows. */
  start(): void {
    this.#running ??= Effect.runFork(this.#keepSubscribed());
  }

  async stop(): Promise<void> {
    if (this.#running) await Effect.runPromise(Fiber.interrupt(this.#running));
  }

  /** For a connection that was made, fixed or renewed. */
  changed(): void {
    Queue.offerUnsafe(this.#changed, undefined);
  }

  /** Each connected mailbox, and one that is not connected for a service without any. */
  sources(): MailSource[] {
    const held = this.deps.held.all();
    return MAILBOXES.flatMap((mailbox): MailSource[] => {
      const { kind, label } = mailbox;
      const connected = held.filter((each) => each.kind === kind);
      if (connected.length === 0)
        return [
          {
            kind,
            label,
            ensure: (dryRun) => this.ensure(mailbox, { dryRun }),
            status: async () => this.#notConnected(label),
          },
        ];
      const name = nameIn(connected, label);
      return connected.map(({ connectionId, account }) => ({
        kind,
        label,
        connectionId,
        address: this.#addresses.get(connectionId)?.address ?? account.toLowerCase(),
        ensure: (dryRun) => this.ensure(mailbox, { account, dryRun }),
        status: () => this.#statusOf(connectionId, label, name(account)),
      }));
    });
  }

  #notConnected(label: string): MailStatus {
    return {
      status: "not_connected",
      reason: `${label} is not connected. Connect it in Settings → Connections.`,
    };
  }

  async #statusOf(connectionId: string, label: string, name: string): Promise<MailStatus> {
    const pull = await pullOf(this.deps.mailboxes, connectionId);
    if (!pull)
      return name === label
        ? this.#notConnected(label)
        : {
            status: "not_connected",
            reason: `${name} needs reconnecting. Reconnect it in Settings → Connections.`,
          };
    if (!(await this.deps.relayUrl())) return { status: "no_relay", reason: NO_RELAY };
    try {
      const turn = ++this.#turns;
      const account = await pull.address(AbortSignal.timeout(ADDRESS_MS));
      // One asked later knows it better.
      if (turn > (this.#addresses.get(connectionId)?.turn ?? 0))
        this.#addresses.set(connectionId, { address: account, turn });
      return { status: "ready", account };
    } catch (error) {
      return {
        status: "error",
        reason: `${name} did not say which account is connected: ${messageOf(error)}`,
      };
    }
  }

  /**
   * Subscribes to the new mail of `account`, or with `dryRun` only says whether Rome has.
   * Without an account it is the service's only one. With several, a `dryRun` answers for
   * all of them, and a subscription is refused, as is a name that several have.
   */
  async ensure(
    { service, label }: Mailbox,
    { account, dryRun }: { account?: string; dryRun: boolean },
  ): Promise<MailAnswer> {
    const all = this.deps.connections.list().filter((each) => each.service === service);
    const meant =
      account === undefined ? all : all.filter((each) => sameAccount(each.account, account));
    const [connection] = meant;
    if (!connection)
      return { ok: false, error: `${service}_not_connected: ${label} is not connected.` };
    if (meant.length > 1 && !(dryRun && account === undefined))
      return {
        ok: false,
        error: `${label} has more than one account, so name the one it is about: ${meant.map((each) => each.account).join(", ")}.`,
      };
    // One that is broken does not decide for the others when all are asked about.
    const working = meant.filter(({ state }) => state === "working");
    if (working.length === 0) {
      const name = nameIn(all, label)(connection.account);
      return {
        ok: false,
        error: `${service}_connection_broken: ${name} needs reconnecting. Ask the guardian to reconnect ${name} in Settings → Connections.`,
      };
    }
    const there = working.every((each) => this.deps.subscribed(newMailOf(each).id));
    if (dryRun) return { ok: true, subscription: there ? "active" : "inactive" };
    const answer = await Effect.runPromise(Effect.result(this.#subscribe(connection)));
    // A pass during this call took the mailbox for subscribed to.
    if (Result.isFailure(answer)) this.changed();
    return Result.isSuccess(answer)
      ? { ok: true, subscription: there ? "existing" : "created" }
      : { ok: false, error: messageOf(answer.failure) };
  }

  #subscribe(connection: Connection): Effect.Effect<void, NotRun | NoAnswer> {
    const { id, ...to } = newMailOf(connection);
    return this.deps.connections.subscribe(id, to);
  }

  #keepSubscribed(): Effect.Effect<never> {
    /** Whether every mailbox that works is subscribed to. */
    const pass = Effect.gen({ self: this }, function* () {
      let all = true;
      for (const connection of this.deps.connections.list()) {
        const { service, account, state } = connection;
        if (state !== "working" || !MAILBOXES.some((each) => each.service === service)) continue;
        if (this.deps.subscribed(newMailOf(connection).id)) continue;
        const answer = yield* Effect.result(this.#subscribe(connection));
        if (Result.isSuccess(answer)) continue;
        all = false;
        log.warn("new mail not subscribed to", {
          service,
          account,
          error: messageOf(answer.failure),
        });
      }
      return all;
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.sync(() => {
              log.error("new mail not subscribed to", { error: String(Cause.squash(cause)) });
              return false;
            }),
      ),
    );
    return Effect.gen({ self: this }, function* () {
      let wait = AGAIN_MS;
      for (;;) {
        // Before the pass, so that a change during it causes another.
        yield* Queue.clear(this.#changed);
        if (yield* pass) {
          wait = AGAIN_MS;
          yield* Queue.take(this.#changed);
          continue;
        }
        const changed = yield* Effect.timeoutOption(Queue.take(this.#changed), wait);
        wait = Option.isSome(changed) ? AGAIN_MS : Math.min(wait * 2, LONGEST_MS);
      }
    });
  }
}

/** How a mailbox of the service is called: with its account where there are several. */
const nameIn = (mailboxes: readonly unknown[], label: string) => (account: string) =>
  mailboxes.length > 1 ? `${label} (${account})` : label;

/** A `NoAnswer` has no words of its own: its cause says what went wrong. */
function messageOf(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.message || (error.cause ? messageOf(error.cause) : "no answer");
}

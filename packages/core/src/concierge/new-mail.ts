// Asks Connections for the new mail of every connected mailbox, whether or not anyone
// follows it: routines and event waits listen for it and ask for nothing themselves.
// Contract: docs/architecture/mail-watch.md.

import { Cause, Effect, Fiber, Option, Queue, Result } from "effect";
import type {
  Connection,
  Connections,
  NotRun,
} from "../connections/connection-layer/connections.js";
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

interface Mailbox extends Pick<MailSource, "kind" | "label" | "topic"> {
  service: string;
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
  /** The URL of Rome's relay mailbox. Null while there is none. */
  relayUrl(): Promise<string | null>;
}

export class NewMail {
  readonly #changed = Effect.runSync(Queue.sliding<void>(1));
  #running?: Fiber.Fiber<never>;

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

  /** Each mailbox, as a follow and an event wait ask for it. */
  sources(): MailSource[] {
    return MAILBOXES.map((mailbox) => {
      const { kind, label, topic } = mailbox;
      let address: { of: string; text: string } | undefined;
      const addressOf = async (id: string, read: (signal: AbortSignal) => Promise<string>) => {
        if (address?.of !== id)
          address = { of: id, text: await read(AbortSignal.timeout(ADDRESS_MS)) };
        return address.text;
      };
      return {
        kind,
        label,
        topic,
        ensure: (dryRun) => this.#ensure(mailbox, dryRun),
        status: async (): Promise<MailStatus> => {
          const connection = this.deps.mailboxes
            .all()
            .find((each) => each.connectionKind === kind && each.state() === "working");
          const pull = connection && (await pullOf(this.deps.mailboxes, connection.id));
          if (!pull)
            return {
              status: "not_connected",
              reason: `${label} is not connected. Connect it in Settings → Connections.`,
            };
          if (!(await this.deps.relayUrl())) return { status: "no_relay", reason: NO_RELAY };
          try {
            return {
              status: "ready",
              account: await addressOf(connection.id, (signal) => pull.address(signal)),
            };
          } catch (error) {
            return {
              status: "error",
              reason: `${label} did not say which account is connected: ${messageOf(error)}`,
            };
          }
        },
      };
    });
  }

  /** Subscribes to the mailbox's new mail, or with `dryRun` only says whether Rome has. */
  async #ensure({ service, label }: Mailbox, dryRun: boolean): Promise<MailAnswer> {
    const connection = this.deps.connections.list().find((each) => each.service === service);
    if (!connection)
      return { ok: false, error: `${service}_not_connected: ${label} is not connected.` };
    const wanted = newMailOf(connection);
    const there = this.deps.subscribed(wanted.id);
    if (connection.state !== "working")
      return {
        ok: false,
        error: `${service}_connection_broken: ${label} needs reconnecting. Ask the guardian to reconnect ${label} in Settings → Connections.`,
      };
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

/** A `NoAnswer` has no words of its own: its cause says what went wrong. */
function messageOf(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.message || (error.cause ? messageOf(error.cause) : "no answer");
}

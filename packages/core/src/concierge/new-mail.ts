// Listens for the new mail of each mailbox that someone follows, so that its service sends
// it. The mail itself is owed to the Concierge, which gets it from Events
// (mail-subscriptions.ts). Contract: docs/architecture/mail-watch.md.

import type {
  Connections,
  HeldConnection,
  HeldConnections,
  Status,
} from "../connections/connection-layer/connections.js";
import { type PullConnections, pullOf } from "../connections/pull-actions.js";
import { NO_RELAY } from "../connections/posted-events.js";
import { createLogger } from "../logger.js";
import type { MailAnswer, MailSource, MailStatus } from "./watch-sources.js";

const log = createLogger("new-mail");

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

/** One mailbox that someone follows. */
export interface FollowedMailbox {
  /** The kind of its connection. */
  source: string;
  /** Its own address. Left out, it is every mailbox of the kind. */
  target?: string;
}

export interface NewMailDeps {
  connections: Pick<Connections, "listen">;
  /** The mailboxes that someone follows now. */
  followed(): Promise<readonly FollowedMailbox[]>;
  mailboxes: PullConnections;
  held: Pick<HeldConnections, "all">;
  /** Whether the service sends the connection's new mail already, as from before a restart. */
  watched(connectionId: string): boolean;
  /** The URL of Rome's relay mailbox. Null while there is none. */
  relayUrl(): Promise<string | null>;
}

const newMailOf = ({ service, account }: Pick<HeldConnection, "service" | "account">) => ({
  service,
  account,
  event: "new_message",
  args: {},
});

export class NewMail {
  /** The mailboxes it listens to, by connection. */
  readonly #listening = new Map<string, { account: string; stop: () => void }>();
  /** Empty until `start`. */
  #followed: readonly FollowedMailbox[] = [];
  #reads = 0;
  /** The read that `#followed` is from. */
  #readAt = 0;
  /** The address each mailbox gave last, by connection, for while it cannot say. */
  readonly #addresses = new Map<string, { address: string; turn: number }>();
  #turns = 0;

  constructor(private readonly deps: NewMailDeps) {}

  /** Await it before `Connections` starts, which ends at the service what nobody listens to.
   *  Nothing stops it: a Rome that shuts down still wants the mail. */
  start(): Promise<void> {
    return this.followsChanged();
  }

  /** For a follow that was made, changed or ended. */
  async followsChanged(): Promise<void> {
    const read = ++this.#reads;
    const followed = await this.deps.followed();
    // One that began later knows them better.
    if (read < this.#readAt) return;
    this.#readAt = read;
    this.#followed = followed;
    this.changed();
  }

  /** For a connection that was made, fixed, renewed or ended. What it stops and starts again
   *  in one turn, as for an account with a new name, asks the service for nothing. */
  changed(): void {
    const wanted = new Map(this.#wanted().map((each) => [each.connectionId, each]));
    for (const [id, { account, stop }] of this.#listening) {
      if (wanted.get(id)?.account === account) continue;
      stop();
      this.#listening.delete(id);
    }
    for (const [id, mailbox] of wanted) {
      if (this.#listening.has(id)) continue;
      const { service, account } = mailbox;
      const status = (now: Status) => {
        if (now.state === "broken")
          log.warn("new mail of a followed mailbox does not come", {
            service,
            account,
            reason: now.reason,
          });
      };
      const stop = this.deps.connections.listen(newMailOf(mailbox), { status });
      this.#listening.set(id, { account, stop });
    }
  }

  /** The connected mailboxes that someone follows. */
  #wanted(): HeldConnection[] {
    const wanted = new Set<HeldConnection>();
    const held = this.deps.held.all();
    for (const { source, target } of this.#followed) {
      const mailboxes = held.filter(({ kind }) => kind === source);
      for (const each of target === undefined ? mailboxes : this.#at(target, mailboxes))
        wanted.add(each);
    }
    return [...wanted];
  }

  /** The mailbox with this address. After a boot none has said its own yet, and an account's
   *  name can be another's address. So until a mailbox says, it is taken by its name, and one
   *  that is watched already is kept: a watch ended on a guess loses mail. When none has the
   *  name, it can be any of them. */
  #at(target: string, mailboxes: HeldConnection[]): HeldConnection[] {
    const address = target.toLowerCase();
    const known = mailboxes.filter(
      ({ connectionId }) => this.#addresses.get(connectionId)?.address.toLowerCase() === address,
    );
    if (known.length > 0) return known;
    const silent = mailboxes.filter(({ connectionId }) => !this.#addresses.has(connectionId));
    const isNamed = ({ account }: HeldConnection) => account.toLowerCase() === address;
    if (!silent.some(isNamed)) return silent;
    return silent.filter((each) => isNamed(each) || this.deps.watched(each.connectionId));
  }

  /** Each connected mailbox, and one that is not connected for a service without any. */
  sources(): MailSource[] {
    const held = this.deps.held.all();
    return MAILBOXES.flatMap(({ kind, label }): MailSource[] => {
      const connected = held.filter((each) => each.kind === kind);
      if (connected.length === 0)
        return [
          {
            kind,
            label,
            listen: async () => ({ ok: false, error: this.#notConnected(label).reason }),
            status: async () => this.#notConnected(label),
          },
        ];
      const name = nameIn(connected, label);
      return connected.map((each) => {
        const { connectionId, account } = each;
        return {
          kind,
          label,
          connectionId,
          address: this.#addresses.get(connectionId)?.address ?? account.toLowerCase(),
          listen: () => this.#listenTo(each),
          status: () => this.#statusOf(connectionId, label, name(account)),
        };
      });
    });
  }

  #notConnected(label: string) {
    return {
      status: "not_connected" as const,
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
      if (turn > (this.#addresses.get(connectionId)?.turn ?? 0)) {
        this.#addresses.set(connectionId, { address: account, turn });
        this.changed();
      }
      return { status: "ready", account };
    } catch (error) {
      return {
        status: "error",
        reason: `${name} did not say which account is connected: ${messageOf(error)}`,
      };
    }
  }

  /** Answers once the service sends the mailbox's new mail, or why it does not. */
  #listenTo(mailbox: HeldConnection): Promise<MailAnswer> {
    return new Promise((resolve) => {
      const stop = this.deps.connections.listen(newMailOf(mailbox), {
        status: (now) => {
          if (now.state === "working")
            return resolve({
              ok: true,
              // After a read, so that a follow stored by then keeps the service sending.
              release: () => this.followsChanged().finally(stop),
            });
          stop();
          resolve({ ok: false, error: now.reason });
        },
      });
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

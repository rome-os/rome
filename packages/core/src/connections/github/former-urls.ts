// Takes GitHub's deliveries at the URLs an older Rome gave out, signed with its one secret:
// a webhook posts there until a subscription for its target moves it, and the GitHub App's
// gateway until the first round after the upgrade. No connection is needed, as nothing
// recorded who made them. Contract: docs/architecture/github-watch.md.

import { AsyncLocalStorage } from "node:async_hooks";
import { createLogger } from "../../logger.js";
import type { Connections } from "../connection-layer/connections.js";
import type { MailboxAnswer, MailboxDelivery } from "../mailbox.js";
import { readDelivery } from "./events.js";

const log = createLogger("github-former-urls");

const PUBLISHER = "connector";

export interface OwedGithubEvent {
  id: string;
  topic: string;
  payload: Record<string, unknown>;
}

export interface FormerGithubStore {
  /** Undefined when no older Rome made a webhook. */
  secret(): string | undefined;
  owed(now: Date): OwedGithubEvent[];
}

export interface GithubFormerUrlsDeps {
  store: FormerGithubStore;
  connections: Pick<Connections, "list">;
  /** Keeps the relay mailbox drained. */
  claimMailbox(): () => void;
  publish(event: {
    name: string;
    source: string;
    id: string;
    payload: Record<string, unknown>;
  }): void;
}

export type GithubFormerUrls = ReturnType<typeof githubFormerUrls>;

type Receiver = Pick<GithubFormerUrls, "receive">;

/** Takes what comes to `…/github`, with or without a path below it. An older Rome gave that URL
 *  out too, so what it signed is taken as before, and `connections` are shown the rest. */
export const githubReceiver = (former: Receiver, connections: Receiver): Receiver => ({
  receive: async (request) => {
    const answer = await former.receive(request);
    return answer === "rejected" ? connections.receive(request) : answer;
  },
});

/** Make it at boot: events are published in the async context it is made in. */
export function githubFormerUrls({
  store,
  connections,
  claimMailbox,
  publish,
}: GithubFormerUrlsDeps) {
  const outside = AsyncLocalStorage.snapshot();
  let started = false;
  /** Whose the events are: Rome had one account when it gave these URLs out. */
  const accountNow = () => connections.list().find(({ service }) => service === "github")?.account;

  return {
    /** Call it once routines listen: an event published before that would reach none of them. */
    start(): void {
      started = true;
      if (store.secret()) claimMailbox();
      try {
        const account = accountNow();
        for (const { id, topic, payload } of store.owed(new Date()))
          outside(() =>
            publish({
              name: topic,
              source: PUBLISHER,
              id,
              payload: account === undefined ? payload : { ...payload, account },
            }),
          );
      } catch (error) {
        log.error("events the Connector owed not all published", { error: String(error) });
      }
    },

    stop(): void {
      started = false;
    },

    async receive(request: MailboxDelivery): Promise<MailboxAnswer> {
      if (!started) return "not_yet";
      const secret = store.secret();
      const event = secret ? readDelivery(request, secret) : null;
      if (!event) {
        log.debug("github delivery rejected", { reason: secret ? "not genuine" : "no secret" });
        return "rejected";
      }
      if (event === "ping") return "taken";
      // Published as Connections does, so a delivery that also comes to the connection's own
      // URL is a repeat.
      const account = accountNow();
      outside(() =>
        publish({
          name: `provider:event:github.${event.name}`,
          source: PUBLISHER,
          id: account === undefined ? event.id : `github:${account}:${event.id}`,
          payload: account === undefined ? event.data : { ...event.data, account },
        }),
      );
      return "taken";
    },
  };
}

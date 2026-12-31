// A Rome with one mailbox connection, whose new mail runs for real from the relay's
// router to Events. Only Google and Rome Cloud's gateway are stand-ins.

import { createHmac } from "node:crypto";
import { rs } from "@rstest/core";
import { type FollowedMailbox, NewMail } from "../concierge/new-mail.js";
import { RomeConnections } from "../connections/connection-layer/connections.js";
import { CredentialRejected } from "../connections/errors.js";
import { heldConnections } from "../connections/held-connections.js";
import { makeOAuthProviderDescriptor, oauthKindOf } from "../connections/oauth/descriptor.js";
import { PostedEvents } from "../connections/posted-events.js";
import { ConnectionRegistry } from "../connections/registry.js";
import { DrizzleConnectionsRepository } from "../connections/repository-db.js";
import type { Credential } from "../connections/types.js";
import { cloudSecretOf } from "../db/repositories/cloud-secret.js";
import { EventSubscriptionsRepository } from "../db/repositories/event-subscriptions.js";
import { type Event, Events } from "../events/events.js";
import { MailboxClaims } from "../relay/mailbox-claims.js";
import { type Receiver, routeByUrl } from "../relay/router.js";
import { createTestDb } from "./db.js";

export const ME = "mei@example.com";
export const RELAY = "https://relay.test/h/box.sig";

export const settle = async () => {
  for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve));
};
/** Lets `ms` pass on fake timers. */
export const pass = async (ms: number) => {
  await settle();
  await rs.advanceTimersByTimeAsync(ms);
  await settle();
};

interface Call {
  method: string;
  url: URL;
  body: Record<string, unknown> | undefined;
  /** The access token it came with. */
  token: string | undefined;
}

export interface MailWorldOptions {
  kind: "google" | "microsoft";
  service: string;
  topic: string;
  scopes: string[];
  gateway: string;
  /** Answers the service and its gateway. */
  answer(call: Call): Response;
}

export function mailWorld({ kind, service, topic, scopes, gateway, answer }: MailWorldOptions) {
  const { db, close } = createTestDb();
  const calls: Call[] = [];
  rs.stubGlobal("fetch", async (input: URL | string, init: RequestInit = {}) => {
    const call = {
      method: init.method ?? "GET",
      url: new URL(input),
      body: init.body ? JSON.parse(String(init.body)) : undefined,
      token: new Headers(init.headers).get("authorization")?.slice("Bearer ".length),
    };
    calls.push(call);
    return answer(call);
  });
  const store = new EventSubscriptionsRepository(db);
  const events = new Events(db);
  const told: Event[] = [];
  events.listen(topic, (event) => void told.push(event));
  const world = {
    relay: RELAY as string | null,
    renewals: 0,
    renews: true,
    /** What the Concierge follows: every mailbox, unless a test says otherwise. */
    followed: [{ source: kind }] as FollowedMailbox[],
  };

  /** Rome as it boots over the same database. */
  const boot = async () => {
    const registry = new ConnectionRegistry({
      repository: new DrizzleConnectionsRepository(db),
      backoff: { baseMs: 1, maxMs: 1 },
    });
    const held = heldConnections(registry);
    const claims = new MailboxClaims(() => {});
    const posted = new PostedEvents({
      mailboxUrl: async () => world.relay,
      claimMailbox: () => claims.claim(),
      connectionsTo: (name) =>
        held.all().flatMap((each) => (each.service === name ? each.connectionId : [])),
      hasSyncState: (id) => store.syncStateOf(id) !== null,
      wantedBeside: () => [],
      cloudSecret: () => cloudSecretOf(db),
    });
    const refresh = async (): Promise<Credential> => {
      if (!world.renews) throw new CredentialRejected();
      return {
        material: { accessToken: `renewed ${++world.renewals}`, refreshToken: "r" },
        expiresAt: new Date(Date.now() + 60 * 60_000),
      };
    };
    const notHere = () => Promise.reject(new Error("no sign-in in this test"));
    registry.register(
      makeOAuthProviderDescriptor(
        kind,
        { beginRedirect: notHere, redeem: notHere, refresh },
        posted,
        gateway,
      ),
      { savedAs: kind, mailReader: oauthKindOf(kind).mailReader },
    );
    const connections = new RomeConnections({
      held,
      claimApproval: async () => false,
      offersCard: () => false,
      events: {
        store,
        clients: registry,
        transaction: (write) => db.transaction(write),
        publish: ({ name, source, id, payload }) =>
          void events.publish(name, { id, publisher: source, data: payload }),
        listen: (topic, listener) => events.listen(topic, listener),
      },
    });
    const newMail = new NewMail({
      connections,
      followed: async () => world.followed,
      mailboxes: registry,
      held,
      watched: (id) => store.syncStateOf(id) !== null,
      relayUrl: async () => world.relay,
    });
    registry.onClientChange(() => newMail.changed());
    await registry.load();
    const deliver = routeByUrl({
      byHeaders: async () => ({ status: 404 }),
      kinds: new Map<string, Receiver>([[service, posted.receiver(service)]]),
      app: () => null,
    });
    return {
      registry,
      held,
      connections,
      get source() {
        return newMail.sources().find((each) => each.kind === kind)!;
      },
      /** Has each mailbox say its address, as the Concierge does a minute after a start. */
      readAddresses: async () => {
        for (const each of newMail.sources()) await each.status();
        await settle();
      },
      follow: async (...followed: FollowedMailbox[]) => {
        world.followed = followed;
        await newMail.followsChanged();
        await settle();
      },
      start: async () => {
        await newMail.start();
        connections.start();
        await settle();
      },
      stop: async () => {
        await connections.stop();
        await registry.stopAll();
      },
      connect: async (
        over: { id?: string; scopes?: string[]; email?: string; token?: string } = {},
      ) => {
        const email = over.email ?? ME;
        const { id } = await registry.giveGrant(kind, over.id, {
          credential: {
            material: { accessToken: over.token ?? "token", refreshToken: "r" },
            expiresAt: "never",
            scopes: over.scopes ?? scopes,
          },
          account: { id: email === ME ? "me" : email, name: email, email },
        });
        await settle();
        return id;
      },
      /** Posts what the gateway would, and answers the status the relay gets. */
      post: async (
        body: unknown,
        { url, secret, header }: { url: string; secret: string; header: string },
      ) => {
        const text = JSON.stringify(body);
        const { status } = await deliver(
          { connectUrl: "", drainKey: "", targetAppId: "", targetPath: [] },
          {
            seq: 1,
            method: "POST",
            path: new URL(url).pathname,
            headers: { [header]: createHmac("sha256", secret).update(text).digest("hex") },
            body: new TextEncoder().encode(text),
          },
          new AbortController().signal,
        );
        await settle();
        return status;
      },
    };
  };
  return {
    db,
    calls,
    store,
    events,
    world,
    told,
    boot,
    ids: () => told.map(({ data }) => data.messageId),
    /** The calls made since the last time this was asked, as `POST /v1/watch`. */
    asked: () => calls.splice(0).map(({ method, url }) => `${method} ${url.host}${url.pathname}`),
    close: () => {
      void events.stop();
      close();
      rs.unstubAllGlobals();
    },
  };
}

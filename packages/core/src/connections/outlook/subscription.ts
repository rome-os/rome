// The Graph subscription that has Microsoft announce an inbox's new mail to Rome
// Cloud's gateway. What is new is read in watch.ts.

import { Effect } from "effect";
import {
  askMailGateway,
  type MailCallFailed,
  type MailWatchAsk,
  type MailWatchStart,
} from "../mail-watch.js";
import type { Mailbox, OutlookFailure, OutlookResponse } from "./api.js";

/** The inbox's new messages, as every subscription of a Rome names them. */
export const OUTLOOK_SUBSCRIPTION_RESOURCE = "me/mailFolders('inbox')/messages";
/**
 * How long a subscription is made to last. Graph allows Outlook messages under
 * seven days; Rome renews every six hours, so three leave room for missed renewals.
 */
const LIFETIME_MS = 3 * 24 * 60 * 60_000;

const SUBSCRIPTIONS = "/v1.0/subscriptions";
const one = (id: string) => `${SUBSCRIPTIONS}/${encodeURIComponent(id)}`;

/** What the gateway wants Graph to call, and proves its calls with. */
interface Target {
  notificationUrl: string;
  lifecycleNotificationUrl: string;
  clientState: string;
}

type Subscribed = { id: string; expirationDateTime: string } | { refused: OutlookResponse };

const renew = Effect.fnUntraced(function* (
  mailbox: Mailbox,
  id: string,
): Effect.fn.Return<Subscribed, OutlookFailure> {
  const expirationDateTime = new Date(Date.now() + LIFETIME_MS).toISOString();
  const renewed = yield* mailbox.request(one(id), {
    method: "PATCH",
    body: { expirationDateTime },
  });
  return renewed.status === 200 ? { id, expirationDateTime } : { refused: renewed };
});

const create = Effect.fnUntraced(function* (
  mailbox: Mailbox,
  target: Target,
): Effect.fn.Return<Subscribed, OutlookFailure> {
  const expirationDateTime = new Date(Date.now() + LIFETIME_MS).toISOString();
  const created = yield* mailbox.request(SUBSCRIPTIONS, {
    method: "POST",
    body: {
      changeType: "created",
      ...target,
      resource: OUTLOOK_SUBSCRIPTION_RESOURCE,
      expirationDateTime,
      latestSupportedTlsVersion: "v1_2",
    },
  });
  const id = (created.data as { id?: unknown } | null)?.id;
  return created.status === 201 && typeof id === "string"
    ? { id, expirationDateTime }
    : { refused: created };
});

const remove = (mailbox: Mailbox, id: string) => mailbox.request(one(id), { method: "DELETE" });

/** The subscription on this inbox, whoever made it. */
const existing = Effect.fnUntraced(function* (mailbox: Mailbox) {
  const listed = yield* mailbox.request(SUBSCRIPTIONS);
  const all = ((listed.data as { value?: unknown } | null)?.value ?? []) as Record<
    string,
    unknown
  >[];
  const found = all.find(
    (entry) =>
      // Graph may name the user instead of `me`.
      typeof entry?.resource === "string" &&
      /(?:^|\/)mailfolders\('inbox'\)\/messages$/i.test(entry.resource) &&
      entry.changeType === "created",
  );
  return typeof found?.id === "string"
    ? { id: found.id, notificationUrl: found.notificationUrl }
    : undefined;
});

/**
 * Make the inbox's subscription, or renew it. Graph keeps one subscription
 * per app, resource and change type, so every Rome on this mailbox shares
 * one: a create that answers 409 renews the one that is there, unless it
 * posts to another URL, which is replaced. Graph never shows a subscription's
 * clientState, so the URL tells: the gateway's names the key of its
 * clientState (rome-cloud docs/microsoft-gateway.md).
 * https://learn.microsoft.com/en-us/graph/api/subscription-post-subscriptions
 */
const subscribe = Effect.fnUntraced(function* (
  mailbox: Mailbox,
  target: Target,
  kept: { subscriptionId?: string; clientState?: string; notificationUrl?: string },
): Effect.fn.Return<Subscribed, OutlookFailure> {
  if (kept.subscriptionId) {
    if (
      kept.clientState === target.clientState &&
      kept.notificationUrl === target.notificationUrl
    ) {
      const renewed = yield* renew(mailbox, kept.subscriptionId);
      if (!("refused" in renewed) || renewed.refused.status !== 404) return renewed;
    } else {
      // The gateway's clientState or URL changed, and a subscription keeps its
      // clientState for life: the gateway drops what it posts now, so it is
      // made again.
      yield* remove(mailbox, kept.subscriptionId);
    }
  }
  const created = yield* create(mailbox, target);
  if (!("refused" in created) || created.refused.status !== 409) return created;
  const shared = yield* existing(mailbox);
  if (!shared) return created;
  if (shared.notificationUrl === target.notificationUrl) return yield* renew(mailbox, shared.id);
  yield* remove(mailbox, shared.id);
  return yield* create(mailbox, target);
});

export const startOutlookWatch = Effect.fnUntraced(function* (
  mailbox: Mailbox,
  ask: MailWatchAsk,
): Effect.fn.Return<MailWatchStart, MailCallFailed> {
  const { ok, status, body } = yield* askMailGateway(ask, mailbox.token);
  const text = (key: string) => (typeof body?.[key] === "string" ? (body[key] as string) : "");
  const mailboxId = text("mailboxId");
  const emailAddress = text("emailAddress");
  const target = {
    notificationUrl: text("notificationUrl"),
    lifecycleNotificationUrl: text("lifecycleNotificationUrl"),
    clientState: text("clientState"),
  };
  if (!ok || !mailboxId || !emailAddress || Object.values(target).includes(""))
    return { ok: false, status, body };
  if (!ask.deposit) return { ok: true, mailboxId, emailAddress };
  const subscription = yield* subscribe(mailbox, target, ask.kept ?? {});
  if ("refused" in subscription)
    return {
      ok: false,
      status: subscription.refused.status,
      body: { error: "graph_subscription_refused", graph: subscription.refused.data },
    };
  return {
    ok: true,
    mailboxId,
    emailAddress,
    subscriptionId: subscription.id,
    clientState: target.clientState,
    notificationUrl: target.notificationUrl,
    expirationDateTime: subscription.expirationDateTime,
  };
});

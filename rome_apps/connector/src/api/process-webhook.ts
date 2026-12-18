import { createHash } from "node:crypto";
import type { Logger } from "@rome-os/app-runtime";
import { EventsRepo, MAX_PUBLISH_ATTEMPTS, publishRetryDelayMs } from "./events-repo.js";
import { normalizeGithubPayload } from "./github-webhook.js";
import {
  extractEventType,
  extractTriggerSlug,
  normalizeComposioPayload,
  type SubscriptionEvent,
} from "./normalize.js";
import { buildTopic } from "./topic.js";

const TRIGGER_MESSAGE_TYPE = "composio.trigger.message";

export type ProcessResult =
  | {
      kind: "ignored";
      reason: "not_a_trigger_message" | "missing_trigger_slug" | "unknown_trigger_slug";
    }
  | { kind: "emitted"; event: SubscriptionEvent; topic: string }
  | { kind: "deduped"; event: SubscriptionEvent; topic: string };

/** The system `system:publish_event` action — the producer surface that drops an
 * event onto Rome's central in-memory bus. Routines with a matching
 * `event-bus` trigger fire from there. */
const PUBLISH_EVENT_ACTION = "system:publish_event";

/** Bus-event `source`, matched against a routine's optional `sourcePattern`. */
const EVENT_SOURCE = "connector";

/** The provider of the events GitHub's own webhook delivers. */
const GITHUB_PROVIDER = "github";
/** The provider of the events Rome's Google connection announces (watch/adapters/google). */
const GOOGLE_PROVIDER = "google";
/** The provider of the events Rome's Outlook connection notifies (watch/adapters/microsoft). */
const MICROSOFT_PROVIDER = "microsoft";

/**
 * The key a Composio event's bus payload carries its stored delivery id under:
 * Composio's message id, or the webhook id. It is the same for every publish
 * of one stored event, so a follower can tell two occurrences apart that carry
 * the same fields (a reply changed, then changed back) while a republish stays
 * one. GitHub's payloads stay as GitHub sent them.
 */
export const DELIVERY_ID_KEY = "_deliveryId";

/** The bus payload of a stored event. A Google or Outlook mailbox event names
 *  its message, which one message only ever is, so it needs no delivery id either. */
function busPayload(event: { provider: string; eventId: string; payloadJson: string }): unknown {
  const payload = JSON.parse(event.payloadJson) as unknown;
  if (
    event.provider === GITHUB_PROVIDER ||
    event.provider === GOOGLE_PROVIDER ||
    event.provider === MICROSOFT_PROVIDER
  )
    return payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  return { ...payload, [DELIVERY_ID_KEY]: event.eventId };
}

function mailIdentity(topic: string, deliveryId: string, payload: unknown) {
  if (
    topic !== "provider:event:google.gmail_new_message" &&
    topic !== "provider:event:microsoft.outlook_new_message"
  )
    return {};
  const fields = payload as { emailAddress?: unknown; messageId?: unknown } | null;
  const mailbox = typeof fields?.emailAddress === "string" ? fields.emailAddress.toLowerCase() : "";
  const message = fields?.messageId;
  const id =
    mailbox && typeof message === "string" && message
      ? JSON.stringify([mailbox, message])
      : deliveryId;
  const bounded = (value: string) =>
    value.length <= 200 ? value : createHash("sha256").update(value).digest("hex");
  return { id: bounded(id), ...(mailbox ? { orderingKey: bounded(mailbox) } : {}) };
}

export type RunAction = (name: string, args: Record<string, unknown>) => Promise<unknown>;

/** An owed event older than this is abandoned rather than published, since a
 * routine fired for a day-old webhook (a stale PR review) does more harm than
 * good. */
export const MAX_EVENT_AGE_MS = 24 * 60 * 60_000;

/**
 * Drains the outbox: publishes each stored event that is owed a publish and
 * due for an attempt onto Rome's central bus through the system
 * `system:publish_event` action, oldest first, so routines with a matching
 * `event-bus` trigger fire. The bus event's `name` is the event's topic, the
 * same string `POST /feeds` returned to the feed creator.
 *
 * A failed publish backs off (publishRetryDelayMs) and ends the drain. After
 * MAX_PUBLISH_ATTEMPTS failures, or past MAX_EVENT_AGE_MS, an event is
 * abandoned with an error log. Delivery is at-least-once: a process that dies
 * between publishing and recording it publishes the event again once its
 * claim lapses. Safe to run concurrently. A deduped webhook retry never
 * republishes, because the stored row is already published or claimed.
 */
export async function publishPendingEvents(
  repo: EventsRepo,
  runAction: RunAction,
  log: Logger,
  now: () => Date = () => new Date(),
): Promise<void> {
  for (;;) {
    const claimedAt = now();
    const event = await repo.claimNextUnpublished(claimedAt);
    if (!event) return;
    const fields = { eventId: event.eventId, topic: event.topic, provider: event.provider };
    if (claimedAt.getTime() - event.receivedAt.getTime() > MAX_EVENT_AGE_MS) {
      await repo.abandon(event.eventId);
      log.error("gave up publishing event to bus", { ...fields, reason: "expired" });
      continue;
    }
    try {
      const payload = busPayload(event);
      await runAction(PUBLISH_EVENT_ACTION, {
        name: event.topic,
        source: EVENT_SOURCE,
        payload,
        ...mailIdentity(event.topic, event.eventId, payload),
      });
    } catch (err) {
      const failures = event.publishAttempts + 1;
      const error = err instanceof Error ? err.message : String(err);
      if (failures >= MAX_PUBLISH_ATTEMPTS) {
        await repo.abandon(event.eventId);
        log.error("gave up publishing event to bus", { ...fields, attempts: failures, error });
      } else {
        const retryAt = new Date(now().getTime() + publishRetryDelayMs(failures));
        await repo.recordFailedPublish(event.eventId, failures, retryAt);
        log.warn("event publish failed, will retry", {
          ...fields,
          attempts: failures,
          retryAt: retryAt.toISOString(),
          error,
        });
      }
      return;
    }
    await repo.markPublished(event.eventId, now());
    log.info("published event to bus", fields);
  }
}

/**
 * Resolves a trigger slug to its owning toolkit slug. Returns `null` when
 * Composio doesn't recognize the slug (treated as ignored). Transient errors
 * (network, 5xx) should throw — the webhook handler will surface a non-2xx
 * response so Composio retries.
 */
export type ResolveToolkitSlug = (triggerSlug: string) => Promise<string | null>;

/**
 * Runs AFTER HMAC verification. Composio is the source of truth for
 * subscription state, so this routine does not consult any local feeds
 * table — it derives `(provider, eventType, topic)` from the verified V3
 * payload plus an authoritative toolkit lookup via `resolveToolkit` (typically
 * `ComposioClient.getTriggerType`). We only emit when
 * `type === composio.trigger.message` (lifecycle events like
 * `composio.trigger.disabled` also carry `metadata.trigger_slug` but are not
 * real fires).
 */
export async function processVerifiedWebhook(
  repo: EventsRepo,
  resolveToolkit: ResolveToolkitSlug,
  rawPayload: unknown,
  webhookId: string,
  receivedAt: Date,
): Promise<ProcessResult> {
  if (extractEventType(rawPayload) !== TRIGGER_MESSAGE_TYPE) {
    return { kind: "ignored", reason: "not_a_trigger_message" };
  }
  const triggerSlug = extractTriggerSlug(rawPayload);
  if (!triggerSlug) return { kind: "ignored", reason: "missing_trigger_slug" };

  const toolkit = await resolveToolkit(triggerSlug);
  if (!toolkit) return { kind: "ignored", reason: "unknown_trigger_slug" };

  const provider = toolkit.toLowerCase();
  const eventType = triggerSlug.toLowerCase();
  const topic = buildTopic(provider, eventType);

  const event = normalizeComposioPayload(
    rawPayload,
    { provider, eventType },
    webhookId,
    receivedAt.toISOString(),
  );

  const inserted = await repo.insertEventIfAbsent({
    eventId: event.eventId,
    topic,
    provider,
    eventType,
    receivedAt,
    payloadJson: JSON.stringify(event.data),
  });

  if (inserted) {
    await repo.pruneRingBuffer();
    return { kind: "emitted", event, topic };
  }
  return { kind: "deduped", event, topic };
}

/**
 * Runs AFTER GitHub HMAC verification — the GitHub twin of
 * `processVerifiedWebhook`, with no Composio involvement. The provider is always
 * `github` and the event type comes from the trusted `X-GitHub-Event` header, so
 * there is no trigger-slug → toolkit lookup: the topic is `github.<event>`
 * directly. `deliveryId` is GitHub's `X-GitHub-Delivery` GUID, which dedups
 * redeliveries (a manual redelivery or a relay replay reuses it) exactly like
 * the Composio webhook id.
 */
export async function processGithubWebhook(
  repo: EventsRepo,
  rawPayload: unknown,
  eventType: string,
  deliveryId: string,
  receivedAt: Date,
): Promise<ProcessResult> {
  const provider = GITHUB_PROVIDER;
  const normalizedEventType = eventType.toLowerCase();
  const topic = buildTopic(provider, normalizedEventType);

  const event = normalizeGithubPayload(
    rawPayload,
    normalizedEventType,
    deliveryId,
    receivedAt.toISOString(),
  );

  const inserted = await repo.insertEventIfAbsent({
    eventId: event.eventId,
    topic,
    provider,
    eventType: normalizedEventType,
    receivedAt,
    payloadJson: JSON.stringify(event.data),
  });

  if (inserted) {
    await repo.pruneRingBuffer();
    return { kind: "emitted", event, topic };
  }
  return { kind: "deduped", event, topic };
}

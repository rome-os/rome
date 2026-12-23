import { Effect } from "effect";
import { z } from "zod";
import { CredentialRejected } from "../errors.js";
import { promised, promisedPull } from "../promised.js";
import type { Actor, Credential, SecretRecord } from "../types.js";
import { outlookPull } from "./pull.js";

// Graph ids are base64; well-known folder names (inbox, sentitems) match too.
// An id's `+`, `/` or `=` may come percent-encoded, so it stays one path
// segment. No `.`, so no segment can climb out of the path.
const id = "(?:[A-Za-z0-9_=-]|%(?:2[BbFf]|3[Dd]))+";
// `$deltatoken`, `$skiptoken` and `changeType` read a folder's message delta
// (`/mailFolders/{id}/messages/delta`), which is how new mail is caught up.
const queryKeys = [
  "$select",
  "$filter",
  "$search",
  "$top",
  "$skip",
  "$orderby",
  "$count",
  "$deltatoken",
  "$skiptoken",
  "changeType",
] as const;
const queryValue = z.union([z.string(), z.number(), z.boolean()]);
export const outlookReadSchema = z
  .object({
    // Profile, messages and folders only: no attachments, MIME ($value) or other Graph APIs.
    path: z
      .string()
      .regex(
        new RegExp(
          `^/v1\\.0/me(?:/messages(?:/${id})?|/mailFolders(?:/${id}(?:/messages(?:/${id})?)?)?)?$`,
        ),
      ),
    query: z.partialRecord(z.enum(queryKeys), queryValue).optional(),
    method: z.literal("GET").optional(),
    host: z.literal("graph.microsoft.com").optional(),
    body: z.never().optional(),
    headers: z.never().optional(),
  })
  .strict();

const email = z.email().regex(/^[^\s<>(),;:\\"\r\n]+@[^\s<>(),;:\\"\r\n]+$/);
export const outlookSendSchema = z
  .object({
    connectionId: z.string().min(1),
    from: email,
    to: z.array(email).min(1).max(50),
    subject: z
      .string()
      .max(998)
      .refine((value) => !/[\r\n\x00-\x1f\x7f]/.test(value)),
    body: z.string().max(1_000_000),
  })
  .strict();
export type OutlookSendInput = z.infer<typeof outlookSendSchema>;

/**
 * Asking Rome Cloud's Microsoft gateway for the inbox's new-mail notifications.
 * The gateway reads `/me` once with this connection's token to learn whose
 * mailbox it is and answers what Graph's subscription is made with; the Actor
 * then makes or renews that subscription. A dry run asks the gateway only.
 */
export const outlookWatchSchema = z
  .object({
    gatewayUrl: z.url(),
    /** This instance's Rome Cloud token, which the gateway checks. */
    instanceToken: z.string().min(1),
    depositUrl: z.url().optional(),
    depositSecret: z.string().min(32).optional(),
    dryRun: z.boolean().optional(),
    /** The subscription this Rome made or renewed last, to renew it again. */
    subscriptionId: z.string().min(1).max(200).optional(),
    /** The clientState it was made with: a subscription keeps its clientState for life. */
    clientState: z.string().min(1).max(128).optional(),
    /** Where it posts: the gateway's URL names the key its clientState was made with. */
    notificationUrl: z.url().optional(),
  })
  .strict();
export type OutlookWatchInput = z.infer<typeof outlookWatchSchema>;

/** What a watch answers: a refusal of the gateway or Graph as it came, or the watch made. */
export type OutlookWatchResult =
  | { ok: false; status: number; body: Record<string, unknown> | null }
  | {
      ok: true;
      /** Graph's id of the mailbox's user, in lower case. */
      mailboxId: string;
      emailAddress: string;
      /** Absent on a dry run. */
      subscriptionId?: string;
      clientState?: string;
      notificationUrl?: string;
      expirationDateTime?: string;
    };

/** The inbox's new messages, as every subscription of a Rome names them. */
export const OUTLOOK_SUBSCRIPTION_RESOURCE = "me/mailFolders('inbox')/messages";
/**
 * How long a subscription is made to last. Graph allows Outlook messages under
 * seven days; Rome renews every six hours, so three leave room for missed renewals.
 */
export const OUTLOOK_SUBSCRIPTION_LIFETIME_MS = 3 * 24 * 60 * 60_000;

export interface OutlookResponse {
  status: number;
  data: unknown;
  headers: Record<string, string>;
}

/** The mailbox Graph sends from. Personal accounts may leave `mail` empty. */
export function outlookSenderAddress(profile: unknown): string | null {
  const me = profile as { mail?: unknown; userPrincipalName?: unknown } | null;
  const address = typeof me?.mail === "string" && me.mail ? me.mail : me?.userPrincipalName;
  return typeof address === "string" && address ? address.toLowerCase() : null;
}

/** Only the plain-text fields shown on the approval card: no Cc, Bcc, attachments or headers. */
export function outlookSendMailBody(input: OutlookSendInput) {
  return {
    message: {
      subject: input.subject,
      body: { contentType: "Text", content: input.body },
      toRecipients: input.to.map((address) => ({ emailAddress: { address } })),
    },
    saveToSentItems: true,
  };
}

/** A Core-only Actor: no appAccess, no token file, and no general-purpose authenticated proxy. */
export function createOutlookActor(credential: Credential): Actor {
  const lifetime = new AbortController();
  const material = async (): Promise<SecretRecord> => credential.material;
  const request = async (
    path: string,
    query?: Record<string, string | number | boolean | undefined>,
    body?: unknown,
    method: "GET" | "POST" | "PATCH" | "DELETE" = body === undefined ? "GET" : "POST",
    signal?: AbortSignal,
  ): Promise<OutlookResponse> => {
    const url = new URL(`https://graph.microsoft.com${path}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === undefined) continue;
      url.searchParams.set(key, String(value));
    }
    lifetime.signal.throwIfAborted();
    const token = (await material()).accessToken;
    lifetime.signal.throwIfAborted();
    if (!token) throw new Error("Microsoft access token is unavailable.");
    const response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        // Persisted message references must survive moves within the mailbox.
        ...(method === "GET" && path.includes("/messages")
          ? { Prefer: 'IdType="ImmutableId"' }
          : {}),
        // Graph requires this for $search and for $count on messages.
        ...(query?.$search !== undefined || query?.$count !== undefined
          ? { ConsistencyLevel: "eventual" }
          : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "manual",
      // A send already dispatched with approval finishes across routine renewal.
      signal:
        path === "/v1.0/me/sendMail"
          ? AbortSignal.timeout(30_000)
          : AbortSignal.any([
              lifetime.signal,
              AbortSignal.timeout(30_000),
              ...(signal ? [signal] : []),
            ]),
    });
    if (response.status === 401)
      throw new CredentialRejected({ cause: new Error("Microsoft refused the access token.") });
    // sendMail answers 202 with an empty body.
    const text = await response.text();
    return {
      status: response.status,
      data: text ? JSON.parse(text) : null,
      headers: { "content-type": "application/json" },
    };
  };
  /**
   * Make the inbox's subscription, or renew it. Graph keeps one subscription
   * per app, resource and change type, so every Rome on this mailbox shares
   * one: a create that answers 409 renews the one that is there, unless it
   * posts to another URL, which is replaced. Graph never shows a subscription's
   * clientState, so the URL tells: the gateway's names the key of its
   * clientState (rome-cloud docs/microsoft-gateway.md).
   * https://learn.microsoft.com/en-us/graph/api/subscription-post-subscriptions
   */
  const subscribe = async (
    target: { notificationUrl: string; lifecycleNotificationUrl: string; clientState: string },
    kept: { subscriptionId?: string; clientState?: string; notificationUrl?: string },
  ): Promise<{ id: string; expirationDateTime: string } | OutlookResponse> => {
    const expirationDateTime = new Date(
      Date.now() + OUTLOOK_SUBSCRIPTION_LIFETIME_MS,
    ).toISOString();
    const renew = async (id: string) => {
      const renewed = await request(
        `/v1.0/subscriptions/${encodeURIComponent(id)}`,
        undefined,
        { expirationDateTime },
        "PATCH",
      );
      return renewed.status === 200 ? { id, expirationDateTime } : renewed;
    };
    const create = () =>
      request("/v1.0/subscriptions", undefined, {
        changeType: "created",
        notificationUrl: target.notificationUrl,
        lifecycleNotificationUrl: target.lifecycleNotificationUrl,
        resource: OUTLOOK_SUBSCRIPTION_RESOURCE,
        expirationDateTime,
        clientState: target.clientState,
        latestSupportedTlsVersion: "v1_2",
      });
    const remove = (id: string) =>
      request(`/v1.0/subscriptions/${encodeURIComponent(id)}`, undefined, undefined, "DELETE");
    if (
      kept.subscriptionId &&
      kept.clientState === target.clientState &&
      kept.notificationUrl === target.notificationUrl
    ) {
      const renewed = await renew(kept.subscriptionId);
      if (!("status" in renewed) || renewed.status !== 404) return renewed;
    } else if (kept.subscriptionId) {
      // The gateway's clientState or URL changed, and a subscription keeps its
      // clientState for life: the gateway drops what it posts now, so it is
      // made again.
      await remove(kept.subscriptionId);
    }
    let created = await create();
    if (created.status === 409) {
      const listed = await request("/v1.0/subscriptions");
      const existing = (
        ((listed.data as { value?: unknown } | null)?.value ?? []) as Record<string, unknown>[]
      ).find(
        (entry) =>
          // Graph may name the user instead of `me`.
          typeof entry?.resource === "string" &&
          /(?:^|\/)mailfolders\('inbox'\)\/messages$/i.test(entry.resource) &&
          entry.changeType === "created",
      );
      if (!existing || typeof existing.id !== "string") return created;
      if (existing.notificationUrl === target.notificationUrl) return renew(existing.id);
      await remove(existing.id);
      created = await create();
    }
    const id = (created.data as { id?: unknown } | null)?.id;
    return created.status === 201 && typeof id === "string" ? { id, expirationDateTime } : created;
  };
  /**
   * The token goes to Rome Cloud's gateway for one read of `/me` and is never
   * stored there (rome-cloud docs/microsoft-gateway.md). It leaves Core nowhere else.
   */
  const watch = async (input: OutlookWatchInput): Promise<OutlookWatchResult> => {
    lifetime.signal.throwIfAborted();
    const token = (await material()).accessToken;
    if (!token) throw new Error("Microsoft access token is unavailable.");
    const response = await fetch(new URL("/v1/watch", input.gatewayUrl), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.instanceToken}`,
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      },
      cache: "no-store",
      body: JSON.stringify(
        input.dryRun
          ? { userToken: token, dryRun: true }
          : { depositUrl: input.depositUrl, depositSecret: input.depositSecret, userToken: token },
      ),
      redirect: "manual",
      signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(30_000)]),
    });
    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    const text = (key: string) => (typeof body?.[key] === "string" ? (body[key] as string) : "");
    const [mailboxId, emailAddress, notificationUrl, lifecycleNotificationUrl, clientState] = [
      "mailboxId",
      "emailAddress",
      "notificationUrl",
      "lifecycleNotificationUrl",
      "clientState",
    ].map(text);
    if (
      !response.ok ||
      !mailboxId ||
      !emailAddress ||
      !notificationUrl ||
      !lifecycleNotificationUrl ||
      !clientState
    )
      return { ok: false, status: response.status, body };
    if (input.dryRun) return { ok: true, mailboxId, emailAddress };
    const subscription = await subscribe(
      { notificationUrl, lifecycleNotificationUrl, clientState },
      input,
    );
    if ("status" in subscription)
      return {
        ok: false,
        status: subscription.status,
        body: { error: "graph_subscription_refused", graph: subscription.data },
      };
    return {
      ok: true,
      mailboxId,
      emailAddress,
      subscriptionId: subscription.id,
      clientState,
      notificationUrl,
      expirationDateTime: subscription.expirationDateTime,
    };
  };
  return {
    operations: () => [
      {
        name: "read",
        description: "Read the Outlook profile, messages and mail folders.",
        inputSchema: z.toJSONSchema(outlookReadSchema),
      },
      {
        name: "send",
        description: "Send an exact message approved through core:outlook_send.",
        inputSchema: z.toJSONSchema(outlookSendSchema),
      },
      {
        name: "watch",
        description:
          "Have Graph notify new inbox mail through Rome Cloud's Microsoft gateway: make or renew the inbox's subscription.",
        inputSchema: z.toJSONSchema(outlookWatchSchema),
      },
    ],
    pull: promisedPull(
      outlookPull((path, query, signal) => {
        const parsed = outlookReadSchema.parse({ path, query });
        return request(parsed.path, parsed.query, undefined, "GET", signal);
      }, outlookSenderAddress),
    ),
    close: Effect.sync(() => lifetime.abort()),
    invoke: ({ operation, input }) =>
      promised(async () => {
        if (operation === "read") {
          const parsed = outlookReadSchema.parse(input);
          return request(parsed.path, parsed.query);
        }
        if (operation === "send") {
          const parsed = outlookSendSchema.parse(input);
          // A queued approval must not switch senders after a disconnect/reconnect.
          const profile = await request("/v1.0/me");
          if (
            profile.status !== 200 ||
            outlookSenderAddress(profile.data) !== parsed.from.toLowerCase()
          ) {
            throw new Error(
              "The connected Outlook sender does not match the approved From address.",
            );
          }
          return request("/v1.0/me/sendMail", undefined, outlookSendMailBody(parsed));
        }
        if (operation === "watch") return watch(outlookWatchSchema.parse(input));
        throw new Error("Unsupported Outlook operation.");
      }),
  };
}

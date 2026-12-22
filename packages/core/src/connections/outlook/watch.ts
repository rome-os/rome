// New inbox mail of Rome's Outlook connection, notified instead of polled.
// This Rome makes a Microsoft Graph subscription on its inbox that posts to
// Rome Cloud's Microsoft gateway, and the gateway passes each notification to
// the instances that watch that mailbox, through their relay mailboxes. This
// action asks for that: the gateway checks the mailbox with one read of `/me`
// with the connection's token and answers what the subscription is made with,
// and the Actor makes or renews it. The connector takes the deposits and reads
// what changed. Contract: rome-cloud docs/microsoft-gateway.md.

import { z } from "zod";
import type { ActionRegistry, ActionResult } from "../../apps/actions/types.js";
import { cloudBearer } from "../../instance/instance-identity.js";
import { createLogger } from "../../logger.js";
import type { ConnectionRegistry } from "../registry.js";
import type { Actor } from "../types.js";
import { hasScope } from "./actions.js";
import type { OutlookWatchResult } from "./api.js";

export const OUTLOOK_WATCH_ACTION = "core:outlook_watch";
/** The setting that keeps the watches to renew. */
export const OUTLOOK_WATCHES_KEY = "outlookWatches";

const log = createLogger("outlook-watch");

/** One call to the gateway: a read of `/me`, then a gateway call. */
const REQUEST_TIMEOUT_MS = 30_000;
/**
 * How often the watches are sent again: four times within the gateway's
 * one-day lease. Each renewal also renews the Graph subscription, which is made
 * to last three days.
 */
export const OUTLOOK_WATCH_RENEW_INTERVAL_MS = 6 * 60 * 60_000;
const OUTLOOK_WATCH_RENEW_DELAY_MS = 60_000;

const watchSchema = z
  .object({
    /** The relay mailbox address notifications go to, and the secret they are
     *  signed with. Not needed to check, renew or stop. */
    depositUrl: z.string().url().optional(),
    depositSecret: z.string().min(32).max(256).optional(),
    /** Only check that the mailbox can be watched; record nothing. */
    dryRun: z.boolean().optional(),
    /** Renew the watch this Rome keeps now, such as when Graph asks for it. */
    renew: z.boolean().optional(),
    /** Stop receiving the mailbox's notifications. */
    stop: z.boolean().optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.dryRun || value.stop || value.renew || (value.depositUrl && value.depositSecret),
    { message: "depositUrl and depositSecret are required to watch the mailbox." },
  );

/** A mailbox this Rome receives notifications for, as last sent to the gateway and Graph. */
export interface OutlookWatch {
  mailboxId: string;
  emailAddress: string;
  depositUrl: string;
  depositSecret: string;
  /** The Graph subscription renewed last, the clientState it was made with, and where it posts. */
  subscriptionId?: string;
  clientState?: string;
  notificationUrl?: string;
}

/** Where the watches are kept, so they can be renewed. */
export interface OutlookWatchStore {
  get(): Promise<OutlookWatch[]>;
  set(watches: OutlookWatch[]): Promise<void>;
}

export interface OutlookWatchOptions {
  /** The Microsoft gateway Worker's origin (`config.microsoftGatewayUrl`). */
  gatewayUrl: string;
  fetchImpl?: typeof fetch;
  bearer?: () => Promise<string | null>;
  /** Keeps every watch the action starts, and drops it when it stops. */
  watches: OutlookWatchStore;
}

const NOT_CONNECTED: ActionResult = {
  status: "error",
  error: "outlook_not_connected: Outlook is not connected.",
};
const BROKEN: ActionResult = {
  status: "error",
  error:
    "outlook_connection_broken: Outlook needs reconnecting. Ask the guardian to reconnect Outlook in Settings → Connections.",
};
const NO_READ_SCOPE: ActionResult = {
  status: "error",
  error:
    "outlook_not_connected: Outlook is connected without read permission. Ask the guardian to reconnect Outlook to grant it.",
};
const NOT_LINKED: ActionResult = {
  status: "error",
  error: "outlook_watch_unavailable: This Rome is not linked to Rome Cloud.",
};
const NOT_WATCHED: ActionResult = {
  status: "error",
  error: "outlook_watch_unavailable: This Rome watches no Outlook mailbox to renew.",
};

/** What a refusal from the gateway or Graph means, in words an agent can act on. */
function refusal(status: number, body: Record<string, unknown> | null): string {
  const code = typeof body?.error === "string" ? body.error : `http_${status}`;
  switch (code) {
    case "bad_user_token":
      return "outlook_connection_broken: Microsoft refused this Rome's token. Ask the guardian to reconnect Outlook in Settings → Connections.";
    case "invalid_token":
      return "outlook_watch_unavailable: Rome Cloud did not accept this Rome. Link it again in Settings.";
    case "gateway_unconfigured":
      return "outlook_watch_unavailable: Rome Cloud has not set up Outlook notifications yet. New mail cannot be followed until it does.";
    case "graph_subscription_refused":
      return `outlook_watch_unavailable: Microsoft Graph refused to notify this mailbox (${status}). Try again later.`;
    default:
      return `outlook_watch_unavailable: Rome's Microsoft service answered ${status || "nothing"} (${code}). Try again later.`;
  }
}

const WATCH_CONFIG = {
  name: OUTLOOK_WATCH_ACTION,
  type: "system",
  description:
    "Receive, or stop receiving, notifications of new inbox mail in the connected Outlook mailbox, through a Microsoft Graph subscription, Rome Cloud's Microsoft gateway and the relay mailbox. The connector calls this when it follows Outlook or sets a wait on its new mail; agents normally follow through the Concierge instead. Answers the mailbox's mailboxId and emailAddress, and the subscription it made or renewed. outlook_not_connected or outlook_connection_broken: Outlook needs connecting or reconnecting. outlook_watch_unavailable: Rome Cloud or Graph cannot notify mail now.",
  complexity: "simple",
  speed: "moderate",
  reliability: "high",
  sideEffects: "write",
  // Signs what the gateway deposits: no record keeps it.
  secretArgs: ["depositSecret"],
} as const;

const errorOf = (result: ActionResult) =>
  result.status === "error" ? result.error : result.status;

/**
 * Register `core:outlook_watch`, and return `renew`, which sends every kept
 * watch again. The gateway keeps a watch a day and Graph the subscription three,
 * and a follow or wait set once must keep working, so every watch the action
 * starts is kept and renewed until it is stopped or Outlook is disconnected.
 */
export function registerOutlookWatchAction(
  actions: Pick<ActionRegistry, "register">,
  connections: Pick<ConnectionRegistry, "find" | "grantOf"> | undefined,
  options: OutlookWatchOptions,
): { renew: () => Promise<void> } {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const bearer = options.bearer ?? cloudBearer;

  type Call =
    | { kind: "check" }
    | ({ kind: "watch" } & Pick<
        OutlookWatch,
        "depositUrl" | "depositSecret" | "subscriptionId" | "clientState" | "notificationUrl"
      >);

  type Mailbox =
    | { refused: ActionResult }
    | { refused?: undefined; connectionId: string; act: Actor };

  /** The connected Outlook mailbox, or why there is none to watch. */
  async function mailbox(): Promise<Mailbox> {
    const found = connections?.find("microsoft").filter((c) => c.state() !== null) ?? [];
    if (found.length === 0) return { refused: NOT_CONNECTED };
    const [connection] = found;
    const act = connection.act;
    if (found.length !== 1 || connection.state() !== "working" || !act) return { refused: BROKEN };
    const scopes = (await connections?.grantOf(connection.id))?.profile?.scopes;
    if (!hasScope(scopes, "Mail.Read")) return { refused: NO_READ_SCOPE };
    return { connectionId: connection.id, act };
  }

  /** One watch, or a check, through the connection's Actor: its token stays there. */
  async function call(input: Call): Promise<ActionResult> {
    const found = await mailbox();
    if (found.refused) return found.refused;
    const { connectionId, act } = found;
    const instanceToken = await bearer();
    if (!instanceToken) return NOT_LINKED;
    let result: OutlookWatchResult;
    try {
      result = (await act.invoke({
        operation: "watch",
        input: {
          gatewayUrl: options.gatewayUrl,
          instanceToken,
          ...(input.kind === "check"
            ? { dryRun: true }
            : {
                depositUrl: input.depositUrl,
                depositSecret: input.depositSecret,
                ...(input.subscriptionId ? { subscriptionId: input.subscriptionId } : {}),
                ...(input.clientState ? { clientState: input.clientState } : {}),
                ...(input.notificationUrl ? { notificationUrl: input.notificationUrl } : {}),
              }),
        },
      })) as OutlookWatchResult;
    } catch (error) {
      log.warn("outlook watch failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return { status: "error", error: refusal(0, null) };
    }
    if (!result.ok) return { status: "error", error: refusal(result.status, result.body) };
    const { ok: _ok, ...data } = result;
    return { status: "ok", data: { ...data, connectionId } };
  }

  /** Stop the gateway passing a mailbox on. The Graph subscription is left to
   *  lapse: another Rome on the same mailbox shares it. */
  async function stopAtGateway(mailboxId: string): Promise<ActionResult> {
    const instanceToken = await bearer();
    if (!instanceToken) return NOT_LINKED;
    try {
      const response = await fetchImpl(new URL("/v1/watch", options.gatewayUrl), {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${instanceToken}`,
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        },
        cache: "no-store",
        body: JSON.stringify({ mailboxId }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      if (!response.ok) return { status: "error", error: refusal(response.status, body) };
      return { status: "ok", data: body ?? {} };
    } catch {
      return { status: "error", error: refusal(0, null) };
    }
  }

  // Starts, stops and renewals take turns: each reads the whole list and
  // writes it back, so two at once would lose one. Core runs in one process.
  let queue: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(task: () => Promise<T>): Promise<T> => {
    const next = queue.then(task);
    queue = next.catch(() => undefined);
    return next;
  };
  /** Keep `watch` as the only one: a Rome watches the one Outlook mailbox it connected. */
  async function keep(watch: OutlookWatch): Promise<void> {
    const before = await options.watches.get();
    for (const old of before.filter((w) => w.mailboxId !== watch.mailboxId)) {
      // The connection now reads another mailbox: stop passing the old one on.
      const stopped = await stopAtGateway(old.mailboxId);
      if (stopped.status !== "ok")
        log.warn("outlook watch of a former mailbox not stopped", { error: errorOf(stopped) });
    }
    await options.watches.set([watch]);
  }

  /** Watch with the deposit address and secret given, renewing the kept subscription. */
  async function watchWith(depositUrl: string, depositSecret: string): Promise<ActionResult> {
    const [kept] = await options.watches.get();
    const result = await call({
      kind: "watch",
      depositUrl,
      depositSecret,
      subscriptionId: kept?.subscriptionId,
      clientState: kept?.clientState,
      notificationUrl: kept?.notificationUrl,
    });
    if (result.status === "ok") {
      const data = result.data as Record<string, unknown>;
      await keep({
        mailboxId: String(data.mailboxId),
        emailAddress: String(data.emailAddress),
        depositUrl,
        depositSecret,
        ...(typeof data.subscriptionId === "string" ? { subscriptionId: data.subscriptionId } : {}),
        ...(typeof data.clientState === "string" ? { clientState: data.clientState } : {}),
        ...(typeof data.notificationUrl === "string"
          ? { notificationUrl: data.notificationUrl }
          : {}),
      });
    }
    return result;
  }

  /** Send the kept watch again. Nothing to renew answers NOT_WATCHED. */
  async function renewKept(): Promise<ActionResult> {
    const kept = await options.watches.get();
    if (kept.length === 0) return NOT_WATCHED;
    const found = await mailbox();
    if (found.refused === NOT_CONNECTED) {
      // Outlook was disconnected: nothing is left to notify this Rome of.
      for (const watch of kept) await stopAtGateway(watch.mailboxId);
      await options.watches.set([]);
      return NOT_CONNECTED;
    }
    // A broken connection may be reconnected: keep its watches for then.
    if (found.refused) return found.refused;
    const [watch] = kept;
    return watchWith(watch.depositUrl, watch.depositSecret);
  }

  actions.register({
    config: WATCH_CONFIG,
    inputSchema: z.toJSONSchema(watchSchema),
    async execute(args) {
      const parsed = watchSchema.safeParse(args);
      if (!parsed.success) return { status: "error", error: parsed.error.issues[0].message };
      const { depositUrl, depositSecret, dryRun, renew, stop } = parsed.data;
      if (stop) {
        return inTurn(async () => {
          const kept = await options.watches.get();
          for (const watch of kept) {
            const result = await stopAtGateway(watch.mailboxId);
            if (result.status !== "ok") return result;
          }
          await options.watches.set([]);
          return { status: "ok", data: { stopped: kept.map((w) => w.emailAddress) } };
        });
      }
      if (renew) return inTurn(renewKept);
      if (dryRun || !depositUrl || !depositSecret) {
        const result = await call({ kind: "check" });
        if (result.status !== "ok") return result;
        const { mailboxId } = result.data as { mailboxId: string };
        const watching = (await options.watches.get()).some((w) => w.mailboxId === mailboxId);
        return { status: "ok", data: { ...(result.data as object), watching } };
      }
      return inTurn(() => watchWith(depositUrl, depositSecret));
    },
  });

  return {
    async renew() {
      await inTurn(async () => {
        const result = await renewKept();
        if (result.status !== "ok" && result !== NOT_WATCHED && result !== NOT_CONNECTED)
          log.warn("outlook watch not renewed", { error: errorOf(result) });
      });
    },
  };
}

/** Renew the kept watches a minute after boot, then every six hours. Returns a
 *  stop function for shutdown. */
export function startOutlookWatchRenewal(renew: () => Promise<void>): () => void {
  const run = () => {
    void renew().catch((error: unknown) =>
      log.warn("outlook watch renewal failed", {
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  };
  const first = setTimeout(run, OUTLOOK_WATCH_RENEW_DELAY_MS);
  first.unref?.();
  const every = setInterval(run, OUTLOOK_WATCH_RENEW_INTERVAL_MS);
  every.unref?.();
  return () => {
    clearTimeout(first);
    clearInterval(every);
  };
}

/**
 * The same action in an action worker: the connector's actions run there, and
 * only main holds the Outlook connection and the kept watches, so each call is
 * handed to main (app-host/connection-tool-calls.ts).
 */
export function registerOutlookWatchActionProxy(
  actions: Pick<ActionRegistry, "register">,
  forward: (args: Record<string, unknown>) => Promise<ActionResult>,
): void {
  actions.register({
    config: WATCH_CONFIG,
    inputSchema: z.toJSONSchema(watchSchema),
    execute: (args) => forward(args as Record<string, unknown>),
  });
}

// New inbox mail of Rome's Google connection, announced instead of polled.
// Gmail publishes a mailbox's changes to a Pub/Sub topic in the Google Cloud
// project of Rome Cloud's OAuth client; Rome Cloud's Google gateway passes each
// announcement to the instances that watch that mailbox, through their relay
// mailboxes. This action asks for that: the gateway checks the mailbox with one
// profile read of the connection's token, and Gmail's `users.watch` starts the
// announcements. The connector takes the deposits and reads what changed.
// Contract: rome-cloud docs/google-gateway.md.

import { z } from "zod";
import type { ActionRegistry, ActionResult } from "../../apps/actions/types.js";
import { cloudBearer } from "../../instance/instance-identity.js";
import { createLogger } from "../../logger.js";
import type { ConnectionRegistry } from "../registry.js";
import type { Actor } from "../types.js";
import type { GmailWatchResult } from "./api.js";

export const GMAIL_WATCH_ACTION = "core:gmail_watch";
/** The setting that keeps the watches to renew. */
export const GMAIL_WATCHES_KEY = "gmailWatches";

const log = createLogger("gmail-watch");

const READ_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
/** One call to the gateway: a profile read at Gmail, then `users.watch`. */
const REQUEST_TIMEOUT_MS = 30_000;
/**
 * How often the watches are sent again: four times within the gateway's
 * one-day lease. Gmail lets a watch lapse after seven days.
 */
export const GMAIL_WATCH_RENEW_INTERVAL_MS = 6 * 60 * 60_000;
const GMAIL_WATCH_RENEW_DELAY_MS = 60_000;

const watchSchema = z
  .object({
    /** The relay mailbox address announcements go to, and the secret they are
     *  signed with. Not needed to check or to stop. */
    depositUrl: z.string().url().optional(),
    depositSecret: z.string().min(32).max(256).optional(),
    /** Only check that the mailbox can be watched; record nothing. */
    dryRun: z.boolean().optional(),
    /** Stop receiving the mailbox's announcements. */
    stop: z.boolean().optional(),
  })
  .strict()
  .refine((value) => value.dryRun || value.stop || (value.depositUrl && value.depositSecret), {
    message: "depositUrl and depositSecret are required to watch the mailbox.",
  });

/** A mailbox this Rome receives announcements for, as last sent to the gateway. */
export interface GmailWatch {
  emailAddress: string;
  depositUrl: string;
  depositSecret: string;
}

/** Where the watches are kept, so they can be renewed. */
export interface GmailWatchStore {
  get(): Promise<GmailWatch[]>;
  set(watches: GmailWatch[]): Promise<void>;
}

export interface GmailWatchOptions {
  /** The Google gateway Worker's origin (`config.googleGatewayUrl`). */
  gatewayUrl: string;
  fetchImpl?: typeof fetch;
  bearer?: () => Promise<string | null>;
  /** Keeps every watch the action starts, and drops it when it stops. */
  watches: GmailWatchStore;
}

const NOT_CONNECTED: ActionResult = {
  status: "error",
  error: "gmail_not_connected: Gmail is not connected.",
};
const BROKEN: ActionResult = {
  status: "error",
  error:
    "gmail_connection_broken: Gmail needs reconnecting. Ask the guardian to reconnect Gmail in Settings → Connections.",
};
const NO_READ_SCOPE: ActionResult = {
  status: "error",
  error:
    "gmail_not_connected: Gmail is connected without read permission. Ask the guardian to reconnect Gmail to grant it.",
};

/** What a refusal from the gateway or Gmail means, in words an agent can act on. */
function refusal(status: number, body: Record<string, unknown> | null): string {
  const code = typeof body?.error === "string" ? body.error : `http_${status}`;
  switch (code) {
    case "bad_user_token":
      return "gmail_connection_broken: Google refused this Rome's token. Ask the guardian to reconnect Gmail in Settings → Connections.";
    case "no_gmail_access":
      return "gmail_not_connected: This Google account has no Gmail this connection can read. Ask the guardian to reconnect Gmail to grant it.";
    case "invalid_token":
      return "gmail_watch_unavailable: Rome Cloud did not accept this Rome. Link it again in Settings.";
    case "gateway_unconfigured":
      return "gmail_watch_unavailable: Rome Cloud has not set up Gmail announcements yet. New mail cannot be followed until it does.";
    case "gmail_watch_refused":
      return `gmail_watch_unavailable: Gmail refused to announce this mailbox (${status}). Try again later.`;
    default:
      return `gmail_watch_unavailable: Rome's Google service answered ${status || "nothing"} (${code}). Try again later.`;
  }
}

const WATCH_CONFIG = {
  name: GMAIL_WATCH_ACTION,
  type: "system",
  description:
    "Receive, or stop receiving, announcements of new inbox mail in the connected Gmail mailbox, through Rome Cloud's Google gateway and the relay mailbox. The connector calls this when it follows Gmail or sets a wait on its new mail; agents normally follow through the Concierge instead. Answers the mailbox's emailAddress and, when it starts a watch, the historyId Gmail's announcements continue from. gmail_not_connected or gmail_connection_broken: Gmail needs connecting or reconnecting. gmail_watch_unavailable: Rome Cloud cannot announce mail now.",
  complexity: "simple",
  speed: "moderate",
  reliability: "high",
  sideEffects: "write",
  // Signs what the gateway deposits: no record keeps it.
  secretArgs: ["depositSecret"],
} as const;

const sameMailbox = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const errorOf = (result: ActionResult) =>
  result.status === "error" ? result.error : result.status;

/**
 * Register `core:gmail_watch`, and return `renew`, which sends every kept watch
 * again. The gateway keeps a watch a day and Gmail seven, and a follow or wait
 * set once must keep working, so every watch the action starts is kept and
 * renewed until it is stopped or Google is disconnected.
 */
export function registerGmailWatchAction(
  actions: Pick<ActionRegistry, "register">,
  connections: Pick<ConnectionRegistry, "find" | "grantOf"> | undefined,
  options: GmailWatchOptions,
): { renew: () => Promise<void> } {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const bearer = options.bearer ?? cloudBearer;

  type Call =
    | { kind: "check" }
    | ({ kind: "watch" } & Pick<GmailWatch, "depositUrl" | "depositSecret">);

  type Mailbox =
    | { refused: ActionResult }
    | { refused?: undefined; connectionId: string; act: Actor };

  /** The connected Google mailbox, or why there is none to watch. */
  async function mailbox(): Promise<Mailbox> {
    const found = connections?.find("google").filter((c) => c.state() !== null) ?? [];
    if (found.length === 0) return { refused: NOT_CONNECTED };
    const [connection] = found;
    const act = connection.act;
    if (found.length !== 1 || connection.state() !== "working" || !act) return { refused: BROKEN };
    const scopes = (await connections?.grantOf(connection.id))?.profile?.scopes;
    if (!Array.isArray(scopes) || !scopes.includes(READ_SCOPE)) return { refused: NO_READ_SCOPE };
    return { connectionId: connection.id, act };
  }

  /** One watch, or a check, through the connection's Actor: its token stays there. */
  async function call(input: Call): Promise<ActionResult> {
    const found = await mailbox();
    if (found.refused) return found.refused;
    const { connectionId, act } = found;
    const instanceToken = await bearer();
    if (!instanceToken)
      return {
        status: "error",
        error: "gmail_watch_unavailable: This Rome is not linked to Rome Cloud.",
      };
    let result: GmailWatchResult;
    try {
      result = (await act.invoke({
        operation: "watch",
        input: {
          gatewayUrl: options.gatewayUrl,
          instanceToken,
          ...(input.kind === "check"
            ? { dryRun: true }
            : { depositUrl: input.depositUrl, depositSecret: input.depositSecret }),
        },
      })) as GmailWatchResult;
    } catch (error) {
      log.warn("gmail watch failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return { status: "error", error: refusal(0, null) };
    }
    if (!result.ok) return { status: "error", error: refusal(result.status, result.body) };
    const { ok: _ok, ...data } = result;
    return { status: "ok", data: { ...data, connectionId } };
  }

  /** Stop the gateway passing a mailbox on. Gmail's own watch is left to lapse:
   *  another Rome may watch the same mailbox, and `users.stop` would end its
   *  announcements too. */
  async function stopAtGateway(emailAddress: string): Promise<ActionResult> {
    const instanceToken = await bearer();
    if (!instanceToken)
      return {
        status: "error",
        error: "gmail_watch_unavailable: This Rome is not linked to Rome Cloud.",
      };
    try {
      const response = await fetchImpl(new URL("/v1/watch", options.gatewayUrl), {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${instanceToken}`,
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        },
        cache: "no-store",
        body: JSON.stringify({ emailAddress }),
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
  /** Keep `watch` as the only one: a Rome watches the one Google mailbox it connected. */
  async function keep(watch: GmailWatch): Promise<void> {
    const before = await options.watches.get();
    for (const old of before.filter((w) => !sameMailbox(w.emailAddress, watch.emailAddress))) {
      // The connection now reads another mailbox: stop passing the old one on.
      const stopped = await stopAtGateway(old.emailAddress);
      if (stopped.status !== "ok")
        log.warn("gmail watch of a former mailbox not stopped", { error: errorOf(stopped) });
    }
    await options.watches.set([watch]);
  }

  actions.register({
    config: WATCH_CONFIG,
    inputSchema: z.toJSONSchema(watchSchema),
    async execute(args) {
      const parsed = watchSchema.safeParse(args);
      if (!parsed.success) return { status: "error", error: parsed.error.issues[0].message };
      const { depositUrl, depositSecret, dryRun, stop } = parsed.data;
      if (stop) {
        return inTurn(async () => {
          const kept = await options.watches.get();
          for (const watch of kept) {
            const result = await stopAtGateway(watch.emailAddress);
            if (result.status !== "ok") return result;
          }
          await options.watches.set([]);
          return { status: "ok", data: { stopped: kept.map((w) => w.emailAddress) } };
        });
      }
      if (dryRun || !depositUrl || !depositSecret) {
        const result = await call({ kind: "check" });
        if (result.status !== "ok") return result;
        const { emailAddress } = result.data as { emailAddress: string };
        const watching = (await options.watches.get()).some((w) =>
          sameMailbox(w.emailAddress, emailAddress),
        );
        return { status: "ok", data: { ...(result.data as object), watching } };
      }
      return inTurn(async () => {
        const result = await call({ kind: "watch", depositUrl, depositSecret });
        if (result.status === "ok") {
          const { emailAddress } = result.data as { emailAddress: string };
          await keep({ emailAddress, depositUrl, depositSecret });
        }
        return result;
      });
    },
  });

  return {
    async renew() {
      await inTurn(async () => {
        const kept = await options.watches.get();
        if (kept.length === 0) return;
        const found = await mailbox();
        if (found.refused === NOT_CONNECTED) {
          // Google was disconnected: nothing is left to announce to this Rome.
          for (const watch of kept) await stopAtGateway(watch.emailAddress);
          await options.watches.set([]);
          return;
        }
        // A broken connection may be reconnected: keep its watches for then.
        if (found.refused) return;
        const [watch] = kept;
        const result = await call({ kind: "watch", ...watch });
        if (result.status !== "ok") {
          log.warn("gmail watch not renewed", { error: errorOf(result) });
          return;
        }
        const { emailAddress } = result.data as { emailAddress: string };
        await keep({ ...watch, emailAddress });
      });
    },
  };
}

/** Renew the kept watches a minute after boot, then every six hours. Returns a
 *  stop function for shutdown. */
export function startGmailWatchRenewal(renew: () => Promise<void>): () => void {
  const run = () => {
    void renew().catch((error: unknown) =>
      log.warn("gmail watch renewal failed", {
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  };
  const first = setTimeout(run, GMAIL_WATCH_RENEW_DELAY_MS);
  first.unref?.();
  const every = setInterval(run, GMAIL_WATCH_RENEW_INTERVAL_MS);
  every.unref?.();
  return () => {
    clearTimeout(first);
    clearInterval(every);
  };
}

/**
 * The same action in an action worker: the connector's actions run there, and
 * only main holds the Google connection and the kept watches, so each call is
 * handed to main (app-host/connection-tool-calls.ts).
 */
export function registerGmailWatchActionProxy(
  actions: Pick<ActionRegistry, "register">,
  forward: (args: Record<string, unknown>) => Promise<ActionResult>,
): void {
  actions.register({
    config: WATCH_CONFIG,
    inputSchema: z.toJSONSchema(watchSchema),
    execute: (args) => forward(args as Record<string, unknown>),
  });
}

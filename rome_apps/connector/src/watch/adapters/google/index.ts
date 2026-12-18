import { gmailMessage } from "../../../api/mail-events.js";
// Gmail through Rome's own Google connection: new mail in the inbox, announced
// by Gmail through Rome Cloud's Google gateway instead of polled. The source is
// named after the connection (`google`), so a follower lists it under the
// connection. Its credential stays in core: every read goes through
// `core:gmail_read`, and the watch through `core:gmail_watch`.

import { KIND_OFF } from "../../shared/event.js";
import { MAIL_OPTIONS } from "../../shared/mail.js";
import { NO_RELAY_REASON } from "../../shared/status.js";
import type { WatchAdapter, Watchable, WatchEnv } from "../../types.js";
import { normalizeGoogleMail } from "./normalize.js";
import {
  baseline,
  ensureGoogleWebhookSecret,
  GMAIL_NEW_MESSAGE_TYPE,
  GMAIL_READ_ACTION,
  GMAIL_WATCH_ACTION,
  GOOGLE_PROVIDER,
  syncMailbox,
} from "./sync.js";

export const GOOGLE_WATCHABLE: Watchable = {
  source: GOOGLE_PROVIDER,
  collection: "mail",
  label: "Gmail",
  target: null,
  kinds: [
    {
      kind: "new_mail",
      label: "New mail",
      default: true,
      // One Google mailbox is connected at a time, so the event needs no filter.
      triggers: [{ provider: GOOGLE_PROVIDER, type: GMAIL_NEW_MESSAGE_TYPE }],
    },
  ],
  options: MAIL_OPTIONS,
  // Gmail through Composio, removed: its follows (one per mailbox address, as
  // here) move to Rome's own connection.
  replaces: ["gmail"],
};

type Result = { status: string; data?: unknown; error?: string };

const run = (env: WatchEnv, name: string, args: Record<string, unknown>) =>
  env.app.appContext.runAction(name, args) as Promise<Result>;

/** The connected mailbox's address, or why it cannot be read. */
async function mailbox(env: WatchEnv): Promise<string> {
  const result = await run(env, GMAIL_READ_ACTION, { path: "/gmail/v1/users/me/profile" });
  const address = (result.data as { data?: { emailAddress?: unknown } } | undefined)?.data
    ?.emailAddress;
  if (result.status !== "ok" || typeof address !== "string" || !address)
    throw new Error(result.error ?? "Gmail did not say which mailbox is connected.");
  return address.toLowerCase();
}

/**
 * Check, or start, the mailbox's announcements, then read what is new since
 * the last read. Every follow, wait and the follower's periodic check come
 * through here, so it is also where a missed announcement is caught up.
 */
async function ensureWatch(
  env: WatchEnv,
  dryRun: boolean,
): Promise<{ ok: true; subscription: string } | { ok: false; error: string }> {
  const depositUrl = await env.relayEndpointUrl("google");
  if (!depositUrl) return { ok: false, error: NO_RELAY_REASON };
  if (dryRun) {
    const check = await run(env, GMAIL_WATCH_ACTION, { dryRun: true });
    if (check.status !== "ok") return { ok: false, error: check.error ?? check.status };
    const watching = (check.data as { watching?: unknown } | undefined)?.watching === true;
    return { ok: true, subscription: watching ? "active" : "inactive" };
  }
  const ctx = env.app.appContext;
  const depositSecret = await ensureGoogleWebhookSecret(ctx);
  const watched = await run(env, GMAIL_WATCH_ACTION, { depositUrl, depositSecret });
  if (watched.status !== "ok") return { ok: false, error: watched.error ?? watched.status };
  const { emailAddress, historyId, connectionId } = (watched.data ?? {}) as Record<string, unknown>;
  if (typeof emailAddress !== "string" || typeof historyId !== "string")
    return {
      ok: false,
      error: `${GMAIL_WATCH_ACTION} did not say where the mailbox's history is.`,
    };
  const started = await baseline(ctx, {
    emailAddress,
    historyId,
    connectionId: typeof connectionId === "string" ? connectionId : "",
  });
  if (!started) {
    // A check of a watch that already runs: read what an announcement may have missed.
    await syncMailbox(ctx, emailAddress).catch((error: unknown) =>
      ctx.log.warn("gmail catch-up read failed", {
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
  return { ok: true, subscription: started ? "created" : "existing" };
}

export function createGoogleAdapter(): WatchAdapter {
  return {
    source: GOOGLE_PROVIDER,
    catalog: GOOGLE_WATCHABLE,
    events: [gmailMessage.topic],
    connected: async (env) => {
      try {
        await mailbox(env);
        return true;
      } catch {
        return false;
      }
    },
    account: mailbox,
    ensure: (env, { dryRun }) => ensureWatch(env, dryRun),
    ensureEvent: (env, { dryRun }) => ensureWatch(env, dryRun),
    async normalize(env, { eventName, payload, account, kinds }) {
      if (eventName !== gmailMessage.topic) return null;
      if (!kinds.includes("new_mail")) return { keep: false, reason: KIND_OFF };
      const mail = gmailMessage.schema.safeParse(payload);
      if (!mail.success) return { keep: false, reason: "invalid mail payload" };
      return normalizeGoogleMail(env.app.appContext, mail.data, account);
    },
  };
}

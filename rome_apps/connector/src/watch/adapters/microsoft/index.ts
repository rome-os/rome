import { outlookMessage } from "../../../api/mail-events.js";
// Outlook through Rome's own Outlook connection (kind `microsoft`): new mail
// in the inbox, notified by Microsoft Graph through Rome Cloud's Microsoft
// gateway instead of polled. The source is named after the connection
// (`microsoft`), so a follower lists it under the connection. Its credential
// stays in core: every read goes through `core:outlook_read`, and the watch
// through `core:outlook_watch`.

import { KIND_OFF } from "../../shared/event.js";
import { MAIL_OPTIONS } from "../../shared/mail.js";
import { NO_RELAY_REASON } from "../../shared/status.js";
import type { WatchAdapter, Watchable, WatchEnv } from "../../types.js";
import { normalizeOutlookMail } from "./normalize.js";
import {
  baseline,
  ensureMicrosoftWebhookSecret,
  MICROSOFT_PROVIDER,
  OUTLOOK_NEW_MESSAGE_TYPE,
  OUTLOOK_READ_ACTION,
  OUTLOOK_WATCH_ACTION,
  syncMailbox,
} from "./sync.js";

export const MICROSOFT_WATCHABLE: Watchable = {
  source: MICROSOFT_PROVIDER,
  collection: "mail",
  label: "Outlook",
  target: null,
  kinds: [
    {
      kind: "new_mail",
      label: "New mail",
      default: true,
      // One Outlook mailbox is connected at a time, so the event needs no filter.
      triggers: [{ provider: MICROSOFT_PROVIDER, type: OUTLOOK_NEW_MESSAGE_TYPE }],
    },
  ],
  options: MAIL_OPTIONS,
};

type Result = { status: string; data?: unknown; error?: string };

const run = (env: WatchEnv, name: string, args: Record<string, unknown>) =>
  env.app.appContext.runAction(name, args) as Promise<Result>;

/** The connected mailbox's address (`mail`, else the user principal name), or why it cannot be read. */
async function mailbox(env: WatchEnv): Promise<string> {
  const result = await run(env, OUTLOOK_READ_ACTION, { path: "/v1.0/me" });
  const me = (result.data as { data?: { mail?: unknown; userPrincipalName?: unknown } } | undefined)
    ?.data;
  const address = typeof me?.mail === "string" && me.mail ? me.mail : me?.userPrincipalName;
  if (result.status !== "ok" || typeof address !== "string" || !address)
    throw new Error(result.error ?? "Outlook did not say which mailbox is connected.");
  return address.toLowerCase();
}

/**
 * Check, or start, the inbox's notifications, then read what is new since the
 * last read. Every follow, wait and the follower's periodic check come through
 * here, so it is also where a missed notification is caught up.
 */
async function ensureWatch(
  env: WatchEnv,
  dryRun: boolean,
): Promise<{ ok: true; subscription: string } | { ok: false; error: string }> {
  const depositUrl = await env.relayEndpointUrl("microsoft");
  if (!depositUrl) return { ok: false, error: NO_RELAY_REASON };
  if (dryRun) {
    const check = await run(env, OUTLOOK_WATCH_ACTION, { dryRun: true });
    if (check.status !== "ok") return { ok: false, error: check.error ?? check.status };
    const watching = (check.data as { watching?: unknown } | undefined)?.watching === true;
    return { ok: true, subscription: watching ? "active" : "inactive" };
  }
  const ctx = env.app.appContext;
  const depositSecret = await ensureMicrosoftWebhookSecret(ctx);
  const watched = await run(env, OUTLOOK_WATCH_ACTION, { depositUrl, depositSecret });
  if (watched.status !== "ok") return { ok: false, error: watched.error ?? watched.status };
  const { mailboxId, emailAddress, connectionId } = (watched.data ?? {}) as Record<string, unknown>;
  if (typeof mailboxId !== "string" || typeof emailAddress !== "string")
    return { ok: false, error: `${OUTLOOK_WATCH_ACTION} did not say which mailbox it watches.` };
  const started = await baseline(ctx, {
    mailboxId,
    emailAddress,
    connectionId: typeof connectionId === "string" ? connectionId : "",
  });
  // A check of a watch that runs reads what a notification may have missed. A
  // new one reads nothing yet: a follow arms its routines only after this, so
  // mail read now would reach no one. The first notification or check reads
  // it, from where the watch began.
  if (!started) {
    await syncMailbox(ctx, mailboxId).catch((error: unknown) =>
      ctx.log.warn("outlook catch-up read failed", {
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
  return { ok: true, subscription: started ? "created" : "existing" };
}

export function createMicrosoftAdapter(): WatchAdapter {
  return {
    source: MICROSOFT_PROVIDER,
    catalog: MICROSOFT_WATCHABLE,
    events: [outlookMessage.topic],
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
      if (eventName !== outlookMessage.topic) return null;
      if (!kinds.includes("new_mail")) return { keep: false, reason: KIND_OFF };
      const mail = outlookMessage.schema.safeParse(payload);
      if (!mail.success) return { keep: false, reason: "invalid mail payload" };
      return normalizeOutlookMail(env.app.appContext, mail.data, account);
    },
  };
}

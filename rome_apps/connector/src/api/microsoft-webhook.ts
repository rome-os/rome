// Microsoft Graph's notifications for Rome's Outlook connection, as Rome Cloud's
// Microsoft gateway deposits them in this instance's relay mailbox: the body
// is `{ mailboxId, resubscribe }`, signed with `x-rome-microsoft-signature`,
// the hex HMAC-SHA256 of the exact body under the secret this instance gave
// the gateway (rome-cloud gateway/src/microsoft/directory.ts `postDeposit`). A
// deposit says only that the mailbox changed; what changed is read from the
// inbox's delta (watch/adapters/microsoft/sync.ts). `resubscribe` means Graph
// asked for the subscription to be renewed or made again.

import type { RomeAppContext } from "@rome-os/app-runtime";
import { OUTLOOK_WATCH_ACTION, syncMailbox } from "../watch/adapters/microsoft/sync.js";
import { signedByGateway } from "./google-webhook.js";
import { SettingsStore } from "./settings-store.js";

export const MICROSOFT_DEPOSIT_HEADER = "x-rome-microsoft";
export const MICROSOFT_SIGNATURE_HEADER = "x-rome-microsoft-signature";

/**
 * Take one deposit. 200 once what changed is stored, or when there is nothing
 * to read: a mailbox this Rome does not watch, or an Outlook connection that
 * is gone or broken. 401 for a deposit the gateway did not sign. 503 only when
 * a read failed that may work in seconds, so the relay delivers it again; the
 * relay holds later deposits behind one it retries, so a deposit that cannot
 * be read soon is never retried. A read missed either way is caught up by the
 * next notification or the follower's next check.
 */
export async function handleMicrosoftDeposit(
  ctx: Pick<RomeAppContext, "db" | "log" | "runAction">,
  body: Uint8Array,
  signature: string | undefined,
): Promise<Response> {
  const secret = await new SettingsStore(ctx.db).get("microsoftWebhookSecret");
  if (!secret || !signedByGateway(body, signature, secret)) {
    ctx.log.warn("microsoft deposit signature failed", {});
    return new Response(null, { status: 401 });
  }
  let deposit: { mailboxId?: unknown; resubscribe?: unknown };
  try {
    deposit = JSON.parse(new TextDecoder().decode(body)) as typeof deposit;
  } catch {
    return new Response(null, { status: 400 });
  }
  const { mailboxId, resubscribe } = deposit;
  if (typeof mailboxId !== "string" || !mailboxId) return new Response(null, { status: 400 });
  if (resubscribe === true) {
    // Graph needs a fresh token on the subscription, or dropped it. A renewal
    // that fails now is tried again by core's six-hourly renewal.
    const renewed = (await ctx.runAction(OUTLOOK_WATCH_ACTION, { renew: true })) as {
      status: string;
      error?: string;
    };
    if (renewed.status !== "ok")
      ctx.log.warn("outlook subscription not renewed", { error: renewed.error ?? renewed.status });
  }
  try {
    const outcome = await syncMailbox(ctx, mailboxId);
    if (outcome.kind === "not_watched")
      ctx.log.info("microsoft deposit for a mailbox not watched", {});
    if (outcome.kind === "no_connection")
      ctx.log.warn("microsoft deposit dropped: Outlook is not connected or needs reconnecting", {});
    return Response.json({ ok: true, ...outcome });
  } catch (error) {
    ctx.log.warn("microsoft deposit not read", {
      error: error instanceof Error ? error.message : String(error),
    });
    return new Response(null, { status: 503 });
  }
}

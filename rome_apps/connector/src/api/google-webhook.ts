// Gmail's announcements for Rome's Google connection, as Rome Cloud's Google
// gateway deposits them in this instance's relay mailbox: the body is
// `{ emailAddress, historyId }`, signed with `x-rome-google-signature`, the hex
// HMAC-SHA256 of the exact body under the secret this instance gave the
// gateway (rome-cloud gateway/src/google/directory.ts `postDeposit`). An
// announcement says only that the mailbox changed; what changed is read from
// Gmail's history (watch/adapters/google/sync.ts).

import { createHmac, timingSafeEqual } from "node:crypto";
import type { RomeAppContext } from "@rome-os/app-runtime";
import { syncMailbox } from "../watch/adapters/google/sync.js";
import { SettingsStore } from "./settings-store.js";

export const GOOGLE_DEPOSIT_HEADER = "x-rome-google";
export const GOOGLE_SIGNATURE_HEADER = "x-rome-google-signature";

/** Whether `signature` is the gateway's signature of `body` under `secret`. */
export function signedByGateway(body: Uint8Array, signature: string | undefined, secret: string) {
  if (!signature || !/^[0-9a-f]{64}$/.test(signature)) return false;
  const expected = createHmac("sha256", secret).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(signature, "hex"));
}

/**
 * Take one deposit. 200 once what changed is stored, or when there is nothing
 * to read: a mailbox this Rome does not watch, or a Google connection that is
 * gone or broken. 401 for a deposit the gateway did not sign. 503 only when a
 * read failed that may work in seconds, so the relay delivers it again; the
 * relay holds later deposits behind one it retries, so a deposit that cannot
 * be read soon is never retried. A read missed either way is caught up by the
 * next announcement or the follower's next check.
 */
export async function handleGoogleDeposit(
  ctx: Pick<RomeAppContext, "db" | "log" | "runAction">,
  body: Uint8Array,
  signature: string | undefined,
): Promise<Response> {
  const secret = await new SettingsStore(ctx.db).get("googleWebhookSecret");
  if (!secret || !signedByGateway(body, signature, secret)) {
    ctx.log.warn("google deposit signature failed", {});
    return new Response(null, { status: 401 });
  }
  let emailAddress: unknown;
  try {
    ({ emailAddress } = JSON.parse(new TextDecoder().decode(body)) as { emailAddress?: unknown });
  } catch {
    return new Response(null, { status: 400 });
  }
  if (typeof emailAddress !== "string" || !emailAddress) return new Response(null, { status: 400 });
  try {
    const outcome = await syncMailbox(ctx, emailAddress);
    if (outcome.kind === "not_watched")
      ctx.log.info("google deposit for a mailbox not watched", {});
    if (outcome.kind === "no_connection")
      ctx.log.warn("google deposit dropped: Google is not connected or needs reconnecting", {});
    return Response.json({ ok: true, ...outcome });
  } catch (error) {
    ctx.log.warn("google deposit not read", {
      error: error instanceof Error ? error.message : String(error),
    });
    return new Response(null, { status: 503 });
  }
}

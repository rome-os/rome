// Composio trigger events, as Rome Cloud's Composio gateway deposits them in
// this instance's relay mailbox: the body is `{ id, event }`, where `id` is
// Composio's delivery id and `event` is Composio's V3 event as it came,
// signed with `x-rome-composio-signature`, the hex HMAC-SHA256 of the exact
// body under the deposit secret this instance gave the gateway when it
// subscribed (shared.ts `ensureComposioDepositSecret`).

import { createHmac, timingSafeEqual } from "node:crypto";
import type { RomeAppContext } from "@rome-os/app-runtime";
import { SettingsStore } from "./settings-store.js";

export const COMPOSIO_DEPOSIT_HEADER = "x-rome-composio";
export const COMPOSIO_SIGNATURE_HEADER = "x-rome-composio-signature";

export type ComposioDeposit =
  | { kind: "event"; id: string; event: unknown }
  | { kind: "unsigned" }
  | { kind: "malformed" };

/** Opens one deposit: its delivery id and event once the gateway's signature checks out. */
export async function readComposioDeposit(
  ctx: Pick<RomeAppContext, "db">,
  body: Uint8Array,
  signature: string | undefined,
): Promise<ComposioDeposit> {
  const secret = await new SettingsStore(ctx.db).get("composioDepositSecret");
  if (!secret || !signedByGateway(body, signature, secret)) return { kind: "unsigned" };
  let parsed: { id?: unknown; event?: unknown };
  try {
    parsed = JSON.parse(new TextDecoder().decode(body)) as typeof parsed;
  } catch {
    return { kind: "malformed" };
  }
  if (typeof parsed?.id !== "string" || !parsed.id) return { kind: "malformed" };
  return { kind: "event", id: parsed.id, event: parsed.event };
}

/** Whether `signature` is the gateway's signature of `body` under `secret`. */
function signedByGateway(body: Uint8Array, signature: string | undefined, secret: string) {
  if (!signature || !/^[0-9a-f]{64}$/.test(signature)) return false;
  const expected = createHmac("sha256", secret).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(signature, "hex"));
}

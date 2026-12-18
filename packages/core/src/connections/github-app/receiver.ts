import { EventsError } from "../../events/events.js";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { EventService } from "../../events/event-service.js";
import { headerOf, type MailboxAnswer, type MailboxDelivery } from "../mailbox.js";

/** Rome Cloud signs the original bytes with this instance's GitHub App secret. */
export function githubAppReceiver(
  secret: () => string | undefined,
  events: Pick<EventService, "publish">,
  ready: () => boolean = () => true,
  admission?: (id: number) => "accepted" | "not_yet" | "rejected",
) {
  return {
    async receive(
      { method, path, headers, body }: MailboxDelivery & { method: string },
      signal: AbortSignal,
    ): Promise<MailboxAnswer> {
      if (method !== "POST" || path?.length || !body) return "rejected";
      const key = secret();
      const signature = headerOf(headers, "x-hub-signature-256");
      if (!key || !signature || !/^sha256=[0-9a-f]{64}$/.test(signature)) return "rejected";
      const expected = createHmac("sha256", key).update(body).digest();
      if (!timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex"))) return "rejected";
      const type = headerOf(headers, "x-github-event")?.toLowerCase();
      if (type === "ping") return "taken";
      const id = headerOf(headers, "x-github-delivery");
      if (!type || !/^[a-z0-9_]+$/.test(type) || !id) return "rejected";
      let payload: unknown;
      try {
        payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
      } catch {
        return "rejected";
      }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return "rejected";
      // Publishing snapshots listeners and deduplicates this ID even if none are ready.
      if (!ready() || signal.aborted) return "not_yet";
      // The GitHub App signs all repositories with one instance key.
      // Legacy repository hooks have their own key and no App registration.
      if (admission) {
        const repoId = (payload as { repository?: { id?: unknown } }).repository?.id;
        if (typeof repoId !== "number" || !Number.isSafeInteger(repoId) || repoId <= 0)
          return "rejected";
        const result = admission(repoId);
        if (result !== "accepted") return result;
      }
      // Match the Connector outbox so retries across the cutover reach routines once.
      try {
        await events.publish({
          name: "provider:event:github." + type,
          source: "connector",
          id,
          payload: payload as Record<string, unknown>,
        });
      } catch (error) {
        if (error instanceof EventsError) return "rejected";
        throw error;
      }
      return "taken";
    },
  };
}

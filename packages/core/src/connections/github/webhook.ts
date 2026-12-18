// Both GitHub App and repository hooks use the instance's Connector secret.
// Keep accepting their existing addresses while registrations move (#3552 D6).
import { createHmac, timingSafeEqual } from "node:crypto";
import { sql } from "drizzle-orm";
import type { RomeAppApiRequest } from "@rome-os/app-runtime";
import type { DrizzleDb } from "../../db/index.js";
import type { EventService } from "../../events/event-service.js";
import { EventsError } from "../../events/events.js";
import { headerOf } from "../mailbox.js";

function forGithub({ method, path, headers }: RomeAppApiRequest) {
  if (method.toUpperCase() !== "POST" || path[0] !== "webhook") return false;
  if (path.length === 2) return path[1] === "github";
  return (
    path.length === 1 &&
    headerOf(headers, "x-rome-mail-source") !== "agentmail" &&
    !!headerOf(headers, "x-github-event")
  );
}

function payloadOf(body: Uint8Array): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(body));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      return parsed as Record<string, unknown>;
  } catch {
    // Connector delivers an empty object for a signed body that does not parse.
  }
  return {};
}

export function githubWebhook(
  db: DrizzleDb,
  events: Pick<EventService, "keep" | "observe">,
  enabled: () => boolean,
) {
  let ready = false;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    release = resolve;
  });
  function receive(
    request: RomeAppApiRequest,
    fromRelay = false,
  ): Response | Promise<Response> | undefined {
    if (!forGithub(request)) return;
    const { headers, body } = request;
    const key = db.get<{ value: string }>(
      sql`SELECT value FROM connector__settings WHERE key='githubWebhookSecret'`,
    )?.value;
    const signature = headerOf(headers, "x-hub-signature-256");
    if (!key || !body?.length || !signature || !/^sha256=[0-9a-f]{64}$/.test(signature))
      return new Response(null, { status: 401 });
    const expected = createHmac("sha256", key).update(body).digest();
    if (!timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex")))
      return new Response(null, { status: 401 });
    const type = headerOf(headers, "x-github-event");
    if (type === "ping") return Response.json({ ok: true, ping: true });
    const id = headerOf(headers, "x-github-delivery");
    if (!id || !type) return new Response(null, { status: 400 });
    if (!ready) {
      // The relay keeps an untaken request. A direct GitHub POST has no
      // automatic retry, so wait for listeners after checking the signature.
      if (fromRelay) return new Response(null, { status: 503 });
      return started.then(() => {
        if (!ready || !enabled()) return new Response(null, { status: 503 });
        return receive(request) ?? new Response(null, { status: 400 });
      });
    }
    const eventType = type.toLowerCase();
    const name = "provider:event:github." + eventType;
    const payload = payloadOf(body);
    const event = { name, id, source: "connector", payload };
    try {
      const deduped = db.transaction((tx) => {
        // Keep GET /events and the existing global delivery ID check until W18.
        // No worker can claim a history row. A pending row keeps its original payload.
        const at = Math.floor(Date.now() / 1000);
        const inserted = tx.run(sql`INSERT INTO connector__emitted_events
          (event_id, topic, provider, event_type, received_at, payload_json, published_at)
          VALUES (${id}, ${name}, 'github', ${eventType}, ${at}, ${JSON.stringify(payload)}, ${at})
          ON CONFLICT(event_id) DO NOTHING`);
        if (!inserted.changes) return true;
        tx.run(sql`DELETE FROM connector__emitted_events
          WHERE event_id IN (SELECT event_id FROM connector__emitted_events
          ORDER BY received_at DESC LIMIT -1 OFFSET 500)
          AND (published_at IS NOT NULL OR publish_attempts>=5)`);
        return events.keep(event) === "repeat";
      });
      if (!deduped) events.observe(event);
      return Response.json({ ok: true, deduped });
    } catch (error) {
      if (error instanceof EventsError) return new Response(null, { status: 400 });
      throw error;
    }
  }
  return {
    receive,
    start() {
      ready = true;
      release();
    },
    stop() {
      ready = false;
      release();
    },
  };
}

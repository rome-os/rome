// `/api/personal-data/*`: where the guardian's devices push personal data, and where
// they read what Rome holds. Contract: docs/personal-data.md#routes.

import { Hono } from "hono";
import { z } from "zod";
import { enteredPerson } from "../access/require-entry.js";
import { bySignedInSession } from "../access/team.js";
import { readCappedBody } from "../lib/read-capped-body.js";
import { KeyedMutex } from "../lib/keyed-mutex.js";
import { createLogger } from "../logger.js";
import {
  type IngestEnvelope,
  ingestEnvelopeSchema,
  MAX_BATCH_BYTES,
  MAX_ITEMS_PER_BATCH,
} from "./domain/ingest.js";
import type { SourceSpec } from "./domain/source.js";
import type { PersonalDataRepository } from "./repository.js";
import { sourceSpec } from "./sources/index.js";

const log = createLogger("personal-data");

/** At most this many ingest requests per origin per minute. */
const INGESTS_PER_MINUTE = 60;

const stateSchema = z.object({ state: z.enum(["active", "paused", "off"]) });

export interface PersonalDataRoutesDeps {
  personalData: PersonalDataRepository;
  /**
   * Runs before a batch is stored, while the rows it replaces are still there.
   * A throw refuses the batch, and the device sends it again.
   */
  beforeIngest?(source: SourceSpec, envelope: IngestEnvelope, receivedAt: number): Promise<void>;
  now?: () => number;
}

export function personalDataRoutes(deps: PersonalDataRoutesDeps): Hono {
  const app = new Hono();
  const now = deps.now ?? Date.now;
  const recentIngests = new Map<string, number[]>();
  const ingesting = new KeyedMutex();

  // Only the guardian writes personal data, because the store has no owner and
  // agents read everything in it as the guardian's. A loopback caller, which an
  // agent's shell is, neither reads nor writes it here.
  app.use("/personal-data/*", async (c, next) => {
    const actor = enteredPerson(c);
    if (!bySignedInSession(actor)) {
      return c.json({ error: "Guardian session required" }, 403);
    }
    const reads = c.req.method === "GET" || c.req.method === "HEAD";
    if (!reads && actor.kind !== "guardian") {
      return c.json({ error: "Guardian session required" }, 403);
    }
    c.header("Cache-Control", "no-store");
    await next();
  });

  app.post("/personal-data/ingest", async (c) => {
    const receivedAt = now();
    // Only JSON, so a browser cannot send a batch from another page without
    // a CORS preflight.
    if (!c.req.header("content-type")?.toLowerCase().startsWith("application/json")) {
      return c.json({ error: "unsupported_media_type" }, 415);
    }
    const declared = Number(c.req.header("content-length") ?? 0);
    if (declared > MAX_BATCH_BYTES) return c.json({ error: "too_large" }, 413);
    const text = await readCappedBody(c.req.raw, MAX_BATCH_BYTES);
    if (text === undefined) return c.json({ error: "too_large" }, 413);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return c.json({ error: "bad_envelope", message: "The body is not JSON." }, 400);
    }
    const parsed = ingestEnvelopeSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: "bad_envelope", message: parsed.error.issues[0]?.message }, 400);
    }
    const envelope = parsed.data;
    const source = sourceSpec(envelope.source);
    if (!source) return c.json({ error: "unknown_source" }, 400);
    if (envelope.upserts.length + envelope.deletes.length > MAX_ITEMS_PER_BATCH) {
      return c.json({ error: "too_many_items", max: MAX_ITEMS_PER_BATCH }, 413);
    }
    const limited = rateLimited(
      recentIngests,
      `${source.source}:${envelope.origin.id}`,
      receivedAt,
    );
    if (limited) {
      c.header("Retry-After", String(limited));
      return c.json({ error: "rate_limited" }, 429);
    }
    // One batch of an origin at a time, so that what `beforeIngest` reads is
    // still what the batch replaces.
    const { response, repeated } = await ingesting.runExclusive(
      `${source.source}:${envelope.origin.id}`,
      async () => {
        await deps.beforeIngest?.(source, envelope, receivedAt);
        return deps.personalData.ingest(source, envelope, receivedAt);
      },
    );
    log.info("personal data ingested", {
      source: source.source,
      trigger: envelope.batch.trigger,
      repeated,
      status: response.status,
      inserted: response.inserted,
      updated: response.updated,
      unchanged: response.unchanged,
      deleted: response.deleted,
      rejected: response.rejected.length,
    });
    return c.json(response);
  });

  app.get("/personal-data/sources", (c) => c.json({ sources: deps.personalData.catalog() }));

  app.put("/personal-data/sources/:source/origins/:origin/state", async (c) => {
    const body = stateSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "bad_state" }, 400);
    const changed = deps.personalData.setState(
      c.req.param("source"),
      c.req.param("origin"),
      body.data.state,
    );
    if (!changed) return c.json({ error: "unknown_origin" }, 404);
    return c.json({ state: body.data.state });
  });

  app.delete("/personal-data/sources/:source/origins/:origin", (c) => {
    const result = deps.personalData.deleteOrigin(
      c.req.param("source"),
      c.req.param("origin"),
      now(),
    );
    if (!result) return c.json({ error: "unknown_origin" }, 404);
    log.info("personal data deleted", {
      source: c.req.param("source"),
      deletedPoints: result.deletedPoints,
    });
    return c.json(result);
  });

  app.get("/personal-data/sources/:source/ingests", (c) => {
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 50) || 50, 1), 500);
    return c.json({ ingests: deps.personalData.ingests(c.req.param("source"), limit) });
  });

  return app;
}

/** Seconds until the origin may ingest again, or 0 when it may now. */
function rateLimited(recent: Map<string, number[]>, key: string, at: number): number {
  const windowStart = at - 60_000;
  const kept = (recent.get(key) ?? []).filter((time) => time > windowStart);
  if (kept.length >= INGESTS_PER_MINUTE) {
    recent.set(key, kept);
    return Math.max(1, Math.ceil((kept[0] - windowStart) / 1000));
  }
  kept.push(at);
  recent.set(key, kept);
  return 0;
}

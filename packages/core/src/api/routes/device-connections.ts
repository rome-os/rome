// `/api/device-connections`: where a device reports what it lets Agents reach
// live, and where the web and the phone read it. Contract:
// docs/design/connections.md.

import { Hono } from "hono";
import { enteredPerson } from "../../access/require-entry.js";
import { bySignedInSession } from "../../access/team.js";
import { readCappedBody } from "../../lib/read-capped-body.js";
import { createLogger } from "../../logger.js";
import {
  connectionIntroSchema,
  connectionSuggestionSchema,
} from "@rome/api-types/connection-suggestions";
import type { ConnectionSuggestions } from "../../concierge/suggestions.js";
import { deviceReportSchema, MAX_REPORT_BYTES } from "../../connections/device/report.js";
import type { DeviceConnectionsRepository } from "../../connections/device/repository.js";

const log = createLogger("device-connections");

export interface DeviceConnectionRoutesDeps {
  deviceConnections: DeviceConnectionsRepository;
  /** What Rome posts once a capability is connected. Absent, nothing. */
  connectionSuggestions?: Pick<ConnectionSuggestions, "connected">;
  /** The guardian's language, which a capability's name is read in. */
  language?: () => Promise<string | null>;
  now?: () => number;
}

/** A declaration that fits its schema, or undefined; one that does not is logged. */
function declared<T>(
  schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
  value: unknown,
  what: string,
  capability: string,
): T | undefined {
  if (value === undefined) return undefined;
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  log.warn("device declaration dropped", { capability, what });
  return undefined;
}

export function deviceConnectionRoutes(deps: DeviceConnectionRoutesDeps): Hono {
  const app = new Hono();
  const now = deps.now ?? Date.now;

  // As for personal data: only the guardian reports a device, because agents
  // reach every listed device as the guardian's. A loopback caller, which an
  // agent's shell is, neither reads the list nor reports here.
  app.use("/device-connections", async (c, next) => {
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

  app.get("/device-connections", (c) => c.json({ connections: deps.deviceConnections.list() }));

  app.put("/device-connections", async (c) => {
    // Only JSON, so a browser cannot send a report from another page without
    // a CORS preflight.
    if (!c.req.header("content-type")?.toLowerCase().startsWith("application/json")) {
      return c.json({ error: "unsupported_media_type" }, 415);
    }
    const text = await readCappedBody(c.req.raw, MAX_REPORT_BYTES);
    if (text === undefined) return c.json({ error: "too_large" }, 413);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return c.json({ error: "bad_report", message: "The body is not JSON." }, 400);
    }
    const parsed = deviceReportSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: "bad_report", message: parsed.error.issues[0]?.message }, 400);
    }
    // A capability that works on no device yet and works now was just
    // connected, here or on another device: once per capability.
    const workedBefore = new Set(
      deps.deviceConnections
        .list()
        .filter((row) => row.state === "working")
        .map((row) => row.capability),
    );
    const connections = deps.deviceConnections.report(parsed.data, now());
    const suggestions = deps.connectionSuggestions;
    if (suggestions) {
      const language = await deps.language?.().catch(() => null);
      for (const reported of parsed.data.connections) {
        const { capability } = reported;
        const works = connections.some(
          (row) => row.capability === capability && row.state === "working",
        );
        if (!works || workedBefore.has(capability)) continue;
        const suggestion = declared(
          connectionSuggestionSchema,
          reported.suggestion,
          "suggestion",
          capability,
        );
        const intro = declared(connectionIntroSchema, reported.intro, "intro", capability);
        if (!suggestion && !intro) continue;
        const labels = reported.labels;
        const label =
          (language && labels?.[language]?.title) ||
          (language === "zh-TW" ? labels?.["zh-CN"]?.title : undefined) ||
          reported.title;
        void suggestions.connected({
          kind: capability,
          label,
          accountKey: capability,
          device: true,
          ...(reported.icon ? { icon: reported.icon } : {}),
          ...(suggestion ? { suggestion } : {}),
          ...(intro ? { intro } : {}),
        });
      }
    }
    log.info("device connections reported", {
      platform: parsed.data.device.platform,
      connections: connections.map((c) => `${c.capability}:${c.state}`).join(","),
    });
    return c.json({ connections });
  });

  return app;
}

// `/api/device-connections`: where a device reports what it lets Agents reach
// live, and where the web and the phone read it. Contract:
// docs/rome-node.md#devices-in-rome.

import { Effect } from "effect";
import { Hono } from "hono";
import { enteredPerson } from "../../access/require-entry.js";
import { bySignedInSession } from "../../access/team.js";
import { readCappedBody } from "../../lib/read-capped-body.js";
import { createLogger } from "../../logger.js";
import type { ConnectionIntros } from "../../concierge/connection-intros.js";
import { DEVICE_INTROS } from "../../device-abilities/intros.js";
import type { Device, Devices } from "../../devices/devices.js";
import {
  deviceReportOf,
  isOn,
  MAX_REPORT_BYTES,
  type PhoneReport,
  phoneReportSchema,
} from "../phone-report.js";

const log = createLogger("device-connections");

export interface DeviceConnectionRoutesDeps {
  devices: Pick<Devices, "list" | "tools" | "receiveReport">;
  /** What Rome posts once a capability is connected. Absent, nothing. */
  connectionIntros?: Pick<ConnectionIntros, "connected">;
  /** The guardian's language, which a capability's name is read in. */
  language?: () => Promise<string | null>;
}

/** Each ability of a device, as `GET /api/device-connections` lists it. */
function connectionsOf(device: Device) {
  return device.abilities.map((ability) => ({
    id: `${device.id}:${ability.id}`,
    device: { id: device.id, name: device.name, platform: device.platform ?? null },
    originId: device.installId ?? null,
    capability: ability.id,
    title: ability.title,
    summary: ability.summary ?? null,
    labels: ability.labels ?? {},
    icon: ability.icon ?? null,
    feeds: ability.syncs ?? null,
    state: ability.on ? "working" : "off",
    offBecause: ability.offBecause ?? null,
    lastSeenAt: device.lastSeenAt,
  }));
}

/** What the phone's app gets back: each capability it sent, with its state.
 *  A permission it denies is `broken`, which its app knows. */
function answerTo({ device, connections }: PhoneReport) {
  const lastSeenAt = new Date().toISOString();
  return connections
    .map((connection) => ({
      feeds: null,
      summary: null,
      labels: {},
      icon: null,
      ...connection,
      id: `${device.id}:${connection.capability}`,
      device: { id: device.id, name: device.name ?? null, platform: device.platform ?? null },
      originId: device.originId ?? null,
      state: isOn(connection) ? "working" : connection.permission === "denied" ? "broken" : "off",
      lastSeenAt,
    }))
    .sort((a, b) => (a.capability < b.capability ? -1 : 1));
}

export function deviceConnectionRoutes(deps: DeviceConnectionRoutesDeps): Hono {
  const app = new Hono();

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

  app.get("/device-connections", async (c) => {
    const devices = await Effect.runPromise(deps.devices.list());
    return c.json({ connections: devices.flatMap(connectionsOf) });
  });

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
    const parsed = phoneReportSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: "bad_report", message: parsed.error.issues[0]?.message }, 400);
    }
    const { devices } = deps;
    const { id } = parsed.data.device;
    // A capability that works on no device yet and works now was just
    // connected, here or on another device: once per capability.
    const onBefore = new Set(Effect.runSync(devices.tools()).map(({ ability }) => ability));
    Effect.runSync(devices.receiveReport(deviceReportOf(parsed.data)));
    const connections = answerTo(parsed.data);
    const intros = deps.connectionIntros;
    if (intros) {
      const onHere = new Set(
        Effect.runSync(devices.tools())
          .filter((tool) => tool.devices.some(({ device }) => device === id))
          .map(({ ability }) => ability),
      );
      const language = await deps.language?.().catch(() => null);
      for (const reported of parsed.data.connections) {
        const { capability } = reported;
        if (!onHere.has(capability) || onBefore.has(capability)) continue;
        const intro = Object.hasOwn(DEVICE_INTROS, capability)
          ? DEVICE_INTROS[capability]
          : undefined;
        if (!intro) continue;
        const labels = reported.labels;
        const label =
          (language && labels?.[language]?.title) ||
          (language === "zh-TW" ? labels?.["zh-CN"]?.title : undefined) ||
          reported.title;
        void intros.connected({
          kind: capability,
          label,
          accountKey: capability,
          device: true,
          intro,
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

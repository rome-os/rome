// The Composio services this app adds to Rome's list of services, from the same
// catalog and account list as Settings → Connections reads through this app's
// API. Rome's own connections come from core.

import { CATALOG } from "../../catalog.js";

/** How a client starts connecting a Composio service: one call on this Rome that answers `{ redirectUrl }`. */
export interface ComposioConnect {
  kind: "composio";
  method: "POST";
  path: string;
  body: { provider: string };
}

/** One Composio service, as Settings → Connections shows it. */
export interface ComposioService {
  service: string;
  label: string;
  glyph: string;
  /** `working`, `broken` when its access expired, or null when not connected. */
  state: "working" | "broken" | null;
  connect: ComposioConnect | null;
}

/** The Composio services, from the catalog Settings reads (`GET /catalog`) and its accounts (`GET /connectors`). */
export function composioServices(
  accounts: { toolkit: string; status: string }[],
): ComposioService[] {
  return CATALOG.filter((entry) => entry.romeManaged !== true).map((entry) => {
    const states = accounts.filter((a) => a.toolkit === entry.slug).map((a) => a.status);
    const state = states.includes("ACTIVE")
      ? "working"
      : states.includes("EXPIRED")
        ? "broken"
        : null;
    return {
      service: entry.slug,
      label: entry.name,
      glyph: entry.glyph,
      state,
      connect:
        state === "working"
          ? null
          : {
              kind: "composio",
              method: "POST",
              path: "/api/apps/connector/connectors",
              body: { provider: entry.slug },
            },
    };
  });
}

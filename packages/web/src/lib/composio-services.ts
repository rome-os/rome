import { fetchJson } from "@/lib/fetch-json";

// The services Rome reaches through Composio. The Connector app owns them: its
// API lists the catalog, the guardian's connected accounts and the trigger
// webhook, and runs connect and disconnect. Settings › Connections only shows
// them and calls these routes.
const CONNECTOR_API = "/api/apps/connector";

/** One service in the Connector's catalog. */
export interface ComposioCatalogEntry {
  slug: string;
  name: string;
  /** What the service lets Rome do, in one line. */
  scope: string;
  glyph: string;
  /** Rome connects this service itself (GitHub, Slack, Shopify, Outlook, Gmail).
   *  Settings lists it as Rome's own connection, never as a Composio one. */
  romeManaged?: boolean;
  /** Rome connects it now, but guardians once connected it through Composio
   *  (Outlook, Gmail). A leftover Composio account is listed so it can be
   *  disconnected, never connected again. */
  retired?: boolean;
}

/** One connected Composio account. Several can share a toolkit. */
export interface ComposioAccount {
  id: string;
  toolkitSlug: string;
  status: string;
}

export interface ComposioWebhookStatus {
  webhookRegistered: boolean;
  relayConfigured: boolean;
}

/** Where the Composio project's one webhook delivers; `elsewhere` is usually another Rome. */
export type ComposioWebhookTarget = "ours" | "elsewhere" | "none" | "unknown";

/** One Composio project of the account, as the Settings picker lists it. */
export interface ComposioProject {
  id: string;
  name: string;
  /** The project this Rome is pinned to. */
  selected: boolean;
  /** Composio's default project for the signed-in key. */
  isDefault: boolean;
}

/** The picker's projects; `fixed` when the key belongs to one project and there is nothing to pick. */
export interface ComposioProjects {
  fixed: boolean;
  items: ComposioProject[];
}

export const COMPOSIO_STATUS_QUERY_KEY = ["composio", "status"] as const;
export const COMPOSIO_WEBHOOK_TARGET_QUERY_KEY = ["composio", "webhook-target"] as const;
export const COMPOSIO_PROJECTS_QUERY_KEY = ["composio", "projects"] as const;

export async function fetchComposioWebhookStatus(): Promise<ComposioWebhookStatus> {
  return await fetchJson<ComposioWebhookStatus>(`${CONNECTOR_API}/status`, {
    fallback: "Couldn't check the Composio webhook.",
  });
}

export async function fetchComposioWebhookTarget(): Promise<ComposioWebhookTarget> {
  const body = await fetchJson<{ target: ComposioWebhookTarget }>(
    `${CONNECTOR_API}/webhook/target`,
    { fallback: "Couldn't check where Composio sends events." },
  );
  return body.target;
}

export async function fetchComposioProjects(): Promise<ComposioProjects> {
  return await fetchJson<ComposioProjects>(`${CONNECTOR_API}/projects`, {
    fallback: "Couldn't load your Composio projects.",
  });
}

/** Switches the pinned project; `webhookError` says why event delivery could not be moved there. */
export async function selectComposioProject(projectId: string): Promise<{ webhookError?: string }> {
  return await fetchJson<{ webhookError?: string }>(`${CONNECTOR_API}/projects/select`, {
    method: "POST",
    json: { projectId },
    fallback: "Couldn't switch the Composio project. Try again.",
  });
}

export async function registerComposioWebhook(): Promise<void> {
  await fetchJson(`${CONNECTOR_API}/webhook/register`, {
    method: "POST",
    fallback: "Couldn't register the webhook. Try again.",
  });
}

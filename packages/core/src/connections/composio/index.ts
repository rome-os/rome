// The services Composio connects for Rome: which are offered, which are
// connected, and connecting and disconnecting one. Composio holds the access;
// Rome signs in to Composio with the key the Composio CLI saved
// (`connections/integrations/composio-cli.ts`). The Connector app reads the
// same key and acts on the same accounts, which is why both name the same
// Composio user and alias (`managed-accounts.ts`).

import { SUPPORTED_CONNECTORS } from "@rome-os/app-runtime";
import {
  type AccountRow,
  type ConnectOutcome,
  type ConnectPort,
  disconnectManagedToolkit,
  type ManagedAccount,
  reconcileManagedConnection,
  ROME_USER_ID,
  toManagedAccounts,
} from "./managed-accounts.js";

export interface ComposioService {
  /** Composio's name for the service, such as `notion`. */
  toolkit: string;
  name: string;
  /** The service's mark, as `glyph:<id>` names it to `serviceIconUrls`. */
  glyph: string;
}

/** Services Rome connects itself, never through Composio, so the guardian
 *  sees each service once. A leftover Composio account for one of them, such
 *  as Gmail or Outlook from before Rome connected them, is not listed either. */
const CONNECTED_BY_ROME = new Set([
  "github",
  "slack",
  "shopify",
  "outlook",
  "gmail",
  "discord",
  "linkedin",
]);

/** Names that would read as another connection's, such as the phone's own
 *  Calendar. */
const NAME_OF: Readonly<Record<string, string>> = {
  googlecalendar: "Google Calendar",
};

/** Marks whose name differs from the service's. */
const GLYPH_OF: Readonly<Record<string, string>> = {
  googlecalendar: "calendar",
  googledrive: "drive",
  googlesheets: "sheets",
  googledocs: "docs",
  googleslides: "slides",
  otter_ai_mcp: "otter",
};

/** The services Rome offers through Composio, in the order Rome lists them. */
export const COMPOSIO_SERVICES: readonly ComposioService[] = SUPPORTED_CONNECTORS.filter(
  (connector) => !CONNECTED_BY_ROME.has(connector.toolkit),
).map((connector) => ({
  toolkit: connector.toolkit,
  name: NAME_OF[connector.toolkit] ?? connector.displayName,
  glyph: GLYPH_OF[connector.toolkit] ?? connector.toolkit,
}));

const ID_PREFIX = "composio:";

/** The id of a Composio service, as its kind and its account carry it. */
export const composioId = (toolkit: string) => `${ID_PREFIX}${toolkit}`;

/** The offered service an id names, or null when it names none. */
export function composioServiceOf(id: string): ComposioService | null {
  if (!id.startsWith(ID_PREFIX)) return null;
  const toolkit = id.slice(ID_PREFIX.length);
  return COMPOSIO_SERVICES.find((service) => service.toolkit === toolkit) ?? null;
}

export const isComposioId = (id: string) => id.startsWith(ID_PREFIX);

/** The Composio calls this module makes, so tests run on a fake. */
export interface ComposioApi extends ConnectPort {
  listAccounts(userId: string): Promise<AccountRow[]>;
  /** The sign-in setup a service connects with, made first when there is none. */
  ensureAuthConfig(toolkit: string): Promise<string>;
}

/** Rome's accounts on Composio, or that Rome is not signed in to Composio. */
export type ComposioAccounts = { signedIn: false } | { signedIn: true; accounts: ManagedAccount[] };

/** What the guardian does while Rome is not signed in to Composio. */
export const SIGN_IN_TO_COMPOSIO =
  "Sign in to Composio first, under Composio in Settings → Connections.";

export class ComposioSignedOutError extends Error {
  constructor() {
    super(SIGN_IN_TO_COMPOSIO);
    this.name = "ComposioSignedOutError";
  }
}

/** The Composio project a personal key (`uak_`) addresses. */
export interface ComposioProject {
  orgId: string;
  projectId: string;
}

/** The Rome setting that holds the project the Connector app pinned. */
export const COMPOSIO_PROJECT_SETTING = "composioProject";

/** The pinned project in Rome's settings, or null when none is pinned. */
export async function readComposioProject(settings: {
  get(key: string): Promise<unknown>;
}): Promise<ComposioProject | null> {
  const value = (await settings.get(COMPOSIO_PROJECT_SETTING)) as Partial<ComposioProject> | null;
  return value && typeof value.orgId === "string" && typeof value.projectId === "string"
    ? { orgId: value.orgId, projectId: value.projectId }
    : null;
}

export class ComposioConnections {
  constructor(
    private readonly deps: {
      /** The key the Composio CLI saved, or null when signed out. */
      apiKey(): Promise<string | null>;
      /** The project the Connector app pinned, so both list the same
       *  services. Null until it pins one; a personal key then addresses
       *  Composio's default project, as the Connector does at its first pin. */
      project(): Promise<ComposioProject | null>;
      api(apiKey: string, project: ComposioProject | null): ComposioApi;
    },
  ) {}

  private async apiFor(key: string): Promise<ComposioApi> {
    return this.deps.api(key, await this.deps.project());
  }

  private async api(): Promise<ComposioApi> {
    const key = await this.deps.apiKey();
    if (!key) throw new ComposioSignedOutError();
    return this.apiFor(key);
  }

  /** Rome's accounts of the offered services. */
  async accounts(): Promise<ComposioAccounts> {
    const key = await this.deps.apiKey();
    if (!key) return { signedIn: false };
    const rows = await (await this.apiFor(key)).listAccounts(ROME_USER_ID);
    const offered = new Set(COMPOSIO_SERVICES.map((service) => service.toolkit));
    return {
      signedIn: true,
      accounts: toManagedAccounts(rows).filter((account) => offered.has(account.toolkit)),
    };
  }

  /** Starts connecting a service: the Composio page the guardian allows it
   *  on, which sends them to `callbackUrl` after, or `existing` when it is
   *  connected already. */
  async start(service: ComposioService, callbackUrl: string): Promise<ConnectOutcome> {
    const api = await this.api();
    const authConfigId = await api.ensureAuthConfig(service.toolkit);
    return reconcileManagedConnection(api, {
      userId: ROME_USER_ID,
      toolkit: service.toolkit,
      authConfigId,
      callbackUrl,
    });
  }

  async disconnect(service: ComposioService): Promise<{ deleted: number }> {
    return disconnectManagedToolkit(await this.api(), {
      userId: ROME_USER_ID,
      toolkit: service.toolkit,
    });
  }
}

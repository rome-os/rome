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
  /** Whether Rome connects a new account of it through Composio. */
  offered: boolean;
}

/** Services Rome connects itself, so it never offers them through Composio
 *  and the guardian sees each service once. An account of one Composio still
 *  holds, such as Gmail from before Rome connected it, or one the agent made
 *  through the Connector app, is still listed, so the guardian can
 *  disconnect it. */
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

/** Every service Composio can hold an account of for Rome, in the order Rome
 *  lists them; `offered` says which Rome connects through it. */
export const COMPOSIO_SERVICES: readonly ComposioService[] = SUPPORTED_CONNECTORS.map(
  (connector) => ({
    toolkit: connector.toolkit,
    name: NAME_OF[connector.toolkit] ?? connector.displayName,
    glyph: GLYPH_OF[connector.toolkit] ?? connector.toolkit,
    offered: !CONNECTED_BY_ROME.has(connector.toolkit),
  }),
);

const ID_PREFIX = "composio:";

/** The id of a Composio service, as its kind and its account carry it. */
export const composioId = (toolkit: string) => `${ID_PREFIX}${toolkit}`;

/** The service an id names, or null when it names none. */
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

/** Rome's accounts on Composio, or why Rome cannot reach them. */
export type ComposioAccounts =
  | { ready: false; reason: string }
  | { ready: true; accounts: ManagedAccount[] };

/** What the guardian does while Rome is not signed in to Composio. */
export const SIGN_IN_TO_COMPOSIO =
  "Sign in to Composio first, under Composio in Settings → Connections.";

/** What the guardian does while a personal key has no project chosen. */
export const CHOOSE_COMPOSIO_PROJECT =
  "Choose a Composio project first, under Composio in Settings → Connections.";

/** Rome cannot reach its Composio accounts; the message says what fixes it. */
export class ComposioUnavailableError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "ComposioUnavailableError";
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
      /** The project the Connector app pinned, so both act in the same
       *  one. A personal key reaches every project of its Composio account,
       *  so until one is pinned Rome reaches none of its accounts: the default
       *  project can change, and another Rome may use it. */
      project(): Promise<ComposioProject | null>;
      /** The Composio organization the key signed in to. A pin made in
       *  another one, before the guardian signed in to another account, is
       *  no pin. */
      orgId(): Promise<string | null>;
      api(apiKey: string, project: ComposioProject | null): ComposioApi;
    },
  ) {}

  /** The API for this Rome's accounts, or why there is none. */
  private async reach(): Promise<ComposioApi | { reason: string }> {
    const key = await this.deps.apiKey();
    if (!key) return { reason: SIGN_IN_TO_COMPOSIO };
    if (!key.startsWith("uak_")) return this.deps.api(key, null);
    const [project, orgId] = await Promise.all([this.deps.project(), this.deps.orgId()]);
    if (!project || (orgId && project.orgId !== orgId)) return { reason: CHOOSE_COMPOSIO_PROJECT };
    return this.deps.api(key, project);
  }

  private async api(): Promise<ComposioApi> {
    const reached = await this.reach();
    if ("reason" in reached) throw new ComposioUnavailableError(reached.reason);
    return reached;
  }

  /** Rome's accounts of the services Composio can hold. */
  async accounts(): Promise<ComposioAccounts> {
    const reached = await this.reach();
    if ("reason" in reached) return { ready: false, reason: reached.reason };
    const rows = await reached.listAccounts(ROME_USER_ID);
    const known = new Set(COMPOSIO_SERVICES.map((service) => service.toolkit));
    return {
      ready: true,
      accounts: toManagedAccounts(rows).filter((account) => known.has(account.toolkit)),
    };
  }

  /** Starts connecting a service: the Composio page the guardian allows it
   *  on, which sends them to `callbackUrl` after, or `existing` when it is
   *  connected already. */
  async start(service: ComposioService, callbackUrl: string): Promise<ConnectOutcome> {
    if (!service.offered) throw new Error(`Rome connects ${service.name} itself.`);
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

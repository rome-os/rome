import type { AppDbContext, AppSettingsRepository } from "@rome-os/app-runtime";

import { ComposioClient } from "./composio-client.js";
import { type CliProject, listCliProjects, readSessionOrgId } from "./composio-login.js";
import { SettingsStore } from "./settings-store.js";

/**
 * The one Composio project this Rome uses. A user key (`uak_`) reaches every
 * project of its account and, with no project named, Composio's default one,
 * which moves when the guardian creates another project. Pinning keeps this
 * Rome's connections, triggers and webhook in one project, and lets two Romes
 * on one account use separate projects. A project key (`ak_`) is fixed to its
 * project and needs no pin.
 */
export interface PinnedProject {
  orgId: string;
  projectId: string;
  projectName: string;
}

type ProjectRef = { orgId: string; projectId: string };

/** Where the pin is kept. */
export interface PinStore {
  read(): Promise<PinnedProject | null>;
  write(project: PinnedProject): Promise<void>;
}

/** The Rome setting that holds the pin. Core reads it too, so the services
 *  core lists from Composio are the ones in this project. */
export const PIN_SETTING = "composioProject";

function asPin(value: unknown): PinnedProject | null {
  const pin = value as Partial<PinnedProject> | null;
  return pin && typeof pin.orgId === "string" && typeof pin.projectId === "string"
    ? { orgId: pin.orgId, projectId: pin.projectId, projectName: pin.projectName ?? pin.projectId }
    : null;
}

/**
 * The pin in Rome's settings. A pin this app kept in its own settings before
 * moves there on the first read; the old copy stays, unread.
 */
export function romePinStore(
  settings: Pick<AppSettingsRepository, "get" | "set">,
  ownSettings: Pick<SettingsStore, "get">,
): PinStore {
  return {
    async read() {
      const pinned = asPin(await settings.get(PIN_SETTING));
      if (pinned) return pinned;
      const raw = await ownSettings.get("composioProject");
      let earlier: PinnedProject | null = null;
      try {
        earlier = raw ? asPin(JSON.parse(raw)) : null;
      } catch {
        earlier = null;
      }
      if (earlier) await settings.set(PIN_SETTING, earlier);
      return earlier;
    },
    async write(project) {
      await settings.set(PIN_SETTING, project);
    },
  };
}

export interface PinDeps {
  pin: PinStore;
  /** This app's settings, which hold the webhook endpoint. */
  store: Pick<SettingsStore, "get">;
  apiKey: string;
  /** The CLI session's organization id, which the project headers carry. */
  orgId(): Promise<string | null>;
  listProjects(): Promise<CliProject[]>;
  /** A client for the key, addressing `project`, or the default project when null. */
  clientFor(
    project: ProjectRef | null,
  ): Pick<ComposioClient, "defaultProject" | "webhookSubscriptionExists">;
}

export async function pinProject(pin: PinStore, project: PinnedProject): Promise<PinnedProject> {
  await pin.write(project);
  return project;
}

/** Pins the key's default project, as Composio's session info names it. */
export async function pinDefaultProject(deps: PinDeps): Promise<PinnedProject> {
  const fallback = await deps.clientFor(null).defaultProject();
  const orgId = (await deps.orgId()) ?? fallback.orgId;
  if (!orgId) throw new Error("The Composio session names no organization");
  return pinProject(deps.pin, {
    orgId,
    projectId: fallback.projectId,
    projectName: fallback.projectName,
  });
}

/**
 * Finds and pins this Rome's project: the one that holds its stored webhook
 * endpoint, so a Rome that already uses a project stays on it, and otherwise
 * the default. Most Romes use the default project, so it is asked first over
 * HTTP; the project list, read through the CLI, is needed only when the
 * endpoint is elsewhere.
 */
async function discoverProject(deps: PinDeps): Promise<PinnedProject> {
  const endpointId = await deps.store.get("webhookEndpointId");
  if (!endpointId || (await deps.clientFor(null).webhookSubscriptionExists(endpointId))) {
    return pinDefaultProject(deps);
  }
  const orgId = await deps.orgId();
  if (orgId) {
    for (const project of await deps.listProjects()) {
      const client = deps.clientFor({ orgId, projectId: project.id });
      if (await client.webhookSubscriptionExists(endpointId)) {
        return pinProject(deps.pin, { orgId, projectId: project.id, projectName: project.name });
      }
    }
  }
  return pinDefaultProject(deps);
}

/**
 * The pinned project, pinning one first (`discoverProject`) when there is
 * none, or when the pin belongs to another Composio organization than the
 * signed-in one. The pin outlives signing out, so signing in again keeps the
 * same project. Null for a project key.
 */
export async function ensurePinnedProject(deps: PinDeps): Promise<PinnedProject | null> {
  if (!deps.apiKey.startsWith("uak_")) return null;
  const pinned = await deps.pin.read();
  const orgId = await deps.orgId();
  if (pinned && (!orgId || pinned.orgId === orgId)) return pinned;
  return discoverProject(deps);
}

/** The live dependencies: this app's settings, the CLI session and project list, and Composio. */
export function livePinDeps(
  ctx: { db: AppDbContext; repositories: { settings: AppSettingsRepository } },
  apiKey: string,
): PinDeps & { store: SettingsStore } {
  const store = new SettingsStore(ctx.db);
  return {
    pin: romePinStore(ctx.repositories.settings, store),
    store,
    apiKey,
    orgId: readSessionOrgId,
    listProjects: listCliProjects,
    clientFor: (project) => new ComposioClient({ apiKey, project }),
  };
}

// Concurrent first reads share one pinning.
let pinning: Promise<PinnedProject | null> | null = null;

/**
 * The project a client for `apiKey` should address: null for a project key,
 * and also null when a user key's project could not be found (Composio or the
 * CLI unreachable), which callers refuse on; the next call tries again.
 */
export async function pinnedProjectFor(
  ctx: { db: AppDbContext; repositories: { settings: AppSettingsRepository } },
  apiKey: string,
): Promise<PinnedProject | null> {
  pinning ??= ensurePinnedProject(livePinDeps(ctx, apiKey))
    .catch(() => null)
    .finally(() => {
      pinning = null;
    });
  return pinning;
}

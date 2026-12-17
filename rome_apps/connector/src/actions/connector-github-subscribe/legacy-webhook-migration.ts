import { isNonRetryableUpdateFailure, unionGithubEvents } from "./github-webhook-helpers.js";

type GithubHookConfig = {
  url?: string;
};

export interface LegacyGithubHook {
  id: number;
  active?: boolean;
  events?: string[];
  config?: GithubHookConfig;
}

export interface LegacyGithubHookClient {
  updateHook(hookId: number, input: LegacyGithubHookMutationInput): Promise<LegacyGithubHook>;
  createHook(input: LegacyGithubHookMutationInput): Promise<LegacyGithubHook>;
  deleteHook(hookId: number): Promise<void>;
}

export interface LegacyGithubHookMutationInput {
  active: true;
  events: string[];
  config: {
    url: string;
    content_type: "json";
    secret: string;
    insecure_ssl: "0";
  };
}

export interface LegacyWebhookMigrationInput {
  client: LegacyGithubHookClient;
  hooks: LegacyGithubHook[];
  /** URLs Rome's hooks delivered to before, still Rome's own (`GithubHookUrls`). */
  legacyUrls: string[];
  hookUrl: string;
  requestedEvents: string[];
  secret: string;
}

export interface LegacyWebhookMigrationResult {
  hookId: number;
  events: string[];
  created: boolean;
  deletedDuplicates: number;
}

/** The events Rome's `hooks` deliver together. A hook the guardian turned off
 *  delivers none. */
export function deliveredEvents(hooks: LegacyGithubHook[]): string[] {
  return hooks
    .filter((hook) => hook.active !== false)
    .reduce<string[]>((events, hook) => unionGithubEvents(events, hook.events ?? []), []);
}

export function hasLegacyWebhook(input: {
  hooks: LegacyGithubHook[];
  legacyUrls: string[];
}): boolean {
  return findLegacyHooks(input.hooks, input.legacyUrls).length > 0;
}

export async function migrateLegacyWebhook(
  input: LegacyWebhookMigrationInput,
): Promise<LegacyWebhookMigrationResult> {
  const legacyHooks = findLegacyHooks(input.hooks, input.legacyUrls);
  const relayHooks = input.hooks.filter((hook) => hook.config?.url === input.hookUrl);
  const canonical = relayHooks[0] ?? legacyHooks[0];
  if (!canonical) {
    throw new Error("No legacy GitHub webhook found to migrate.");
  }

  // The hooks deleted below are Rome's too, so the one kept takes their events.
  const nextEvents = unionGithubEvents(
    deliveredEvents([...relayHooks, ...legacyHooks]),
    input.requestedEvents,
  );
  const mutation = legacyMutation(input, nextEvents);
  let hookId = canonical.id;
  let created = false;

  const canonicalIsLegacy = legacyHooks.includes(canonical);
  if (canonicalIsLegacy) {
    try {
      const updated = await input.client.updateHook(canonical.id, mutation);
      hookId = updated.id;
    } catch (err) {
      if (!isNonRetryableUpdateFailure(err)) throw err;
      // The replacement posts to a different URL, so it can exist beside the legacy hook.
      // Creating it first means a refusal leaves the legacy hook delivering as before.
      const replacement = await input.client.createHook(mutation);
      hookId = replacement.id;
      created = true;
      // From here both hooks deliver, so a failure must surface: every event would arrive twice.
      await deleteWithRetry(input.client, canonical.id);
    }
  } else {
    const updated = await input.client.updateHook(canonical.id, mutation);
    hookId = updated.id;
  }

  let deletedDuplicates = 0;
  for (const hook of [...relayHooks, ...legacyHooks]) {
    if (hook.id === canonical.id) continue;
    await deleteIfPresent(input.client, hook.id);
    deletedDuplicates += 1;
  }

  return { hookId, events: nextEvents, created, deletedDuplicates };
}

async function deleteWithRetry(client: LegacyGithubHookClient, hookId: number): Promise<void> {
  try {
    await deleteIfPresent(client, hookId);
  } catch {
    await deleteIfPresent(client, hookId);
  }
}

/** Deletes a hook of Rome's; one GitHub no longer has is already what the caller wants. */
async function deleteIfPresent(client: LegacyGithubHookClient, hookId: number): Promise<void> {
  try {
    await client.deleteHook(hookId);
  } catch (err) {
    const status =
      typeof err === "object" && err !== null ? (err as { status?: unknown }).status : undefined;
    if (status !== 404 && status !== 410) throw err;
  }
}

function findLegacyHooks(hooks: LegacyGithubHook[], legacyUrls: string[]): LegacyGithubHook[] {
  return hooks.filter((hook) => {
    const url = hook.config?.url;
    return typeof url === "string" && legacyUrls.includes(url);
  });
}

function legacyMutation(
  input: Pick<LegacyWebhookMigrationInput, "hookUrl" | "secret">,
  events: string[],
): LegacyGithubHookMutationInput {
  return {
    active: true,
    events,
    config: {
      url: input.hookUrl,
      content_type: "json",
      secret: input.secret,
      insecure_ssl: "0",
    },
  };
}

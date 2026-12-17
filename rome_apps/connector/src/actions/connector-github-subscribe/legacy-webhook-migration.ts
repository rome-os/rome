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

/**
 * The move to `hookUrl` failed before it changed any hook, and the hook it
 * kept is Rome's only one, so it still delivers each event once. Any other
 * error from {@link migrateLegacyWebhook} may leave two hooks delivering.
 */
export class LegacyHookKeptError extends Error {
  readonly status: unknown;

  constructor(hookId: number, cause: unknown) {
    const message = cause instanceof Error ? cause.message : String(cause);
    super(`GitHub webhook migration kept hook ${hookId}: ${message}`, { cause });
    this.status =
      typeof cause === "object" && cause !== null ? (cause as { status?: unknown }).status : null;
  }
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

  // The hooks deleted below are Rome's too, so the one kept takes the events
  // they deliver. A hook the guardian turned off delivers none.
  const ownEvents = [...relayHooks, ...legacyHooks]
    .filter((hook) => hook.active !== false)
    .reduce<string[]>((events, hook) => unionGithubEvents(events, hook.events ?? []), []);
  const nextEvents = unionGithubEvents(ownEvents, input.requestedEvents);
  // A failure before any change is safe to pass over only when no second hook
  // delivers beside the canonical one.
  const soleHook = relayHooks.length + legacyHooks.length === 1;
  const unchanged = (err: unknown) => (soleHook ? new LegacyHookKeptError(canonical.id, err) : err);
  const mutation = legacyMutation(input, nextEvents);
  let hookId = canonical.id;
  let created = false;

  const canonicalIsLegacy = legacyHooks.includes(canonical);
  if (canonicalIsLegacy) {
    try {
      const updated = await input.client.updateHook(canonical.id, mutation);
      hookId = updated.id;
    } catch (err) {
      if (!isNonRetryableUpdateFailure(err)) throw unchanged(err);
      // The replacement posts to a different URL, so it can exist beside the legacy hook.
      // Creating it first means a refusal leaves the legacy hook delivering as before.
      try {
        const replacement = await input.client.createHook(mutation);
        hookId = replacement.id;
        created = true;
      } catch (createErr) {
        throw unchanged(createErr);
      }
      // From here both hooks deliver, so a failure must surface: every event would arrive twice.
      await deleteWithRetry(input.client, canonical.id);
    }
  } else {
    try {
      const updated = await input.client.updateHook(canonical.id, mutation);
      hookId = updated.id;
    } catch (err) {
      throw unchanged(err);
    }
  }

  let deletedDuplicates = 0;
  for (const hook of [...relayHooks, ...legacyHooks]) {
    if (hook.id === canonical.id) continue;
    await input.client.deleteHook(hook.id);
    deletedDuplicates += 1;
  }

  return { hookId, events: nextEvents, created, deletedDuplicates };
}

async function deleteWithRetry(client: LegacyGithubHookClient, hookId: number): Promise<void> {
  try {
    await client.deleteHook(hookId);
  } catch {
    await client.deleteHook(hookId);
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

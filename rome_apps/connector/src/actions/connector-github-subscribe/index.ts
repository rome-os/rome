import { randomBytes } from "node:crypto";

import { Octokit } from "@octokit/rest";
import {
  createAppLogger,
  defineAction,
  z,
  type Action,
  type ActionConfig,
  type AppActionRuntimeDeps,
} from "@rome-os/app-runtime";

import { readGithubOAuthToken } from "../../api/github-proxy.js";
import { resolveInstanceWebhookUrl } from "../../api/github-webhook.js";
import { resolveRelayDepositUrl } from "../../api/relay-webhook.js";
import { SettingsStore } from "../../api/settings-store.js";
import { buildTopic } from "../../api/topic.js";
import { romeManagedConnectHint } from "../../shared.js";
import { withGithubHookLock } from "../github-hook-lock.js";
import {
  createGithubHookClient,
  type GithubHookClient,
  type GithubHookMutationInput,
} from "../github-hook-client.js";
import { ensureGithubAppWatch } from "../../watch/adapters/github/app-watch.js";
import { isNonRetryableUpdateFailure, unionGithubEvents } from "./github-webhook-helpers.js";

export { unionGithubEvents } from "./github-webhook-helpers.js";

const log = createAppLogger("connector_github_subscribe");

const inputSchema = z
  .object({
    repo: z
      .string()
      .trim()
      .regex(/^[^/\s]+\/[^/\s]+$/, "repo must be 'owner/name'")
      .optional()
      .describe("Repository to subscribe to, as 'owner/name' (e.g. 'acme/widgets')"),
    org: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe("Organization to subscribe to (org-wide hook). Pass either repo OR org."),
    events: z
      .array(z.string().trim().min(1))
      .min(1)
      .describe(
        "GitHub event names to deliver, e.g. ['push', 'pull_request', 'issues']. Use ['*'] for all events.",
      ),
  })
  .refine((v) => Boolean(v.repo) !== Boolean(v.org), {
    message: "Pass exactly one of `repo` or `org`.",
  });

export const MISSING_RELAY_ERROR =
  "This instance has no relay mailbox configured. Connect the instance to Rome Cloud or fix Relay health in Settings before subscribing to GitHub events.";

export interface SubscribeGithubWebhookInput {
  client: GithubHookClient;
  relayDepositUrl: string;
  legacyInstanceUrl: string | null;
  requestedEvents: string[];
  secret: string;
}

export interface SubscribeGithubWebhookResult {
  hookId: number;
  events: string[];
  created: boolean;
  migrated: boolean;
  deletedDuplicates: number;
}

export async function subscribeGithubWebhook(
  input: SubscribeGithubWebhookInput,
): Promise<SubscribeGithubWebhookResult> {
  const hooks = await input.client.listHooks();
  const mutation = (events: string[]): GithubHookMutationInput => ({
    active: true,
    events,
    config: {
      url: input.relayDepositUrl,
      content_type: "json",
      secret: input.secret,
      insecure_ssl: "0",
    },
  });

  // Prefer the relay and migrate only direct hooks. GitHub requires
  // separate hooks with the same configuration to have disjoint events.
  const relayHooks = hooks.filter((hook) => hook.config?.url === input.relayDepositUrl);
  const legacyHooks = hooks.filter(
    (hook) =>
      input.legacyInstanceUrl &&
      input.legacyInstanceUrl !== input.relayDepositUrl &&
      hook.config?.url === input.legacyInstanceUrl,
  );
  const [canonical, ...duplicates] = [...relayHooks, ...legacyHooks];
  if (!canonical) {
    const created = await input.client.createHook(mutation(input.requestedEvents));
    return {
      hookId: created.id,
      events: input.requestedEvents,
      created: true,
      migrated: false,
      deletedDuplicates: 0,
    };
  }

  const migrated = legacyHooks.length > 0;
  const existing = [canonical, ...duplicates].flatMap((hook) =>
    hook !== canonical && hook.active === false ? [] : (hook.events ?? []),
  );
  const nextEvents = unionGithubEvents(existing, input.requestedEvents);
  const secondary = relayHooks.slice(1).filter((h) => h.active !== false && h.events?.length);
  const covered = new Set(secondary.flatMap((h) => h.events!));
  const onCanonical = unionGithubEvents(
    canonical.events,
    covered.has("*") ? [] : nextEvents.filter((event) => !covered.has(event)),
  );
  const obsolete = legacyHooks.filter((h) => h.id !== canonical.id);
  let hookId = canonical.id;
  let created = false;
  try {
    const updated = await input.client.updateHook(canonical.id, mutation(onCanonical));
    hookId = updated.id;
    // A matching URL alone does not mean the secondary signs its deliveries.
    // Refresh it before retiring any direct hook that covers the same events.
    for (const hook of secondary) await input.client.updateHook(hook.id, mutation(hook.events!));
  } catch (err) {
    // GitHub can reject overlapping events on identical relay URLs. Deleting
    // one hook and retrying the same union risks losing its subscriptions.
    if (relayHooks.length > 1 && (err as { status?: unknown } | null)?.status === 422) {
      const reason = err instanceof Error ? err.message : "Validation failed";
      throw new Error(
        `GitHub refused the subscription. ${reason}. Check event names and overlapping relay events in Settings → Webhooks. No hook was deleted.`,
        { cause: err },
      );
    }
    if (duplicates.length > 0 || !isNonRetryableUpdateFailure(err)) throw err;
    await input.client.deleteHook(canonical.id);
    try {
      const replacement = await input.client.createHook(mutation(nextEvents));
      hookId = replacement.id;
      created = true;
    } catch (createErr) {
      const message = createErr instanceof Error ? createErr.message : String(createErr);
      if (migrated)
        throw new Error(
          `GitHub webhook migration deleted legacy hook ${canonical.id} but failed to create the relay hook: ${message}`,
        );
      throw new Error(
        `GitHub webhook update deleted relay hook ${canonical.id} but failed to create the replacement relay hook: ${message}`,
      );
    }
  }

  for (const hook of obsolete) await input.client.deleteHook(hook.id);
  return { hookId, events: nextEvents, created, migrated, deletedDuplicates: obsolete.length };
}

/** What every GitHub hook call needs: the guardian's token and where Rome's
 * hooks deliver. Read-only. */
export interface GithubHookSetup {
  octokit: Octokit;
  relayDepositUrl: string;
  legacyInstanceUrl: string | null;
}

/** Resolve {@link GithubHookSetup}, or the readable reason it is missing. */
export async function resolveGithubHookSetup(
  deps: AppActionRuntimeDeps,
): Promise<{ ok: true; setup: GithubHookSetup } | { ok: false; error: string }> {
  // GitHub is Rome-managed (Rome Cloud OAuth), with no Composio involvement —
  // we register the hook with the guardian's own OAuth token and verify
  // deliveries ourselves. No `connector:connector_login` / `connector:connector_connect`.
  const token = await readGithubOAuthToken();
  if (!token) return { ok: false, error: romeManagedConnectHint("github") };
  const relayDepositUrl = await resolveRelayDepositUrl(deps.appContext.repositories.settings);
  if (!relayDepositUrl) return { ok: false, error: MISSING_RELAY_ERROR };
  return {
    ok: true,
    setup: {
      octokit: new Octokit({ auth: token }),
      relayDepositUrl,
      legacyInstanceUrl: resolveInstanceWebhookUrl(),
    },
  };
}

/** One HMAC secret per instance, shared by every GitHub hook Rome registers
 * and by the `/webhook` handler that verifies inbound deliveries. Minted on
 * first subscribe and reused thereafter so existing hooks keep verifying. */
export async function ensureGithubWebhookSecret(deps: AppActionRuntimeDeps): Promise<string> {
  const settings = new SettingsStore(deps.appContext.db);
  let secret = await settings.get("githubWebhookSecret");
  if (!secret) {
    secret = randomBytes(32).toString("hex");
    await settings.set("githubWebhookSecret", secret);
  }
  return secret;
}

export function createAction(config: ActionConfig, deps: AppActionRuntimeDeps): Action {
  return defineAction({
    config,
    schema: inputSchema,
    execute: async ({ repo, org, events }) => {
      // Connected by repository: Rome's GitHub App already sends every event of
      // the repository, so it only has to be followed there.
      if (repo) {
        const viaApp = await ensureGithubAppWatch(deps, repo, false, false);
        if (viaApp && !viaApp.ok) return { status: "error", error: viaApp.error };
        if (viaApp) {
          const topics = events.includes("*")
            ? null
            : events.map((e) => buildTopic("github", e.toLowerCase()));
          return {
            status: "ok",
            data: {
              target: repo,
              via: "github_app",
              events,
              topics,
              note: topics
                ? "Bind a routine's event-bus trigger to one of `topics`."
                : "Events fire as `provider:event:github.<event>` — bind a routine to the specific event you need.",
            },
          };
        }
      }
      const resolved = await resolveGithubHookSetup(deps);
      if (!resolved.ok) return { status: "error", error: resolved.error };
      const { octokit, relayDepositUrl, legacyInstanceUrl } = resolved.setup;
      const secret = await ensureGithubWebhookSecret(deps);

      try {
        const target = repo ? { repo } : { org: org as string };
        const result = await withGithubHookLock(deps.appContext.db, target, () =>
          subscribeGithubWebhook({
            client: createGithubHookClient(octokit, target),
            relayDepositUrl,
            legacyInstanceUrl,
            requestedEvents: events,
            secret,
          }),
        );
        // The eventName a routine's event-bus trigger binds to, per event. A
        // wildcard ('*') has no fixed topic — each delivery fires its own
        // `github.<event>`, so we can't enumerate them ahead of time.
        const topics = result.events.includes("*")
          ? null
          : result.events.map((e) => buildTopic("github", e.toLowerCase()));
        return {
          status: "ok",
          data: {
            target: repo ?? org,
            hookId: result.hookId,
            events: result.events,
            topics,
            migrated: result.migrated,
            deletedDuplicates: result.deletedDuplicates,
            note: topics
              ? "Bind a routine's event-bus trigger to one of `topics`."
              : "Events fire as `provider:event:github.<event>` — bind a routine to the specific event you need.",
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.error("github webhook subscribe failed", { target: repo ?? org, error: message });
        return { status: "error", error: `GitHub webhook subscribe failed: ${message}` };
      }
    },
  });
}

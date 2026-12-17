import { randomBytes } from "node:crypto";

import { Octokit } from "@octokit/rest";
import {
  createAppLogger,
  defineAction,
  z,
  type Action,
  type ActionConfig,
  type AppActionRuntimeDeps,
  type AppSettingsRepository,
} from "@rome-os/app-runtime";

import { readGithubOAuthToken } from "../../api/github-proxy.js";
import { resolveInstanceWebhookUrl } from "../../api/github-webhook.js";
import { resolveRelayDepositUrl, resolveRelayEndpointUrl } from "../../api/relay-webhook.js";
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
import {
  deliveredEvents,
  hasLegacyWebhook,
  migrateLegacyWebhook,
} from "./legacy-webhook-migration.js";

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
  hookUrl: string;
  legacyUrls: string[];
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
      url: input.hookUrl,
      content_type: "json",
      secret: input.secret,
      insecure_ssl: "0",
    },
  });

  if (hasLegacyWebhook({ hooks, legacyUrls: input.legacyUrls })) {
    const migrated = await migrateLegacyWebhook({
      client: input.client,
      hooks,
      legacyUrls: input.legacyUrls,
      hookUrl: input.hookUrl,
      requestedEvents: input.requestedEvents,
      secret: input.secret,
    });
    return {
      hookId: migrated.hookId,
      events: migrated.events,
      created: migrated.created,
      migrated: true,
      deletedDuplicates: migrated.deletedDuplicates,
    };
  }

  const relayHooks = hooks.filter((hook) => hook.config?.url === input.hookUrl);

  if (relayHooks.length === 0) {
    const created = await input.client.createHook(mutation(input.requestedEvents));
    return {
      hookId: created.id,
      events: input.requestedEvents,
      created: true,
      migrated: false,
      deletedDuplicates: 0,
    };
  }

  const canonical = relayHooks[0];
  // The duplicates deleted below deliver events too, so the one kept takes them.
  const nextEvents = unionGithubEvents(deliveredEvents(relayHooks), input.requestedEvents);
  let hookId = canonical.id;
  let created = false;
  try {
    const updated = await input.client.updateHook(canonical.id, mutation(nextEvents));
    hookId = updated.id;
  } catch (err) {
    if (!isNonRetryableUpdateFailure(err)) throw err;
    await input.client.deleteHook(canonical.id);
    try {
      const replacement = await input.client.createHook(mutation(nextEvents));
      hookId = replacement.id;
      created = true;
    } catch (createErr) {
      const message = createErr instanceof Error ? createErr.message : String(createErr);
      throw new Error(
        `GitHub webhook update deleted relay hook ${canonical.id} but failed to create the replacement relay hook: ${message}`,
      );
    }
  }

  let deletedDuplicates = 0;
  for (const hook of relayHooks) {
    if (hook.id === canonical.id) continue;
    await input.client.deleteHook(hook.id);
    deletedDuplicates += 1;
  }

  return {
    hookId,
    events: nextEvents,
    created,
    migrated: false,
    deletedDuplicates,
  };
}

/**
 * Where Rome's hooks deliver: `hookUrl`, the Connector app's GitHub path in the
 * relay mailbox, and `legacyUrls`, where they delivered before. A hook on a
 * legacy URL is Rome's own and still delivers, so it is moved to `hookUrl` when
 * Rome next makes sure of its subscription, and removed by an unsubscribe.
 */
export interface GithubHookUrls {
  /** Null when this Rome has no mailbox. */
  hookUrl: string | null;
  /** The mailbox's URL with no name, and the instance's direct URL from before the relay. */
  legacyUrls: string[];
}

export async function resolveGithubHookUrls(
  settings: Pick<AppSettingsRepository, "get">,
): Promise<GithubHookUrls> {
  const [hookUrl, depositUrl] = await Promise.all([
    resolveRelayEndpointUrl(settings, "github"),
    resolveRelayDepositUrl(settings),
  ]);
  const legacyUrls = [depositUrl, resolveInstanceWebhookUrl()].filter(
    (url): url is string => Boolean(url) && url !== hookUrl,
  );
  return { hookUrl, legacyUrls };
}

/** What every GitHub hook call needs: the guardian's token and where Rome's
 * hooks deliver. Read-only. */
export interface GithubHookSetup {
  octokit: Octokit;
  hookUrl: string;
  legacyUrls: string[];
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
  const { hookUrl, legacyUrls } = await resolveGithubHookUrls(
    deps.appContext.repositories.settings,
  );
  if (!hookUrl) return { ok: false, error: MISSING_RELAY_ERROR };
  return { ok: true, setup: { octokit: new Octokit({ auth: token }), hookUrl, legacyUrls } };
}

/** Core's setting for the key, named here because the import rules keep this
 *  app out of core (GITHUB_APP_DEPOSIT_SECRET_KEY in core's github-app/actions.ts). */
const CORE_SECRET_KEY = "githubAppDepositSecret";

/** One HMAC secret per instance, shared by every GitHub hook Rome registers,
 * by the `/webhook` handler that verifies inbound deliveries, and by Rome
 * Cloud's GitHub gateway. This app mints it on first subscribe and reuses it
 * thereafter so existing hooks keep verifying; core sends its copy to the gateway. */
export async function ensureGithubWebhookSecret(deps: AppActionRuntimeDeps): Promise<string> {
  const settings = new SettingsStore(deps.appContext.db);
  // Two first subscribes in separate action workers may both mint one; the
  // first stored wins, so every hook is registered with the same secret.
  const secret =
    (await settings.get("githubWebhookSecret")) ||
    (await settings.setIfAbsent("githubWebhookSecret", randomBytes(32).toString("hex")));
  await copyToCore(deps.appContext, secret);
  return secret;
}

/** Copy this app's GitHub key, when it has one, into core, which sends only
 *  that copy to the gateway. Run at each app start: the key this app verifies
 *  with is the only one GitHub App deliveries may be signed with. Mints none,
 *  because with no key here nothing verifies a delivery. */
export async function copyGithubWebhookSecretToCore(
  appContext: AppActionRuntimeDeps["appContext"],
): Promise<string | null> {
  const secret = await new SettingsStore(appContext.db).get("githubWebhookSecret");
  if (secret) await copyToCore(appContext, secret);
  return secret;
}

async function copyToCore(
  appContext: AppActionRuntimeDeps["appContext"],
  secret: string,
): Promise<void> {
  const core = appContext.repositories.settings;
  if ((await core.get<string>(CORE_SECRET_KEY)) !== secret) await core.set(CORE_SECRET_KEY, secret);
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
      const { octokit, hookUrl, legacyUrls } = resolved.setup;
      const secret = await ensureGithubWebhookSecret(deps);

      try {
        const target = repo ? { repo } : { org: org as string };
        const result = await withGithubHookLock(deps.appContext.db, target, () =>
          subscribeGithubWebhook({
            client: createGithubHookClient(octokit, target),
            hookUrl,
            legacyUrls,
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

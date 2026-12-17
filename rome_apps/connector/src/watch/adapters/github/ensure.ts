// Bringing GitHub's events to Rome: one webhook per repository or
// organization, merged with the events it already sends, under a lock so two
// follows never race on one hook. A follow watches a repository; a `defer`
// may wait on a repository or an organization. When GitHub is connected by
// repository, a repository's events come through Rome's GitHub App instead
// (app-watch.ts), and no webhook is touched.

import type { Octokit } from "@octokit/rest";
import { type AppActionRuntimeDeps, createAppLogger } from "@rome-os/app-runtime";
import { PROVIDER_EVENT_PREFIX } from "../../../api/topic.js";
import {
  resolveGithubHookSetup,
  resolveGithubWebhookSecret,
  subscribeGithubWebhook,
} from "../../../actions/connector-github-subscribe/index.js";
import { hasLegacyWebhook } from "../../../actions/connector-github-subscribe/legacy-webhook-migration.js";
import {
  createGithubHookClient,
  type GithubHook,
  type GithubHookClient,
  type GithubHookTarget,
} from "../../../actions/github-hook-client.js";
import { withGithubHookLock } from "../../../actions/github-hook-lock.js";
import type { EnsureOutcome, Watchable } from "../../types.js";
import { ensureGithubAppWatch } from "./app-watch.js";

const watchLog = createAppLogger("connector_watch_ensure");
const eventLog = createAppLogger("connector_event_ensure");
const migrateLog = createAppLogger("connector_github_hook_migrate");

const GITHUB = "github";
export const GITHUB_EVENT_PREFIX = `${PROVIDER_EVENT_PREFIX}${GITHUB}.`;
const REPO_FIELD = "repository.full_name";
const ORG_FIELD = "organization.login";
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** The repo or org a GitHub wait targets, read from its filter. A repo is the
 * narrower target, so it wins when both are given. */
export function githubTargetFromFilter(
  filter: { field: string; equals: string }[],
): GithubHookTarget | null {
  const value = (field: string) => filter.find((c) => c.field === field)?.equals.trim();
  const repo = value(REPO_FIELD);
  if (repo && /^[^/\s]+\/[^/\s]+$/.test(repo)) return { repo };
  const org = value(ORG_FIELD);
  if (org) return { org };
  return null;
}

/** Whether one of Rome's active hooks on `urls` already delivers `event`. */
export function hooksDeliver(hooks: GithubHook[], urls: string[], event: string): boolean {
  return hooks.some(
    (hook) =>
      urls.includes(hook.config?.url ?? "") &&
      hook.active !== false &&
      (hook.events?.includes(event) || hook.events?.includes("*")),
  );
}

/** A GitHub API refusal in words an agent can act on. GitHub answers 404, not
 * 403, to a token that may not manage a repo's hooks. */
export function describeGithubError(target: string, err: unknown): string {
  const status =
    typeof err === "object" && err !== null ? (err as { status?: unknown }).status : undefined;
  if (status === 403 || status === 404) {
    return `GitHub refused the webhook on ${target}: admin access is required, or it does not exist (HTTP ${status})`;
  }
  const message = err instanceof Error ? err.message : String(err);
  return `GitHub webhook on ${target} failed: ${message}`;
}

/** The filter names the target in a case GitHub's events never carry. */
export class GithubTargetCaseError extends Error {}

export interface EnsureGithubEventInput {
  client: GithubHookClient;
  /** The repo (`owner/name`) or org login as the wait's filter spells it. */
  targetName: string;
  /** GitHub's own spelling of the target, the value its events carry. */
  canonicalName: () => Promise<string>;
  /** The filter field that names the target. */
  targetField: string;
  hookUrl: string;
  legacyUrls: string[];
  /** GitHub event name, e.g. `workflow_run`. */
  event: string;
  dryRun: boolean;
  /** Read lazily so a check that changes nothing mints no secret. `minted` is true when
   * the call stored a new one, which no hook GitHub has yet signs with. */
  secret: () => Promise<{ value: string; minted: boolean }>;
}

/** Check, or create, Rome's subscription to `event` on one repo or org. */
export async function ensureGithubEvent(
  input: EnsureGithubEventInput,
): Promise<"active" | "inactive" | "existing" | "created"> {
  // GitHub resolves names in any case, but a routine filter compares exactly,
  // so a wait on "Acme/Widgets" would subscribe and then never match.
  const canonical = await input.canonicalName();
  if (canonical !== input.targetName) {
    throw new GithubTargetCaseError(
      `GitHub spells ${input.targetName} as ${canonical}. Filter ${input.targetField} on "${canonical}"; events carry that exact value.`,
    );
  }
  const hooks = await input.client.listHooks();
  // A hook on a legacy URL still delivers, so it counts; making sure of the event moves it to
  // `hookUrl`, which also drops a second hook that would deliver every event twice.
  const romeUrls = [input.hookUrl, ...input.legacyUrls];
  const delivering = hooksDeliver(hooks, romeUrls, input.event);
  if (input.dryRun) return delivering ? "active" : "inactive";
  if (delivering && !hasLegacyWebhook({ hooks, legacyUrls: input.legacyUrls })) return "existing";
  const secret = await input.secret();
  try {
    await subscribeGithubWebhook({
      client: input.client,
      hookUrl: input.hookUrl,
      legacyUrls: input.legacyUrls,
      requestedEvents: [input.event],
      secret: secret.value,
    });
  } catch (err) {
    // A failed move may have changed hooks before it threw, or after GitHub lost its answer,
    // so only GitHub's hooks now tell whether the event still arrives once. When it does,
    // the event stays subscribed and the next check tries the move again. A hook GitHub
    // already had signs with the stored secret, so a freshly minted one fails every delivery.
    if (
      !delivering ||
      secret.minted ||
      !(await deliversOnce(input.client, romeUrls, input.event))
    ) {
      throw err;
    }
    migrateLog.warn("legacy hook move failed", {
      event: input.event,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return delivering ? "existing" : "created";
}

/** Whether Rome has exactly one active hook on `urls` and it delivers `event`. A second
 * active hook would deliver some event twice, even one other than `event`. */
async function deliversOnce(
  client: GithubHookClient,
  urls: string[],
  event: string,
): Promise<boolean> {
  const hooks = await client.listHooks().catch(() => null);
  if (!hooks) return false;
  const active = hooks.filter(
    (hook) => urls.includes(hook.config?.url ?? "") && hook.active !== false,
  );
  return active.length === 1 && hooksDeliver(active, urls, event);
}

async function readGithubCanonicalName(
  octokit: Octokit,
  target: GithubHookTarget,
): Promise<string> {
  if ("repo" in target) {
    const [owner, repo] = target.repo.split("/");
    return (await octokit.rest.repos.get({ owner, repo })).data.full_name;
  }
  return (await octokit.rest.orgs.get({ org: target.org })).data.login;
}

/** Check, or create, the repository webhook a follow of these kinds needs. */
export async function ensureGithubFollow(
  app: AppActionRuntimeDeps,
  watchable: Watchable,
  { target, kinds, dryRun }: { target: string | undefined; kinds: string[]; dryRun: boolean },
): Promise<EnsureOutcome> {
  const repo = target ?? "";
  if (!REPO_PATTERN.test(repo)) {
    return {
      ok: false,
      error: `A GitHub follow needs a repository as owner/name, not "${repo}".`,
    };
  }
  // Connected by repository: Rome's GitHub App brings every event of the
  // repository, with no webhook to manage.
  const viaApp = await ensureGithubAppWatch(app, repo, dryRun);
  if (viaApp) {
    if (!viaApp.ok) watchLog.warn("watch ensure refused", { repo, error: viaApp.error });
    return viaApp;
  }
  const events = [
    ...new Set(
      watchable.kinds
        .filter((kind) => kinds.includes(kind.kind))
        .flatMap((kind) => kind.triggers)
        .filter((trigger) => trigger.provider === GITHUB)
        .map((trigger) => trigger.type),
    ),
  ];
  const resolved = await resolveGithubHookSetup(app);
  if (!resolved.ok) return { ok: false, error: resolved.error };
  const { octokit, hookUrl, legacyUrls } = resolved.setup;
  const client = createGithubHookClient(octokit, { repo });
  const [owner, name] = repo.split("/") as [string, string];
  const states: string[] = [];
  try {
    await withGithubHookLock(app.appContext.db, { repo }, async () => {
      for (const event of events) {
        states.push(
          await ensureGithubEvent({
            client,
            targetName: repo,
            targetField: "repository.full_name",
            canonicalName: async () =>
              (await octokit.rest.repos.get({ owner, repo: name })).data.full_name,
            hookUrl,
            legacyUrls,
            event,
            dryRun,
            secret: () => resolveGithubWebhookSecret(app),
          }),
        );
      }
    });
  } catch (err) {
    const error =
      err instanceof GithubTargetCaseError ? err.message : describeGithubError(repo, err);
    watchLog.warn("watch ensure refused", { repo, error });
    return { ok: false, error };
  }
  const subscription = dryRun
    ? states.every((state) => state === "active")
      ? "active"
      : "inactive"
    : states.includes("created")
      ? "created"
      : "existing";
  return { ok: true, subscription };
}

/** Check, or create, the webhook a `defer` on one GitHub event needs, on its repository or organization. */
export async function ensureGithubWait(
  app: AppActionRuntimeDeps,
  {
    eventName,
    filter,
    dryRun,
  }: { eventName: string; filter: { field: string; equals: string }[]; dryRun: boolean },
): Promise<EnsureOutcome> {
  const event = eventName.slice(GITHUB_EVENT_PREFIX.length);
  const target = githubTargetFromFilter(filter);
  if (!event || !target) {
    return {
      ok: false,
      error: `${eventName} needs a filter on ${REPO_FIELD} (owner/name) or ${ORG_FIELD}`,
    };
  }
  const targetName = "repo" in target ? target.repo : target.org;
  const targetField = "repo" in target ? REPO_FIELD : ORG_FIELD;
  if ("repo" in target) {
    const viaApp = await ensureGithubAppWatch(app, target.repo, dryRun);
    if (viaApp) {
      if (!viaApp.ok) eventLog.error("github event ensure failed", { target: targetName, event });
      return viaApp;
    }
  }

  const resolved = await resolveGithubHookSetup(app);
  if (!resolved.ok) return { ok: false, error: resolved.error };
  const { octokit, hookUrl, legacyUrls } = resolved.setup;
  try {
    const subscription = await withGithubHookLock(app.appContext.db, target, () =>
      ensureGithubEvent({
        client: createGithubHookClient(octokit, target),
        targetName,
        targetField,
        canonicalName: () => readGithubCanonicalName(octokit, target),
        hookUrl,
        legacyUrls,
        event,
        dryRun,
        secret: () => resolveGithubWebhookSecret(app),
      }),
    );
    if (subscription === "created") {
      eventLog.info("github event subscribed", { target: targetName, event });
    }
    return { ok: true, subscription };
  } catch (err) {
    const error =
      err instanceof GithubTargetCaseError ? err.message : describeGithubError(targetName, err);
    eventLog.error("github event ensure failed", { target: targetName, event, error });
    return { ok: false, error };
  }
}

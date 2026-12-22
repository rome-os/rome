// Rome's own webhook on a GitHub repository or organization: one per target,
// which every subscriber's events are merged into.

import type { ActionResult } from "../../apps/actions/types.js";
import type { HttpCall, HttpResponse } from "../http-call.js";

/** A repository as `owner/name`, or an organization's login. */
export type GithubTarget = { repo: string } | { org: string };

interface GithubHook {
  id: number;
  active?: boolean;
  events?: string[];
  config?: { url?: string };
}

/** Where Rome's webhooks post, now and before. */
export interface GithubHookUrls {
  /** The GitHub connection's own endpoint in the relay mailbox. */
  url: string;
  /** Endpoints in the mailbox that webhooks made earlier still post to. */
  former: readonly string[];
  /** This Rome's public address, which webhooks posted to before it had a mailbox. */
  direct: string | null;
}

/** Calls GitHub as the connected account (`system:call_github`). */
export type CallGithub = (call: HttpCall) => Promise<ActionResult>;

/** GitHub was not asked: no connection works, or no answer came. */
export class GithubNotReached extends Error {}

/** GitHub refused the call. */
export class GithubRefused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const PAGE = 100;

/** GitHub's own words, with what it found wrong in each field. */
function refusalWords({ status, data }: HttpResponse): string {
  const { message, errors } = (data ?? {}) as { message?: unknown; errors?: unknown };
  if (typeof message !== "string") return `HTTP ${status}`;
  return Array.isArray(errors)
    ? `${message}: ${errors.map((error) => JSON.stringify(error)).join(", ")}`
    : message;
}

async function ask(call: CallGithub, request: HttpCall): Promise<unknown> {
  const result = await call(request);
  if (result.status !== "ok")
    throw new GithubNotReached(result.status === "error" ? result.error : "GitHub did not answer.");
  const response = result.data as HttpResponse;
  if (response.status >= 400) throw new GithubRefused(response.status, refusalWords(response));
  return response.data;
}

const pathOf = (target: GithubTarget) =>
  "repo" in target
    ? `/repos/${target.repo.split("/").map(encodeURIComponent).join("/")}`
    : `/orgs/${encodeURIComponent(target.org)}`;

/** GitHub's own spelling of the target, which its events carry. */
export async function canonicalName(call: CallGithub, target: GithubTarget): Promise<string> {
  const data = (await ask(call, { method: "GET", path: pathOf(target) })) as {
    full_name: string;
    login: string;
  };
  return "repo" in target ? data.full_name : data.login;
}

async function listHooks(call: CallGithub, target: GithubTarget): Promise<GithubHook[]> {
  const hooks: GithubHook[] = [];
  for (let page = 1; ; page++) {
    const path = `${pathOf(target)}/hooks?per_page=${PAGE}&page=${page}`;
    const found = (await ask(call, { method: "GET", path })) as GithubHook[];
    hooks.push(...found);
    if (found.length < PAGE) return hooks;
  }
}

/** Whether one of Rome's webhooks in the mailbox already delivers `event`. */
export async function delivers(
  call: CallGithub,
  target: GithubTarget,
  { url, former }: GithubHookUrls,
  event: string,
): Promise<boolean> {
  return (await listHooks(call, target)).some(
    ({ active, events, config }) =>
      active !== false &&
      [url, ...former].includes(config?.url ?? "") &&
      (events?.includes(event) || events?.includes("*")),
  );
}

function unionEvents(...lists: (readonly string[] | undefined)[]): string[] {
  const all = new Set(lists.flatMap((events) => events ?? []));
  return all.has("*") ? ["*"] : [...all];
}

export interface HookSubscription {
  hookId: number;
  /** Every event the webhook now delivers. */
  events: string[];
  created: boolean;
  /** One of Rome's webhooks posted to an earlier URL. */
  migrated: boolean;
  deletedDuplicates: number;
}

/**
 * Has Rome's webhook on the target deliver `events` too, at its URL of now. One
 * at an earlier URL moves, and several become one that delivers what each did.
 */
export async function subscribeHook(
  call: CallGithub,
  target: GithubTarget,
  { url, former, direct }: GithubHookUrls,
  events: string[],
  secret: string,
): Promise<HookSubscription> {
  const hooksPath = `${pathOf(target)}/hooks`;
  const hooks = await listHooks(call, target);
  const [kept, ...others] = [url, ...former, ...(direct ? [direct] : [])].flatMap((ours) =>
    hooks.filter(({ config }) => config?.url === ours),
  );
  const next = unionEvents(
    kept?.events,
    ...others.filter(({ active }) => active !== false).map((hook) => hook.events),
    events,
  );
  const body = {
    active: true,
    events: next,
    config: { url, content_type: "json", secret, insecure_ssl: "0" },
  };
  const create = async () =>
    (await ask(call, {
      method: "POST",
      path: hooksPath,
      body: { name: "web", ...body },
    })) as GithubHook;
  const remove = (id: number) => ask(call, { method: "DELETE", path: `${hooksPath}/${id}` });

  if (!kept) {
    const { id: hookId } = await create();
    return { hookId, events: next, created: true, migrated: false, deletedDuplicates: 0 };
  }
  let hookId = kept.id;
  let created = false;
  try {
    await ask(call, { method: "PATCH", path: `${hooksPath}/${kept.id}`, body });
  } catch (error) {
    // Only a webhook that is gone is replaced. A new one would be refused for
    // the same reason, such as an event GitHub does not know.
    if (!(error instanceof GithubRefused && [404, 410].includes(error.status))) throw error;
    try {
      ({ id: hookId } = await create());
      created = true;
    } catch (createError) {
      throw new Error(
        `Webhook ${kept.id} is gone, and its replacement failed: ${createError instanceof Error ? createError.message : String(createError)}`,
      );
    }
  }
  for (const { id } of others) await remove(id);
  return {
    hookId,
    events: next,
    created,
    migrated: [kept, ...others].some(({ config }) => config?.url !== url),
    deletedDuplicates: others.length,
  };
}

/** Deletes Rome's webhooks on the target, told by their exact URL, and answers how many. */
export async function unsubscribeHooks(
  call: CallGithub,
  target: GithubTarget,
  urls: readonly string[],
): Promise<number> {
  const ours = (await listHooks(call, target)).filter(({ config }) =>
    urls.includes(config?.url ?? ""),
  );
  for (const { id } of ours)
    await ask(call, { method: "DELETE", path: `${pathOf(target)}/hooks/${id}` });
  return ours.length;
}

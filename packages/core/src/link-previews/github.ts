// What a link to github.com names, and the card GitHub's API gives for it.

import type {
  GithubChanges,
  GithubChecks,
  GithubItemStatus,
  GithubMergeState,
  GithubPerson,
  LinkPreview,
} from "@rome/api-types/link-preview";

const GITHUB_API = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 5_000;
/** Shorter, since the card is ready and waits only for its checks. */
const STANDING_TIMEOUT_MS = 2_000;

/** The thing on GitHub a link names. */
export type GithubTarget =
  | { kind: "repo"; owner: string; repo: string }
  /** `pull`: the link said `pull`, so it most likely names a pull request. */
  | { kind: "item"; owner: string; repo: string; number: number; pull: boolean }
  | { kind: "commit"; owner: string; repo: string; sha: string };

// https://github.com/<owner> allows letters, digits and single hyphens.
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;
const NUMBER = /^[1-9][0-9]{0,9}$/;
const SHA = /^[0-9a-f]{7,40}$/i;

/**
 * The repository, issue, pull request or commit a github.com link names, or
 * null for any other link. A page under an issue or a pull request, such as
 * its files or one of its comments, names the issue or the pull request, and
 * a commit inside a pull request names the commit.
 */
export function githubTargetOf(href: string): GithubTarget | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.hostname !== "github.com" && url.hostname !== "www.github.com") return null;
  if (url.username || url.password || url.port) return null;
  const [owner, rawRepo, section, id, sub, subId] = url.pathname.split("/").slice(1);
  if (!owner || !rawRepo || !OWNER.test(owner)) return null;
  const repo = rawRepo.endsWith(".git") ? rawRepo.slice(0, -4) : rawRepo;
  if (!REPO.test(repo) || repo === "." || repo === "..") return null;
  if (!section) return { kind: "repo", owner, repo };
  if (section === "pull" && id && NUMBER.test(id) && sub === "commits" && subId) {
    return SHA.test(subId) ? { kind: "commit", owner, repo, sha: subId.toLowerCase() } : null;
  }
  if ((section === "issues" || section === "pull") && id && NUMBER.test(id)) {
    return { kind: "item", owner, repo, number: Number(id), pull: section === "pull" };
  }
  if (section === "commit" && id && SHA.test(id)) {
    return { kind: "commit", owner, repo, sha: id.toLowerCase() };
  }
  return null;
}

/** One target as a cache key. */
export function targetKey(target: GithubTarget): string {
  const repo = `${target.owner}/${target.repo}`.toLowerCase();
  if (target.kind === "item") return `${repo}#${target.number}`;
  if (target.kind === "commit") return `${repo}@${target.sha}`;
  return repo;
}

/** GitHub's answer for one target. `gone`: GitHub answered that the token
 *  cannot read it or that it does not exist. `failed`: GitHub refused, such as
 *  for a rate limit, with its status, or never answered. */
export type GithubRead =
  | { result: "found"; preview: LinkPreview }
  | { result: "gone" }
  | { result: "failed"; status?: number };

export async function readGithubTarget(
  target: GithubTarget,
  token: string,
  fetchImpl: typeof fetch,
): Promise<GithubRead> {
  const repoPath = `/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}`;
  const repo = `${target.owner}/${target.repo}`;
  const get = (path: string) => getJson(`${repoPath}${path}`, token, fetchImpl);
  if (target.kind === "item") {
    const read = await readItem(target.number, target.pull, repo, get);
    if (read.result !== "found" || read.preview.kind !== "github_pull") return read;
    const { status } = read.preview;
    if (status !== "open" && status !== "draft") return read;
    const standing = await readStanding(target, status === "draft", token, fetchImpl);
    return { result: "found", preview: { ...read.preview, ...standing } };
  }
  if (target.kind === "commit") return readCommit(target.sha, repo, get);
  return found(await get(""), repoPreview);
}

type Get = (path: string) => Promise<GithubAnswer>;

function found(answer: GithubAnswer, preview: (body: unknown) => LinkPreview | null): GithubRead {
  if (answer.result === "gone") return { result: "gone" };
  if (answer.result === "failed") return { result: "failed", status: answer.status };
  const read = preview(answer.body);
  return read ? { result: "found", preview: read } : { result: "gone" };
}

/**
 * An issue or a pull request. GitHub's issue endpoint answers for both but has
 * no line counts, so a link that says `pull` reads the pull request's own
 * endpoint, which has everything. Only its 404, as for an issue's number, and
 * its refusal to a token that may not read pull requests, as for a GitHub App
 * installation that has not approved that permission, send the read on to the
 * issue endpoint: any other failure, a rate limit included, is the read's
 * answer. A pull request found through the issue
 * endpoint reads its counts after, and goes without them when that read fails.
 */
async function readItem(
  number: number,
  pull: boolean,
  repo: string,
  get: Get,
): Promise<GithubRead> {
  if (pull) {
    const answer = await get(`/pulls/${number}`);
    const elsewhere =
      answer.result === "gone"
        ? answer.status === 404
        : answer.result === "failed" && answer.denied;
    if (!elsewhere) {
      return found(answer, (body) => pullPreview(body, repo));
    }
  }
  const read = found(await get(`/issues/${number}`), (body) => issuePreview(body, repo));
  if (!pull && read.result === "found" && read.preview.kind === "github_pull") {
    const answer = await get(`/pulls/${number}`);
    const changes = answer.result === "body" ? changesOf(answer.body) : null;
    if (changes) read.preview.changes = changes;
  }
  return read;
}

// REST needs a request each for check runs and commit statuses, and does not
// say which review a blocked pull request waits for. GraphQL has all of it.
const STANDING_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      mergeable
      mergeStateStatus
      reviewDecision
      statusCheckRollup { state }
    }
  }
}`;

/** An open pull request's checks and whether it can merge. Leaves out what
 *  GitHub does not say, such as checks the token may not read, and is empty
 *  when the read fails. */
async function readStanding(
  target: { owner: string; repo: string; number: number },
  draft: boolean,
  token: string,
  fetchImpl: typeof fetch,
): Promise<{ checks?: GithubChecks; merge?: GithubMergeState }> {
  const { owner, repo, number } = target;
  const answer = await getJson("/graphql", token, fetchImpl, {
    method: "POST",
    body: JSON.stringify({ query: STANDING_QUERY, variables: { owner, repo, number } }),
    signal: AbortSignal.timeout(STANDING_TIMEOUT_MS),
  });
  if (answer.result !== "body") return {};
  const repository = record(record(record(answer.body)?.data)?.repository);
  const pull = record(repository?.pullRequest);
  if (!pull) return {};
  const checks = checksOf(record(pull.statusCheckRollup)?.state);
  const merge = mergeStateOf(pull);
  return {
    ...(checks ? { checks } : {}),
    // GitHub can answer that a draft is clean, though it merges no draft.
    ...(merge && (!draft || merge === "conflicts" || merge === "checking") ? { merge } : {}),
  };
}

function checksOf(rollup: unknown): GithubChecks | null {
  switch (rollup) {
    case "SUCCESS":
      return "passed";
    case "FAILURE":
    case "ERROR":
      return "failed";
    case "PENDING":
    case "EXPECTED":
      return "running";
    default:
      return null;
  }
}

function mergeStateOf(pull: Record<string, unknown>): GithubMergeState | null {
  if (pull.mergeable === "CONFLICTING") return "conflicts";
  switch (pull.mergeStateStatus) {
    case "CLEAN":
    case "HAS_HOOKS":
    case "UNSTABLE":
      return "ready";
    case "DIRTY":
      return "conflicts";
    case "BEHIND":
      return "behind";
    case "BLOCKED":
      if (pull.reviewDecision === "CHANGES_REQUESTED") return "changes_requested";
      return pull.reviewDecision === "REVIEW_REQUIRED" ? "review_required" : "blocked";
    case "UNKNOWN":
      return "checking";
    default:
      return null;
  }
}

/**
 * A commit, read with one changed file a page, since `/commits/{sha}`
 * otherwise lists up to 300 of them, sometimes megabytes. Its `stats` still
 * count every file. GitHub answers 422 for a diff too large to count in time
 * as for a hash it does not have, so a 422 reads the list that starts at the
 * commit, which counts nothing: the card then goes without line counts.
 */
async function readCommit(sha: string, repo: string, get: Get): Promise<GithubRead> {
  const answer = await get(`/commits/${sha}?per_page=1`);
  if (answer.result === "gone" && answer.status === 422) {
    const list = await get(`/commits?sha=${sha}&per_page=1`);
    return found(list, (body) => (Array.isArray(body) ? commitPreview(body[0], repo, sha) : null));
  }
  return found(answer, (body) => commitPreview(body, repo, sha));
}

/** One answer from GitHub: its body, or why it has none, with the status. */
type GithubAnswer =
  | { result: "body"; body: unknown }
  | { result: "gone"; status: number }
  /** `denied`: a 403 that names a permission the token lacks, not a limit. */
  | { result: "failed"; status?: number; denied?: boolean };

/** How GitHub's 403 starts for a token without the permission an endpoint
 *  needs ("Resource not accessible by integration", "… by personal access
 *  token"), as against a rate limit's. */
const DENIED = "Resource not accessible by";

async function getJson(
  path: string,
  token: string,
  fetchImpl: typeof fetch,
  init?: RequestInit,
): Promise<GithubAnswer> {
  let res: Response;
  try {
    res = await fetchImpl(`${GITHUB_API}${path}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      ...init,
    });
  } catch {
    return { result: "failed" };
  }
  // 404 is GitHub's answer both for a private repository the token cannot
  // read and for one that does not exist; 410 is a deleted issue; 422 is a
  // hash the repository does not have, or a diff too large to count.
  if (res.status === 404 || res.status === 410 || res.status === 422) {
    return { result: "gone", status: res.status };
  }
  if (res.status === 403) {
    const message = record(await res.json().catch(() => null))?.message;
    return typeof message === "string" && message.startsWith(DENIED)
      ? { result: "failed", status: 403, denied: true }
      : { result: "failed", status: 403 };
  }
  if (!res.ok) return { result: "failed", status: res.status };
  try {
    return { result: "body", body: await res.json() };
  } catch {
    return { result: "failed", status: res.status };
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function person(user: unknown): GithubPerson | null {
  const fields = record(user);
  const name = text(fields?.login);
  return name ? { name, avatarUrl: text(fields?.avatar_url) } : null;
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

/** The `additions` and `deletions` of a pull request or of a commit's `stats`. */
function changesOf(fields: unknown): GithubChanges | null {
  const counts = record(fields);
  const additions = count(counts?.additions);
  const deletions = count(counts?.deletions);
  return additions === null || deletions === null ? null : { additions, deletions };
}

/** An issue or a pull request: GitHub's issue endpoint answers for both. */
function issuePreview(body: unknown, repo: string): LinkPreview | null {
  const issue = record(body);
  const number = issue?.number;
  const title = text(issue?.title);
  const createdAt = text(issue?.created_at);
  if (!issue || typeof number !== "number" || !title || !createdAt) return null;
  const pull = record(issue.pull_request);
  const open = issue.state === "open";
  let status: GithubItemStatus;
  if (pull) {
    status = open
      ? issue.draft === true
        ? "draft"
        : "open"
      : pull.merged_at
        ? "merged"
        : "closed";
  } else {
    // An issue closed before GitHub kept a reason reads as completed, as on GitHub.
    status = open
      ? "open"
      : issue.state_reason === "not_planned" || issue.state_reason === "duplicate"
        ? "not_planned"
        : "completed";
  }
  return {
    kind: pull ? "github_pull" : "github_issue",
    repo,
    number,
    title,
    status,
    author: person(issue.user),
    createdAt,
  };
}

/** A pull request from its own endpoint, which has its line counts. */
function pullPreview(body: unknown, repo: string): LinkPreview | null {
  const pull = record(body);
  if (!pull) return null;
  // Read as the issue endpoint shows a pull request, with `merged_at` under
  // `pull_request`.
  const preview = issuePreview({ ...pull, pull_request: { merged_at: pull.merged_at } }, repo);
  if (preview?.kind !== "github_pull") return null;
  const changes = changesOf(pull);
  return changes ? { ...preview, changes } : preview;
}

function commitPreview(body: unknown, repo: string, sha: string): LinkPreview | null {
  const found = record(body);
  const fullSha = text(found?.sha);
  // `/commits/{ref}` answers for whatever `ref` resolves to, which for a short
  // hash that is also a branch name is the branch: keep only the commit the
  // link names.
  if (!found || !fullSha?.startsWith(sha)) return null;
  const commit = record(found.commit);
  const written = record(commit?.author);
  const message = text(commit?.message);
  const committedAt = text(written?.date);
  if (!message || !committedAt) return null;
  const writtenBy = text(written?.name);
  const changes = changesOf(found.stats);
  return {
    kind: "github_commit",
    repo,
    sha: fullSha,
    title: message.split("\n", 1)[0].trim(),
    author: person(found.author) ?? (writtenBy ? { name: writtenBy, avatarUrl: null } : null),
    committedAt,
    ...(changes ? { changes } : {}),
  };
}

function repoPreview(body: unknown): LinkPreview | null {
  const repo = record(body);
  const fullName = text(repo?.full_name);
  if (!repo || !fullName) return null;
  return {
    kind: "github_repo",
    // GitHub's own spelling, and the name it answers for a renamed repository.
    repo: fullName,
    description: text(repo.description),
    private: repo.private === true,
    stars: typeof repo.stargazers_count === "number" ? repo.stargazers_count : 0,
    language: text(repo.language),
    ownerAvatarUrl: text(record(repo.owner)?.avatar_url),
  };
}

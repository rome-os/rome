// What a link to github.com names, and the card GitHub's REST API gives for it.

import type {
  GithubChanges,
  GithubItemStatus,
  GithubPerson,
  LinkPreview,
} from "@rome/api-types/link-preview";

const GITHUB_API = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 5_000;

/** The thing on GitHub a link names. */
export type GithubTarget =
  | { kind: "repo"; owner: string; repo: string }
  | { kind: "item"; owner: string; repo: string; number: number }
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
    return { kind: "item", owner, repo, number: Number(id) };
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
  // A commit is read with one changed file a page, since `/commits/{sha}`
  // otherwise lists up to 300 of them, sometimes megabytes. Its `stats` still
  // count every file.
  const path =
    target.kind === "item"
      ? `${repoPath}/issues/${target.number}`
      : target.kind === "commit"
        ? `${repoPath}/commits/${target.sha}?per_page=1`
        : repoPath;
  const answer = await getJson(path, token, fetchImpl);
  if (answer.result !== "body") return answer;
  const repo = `${target.owner}/${target.repo}`;
  const preview =
    target.kind === "item"
      ? issuePreview(answer.body, repo)
      : target.kind === "commit"
        ? commitPreview(answer.body, repo, target.sha)
        : repoPreview(answer.body);
  if (!preview) return { result: "gone" };
  // GitHub's issue endpoint has no line counts: a pull request's come from
  // its own endpoint, and the card goes without them when that one fails.
  if (preview.kind === "github_pull") {
    const pull = await getJson(`${repoPath}/pulls/${preview.number}`, token, fetchImpl);
    const changes = pull.result === "body" ? changesOf(pull.body) : null;
    if (changes) preview.changes = changes;
  }
  return { result: "found", preview };
}

type GithubAnswer = { result: "body"; body: unknown } | Exclude<GithubRead, { result: "found" }>;

async function getJson(
  path: string,
  token: string,
  fetchImpl: typeof fetch,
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
    });
  } catch {
    return { result: "failed" };
  }
  // 404 is GitHub's answer both for a private repository the token cannot
  // read and for one that does not exist; 410 is a deleted issue; 422 is a
  // hash the repository does not have.
  if (res.status === 404 || res.status === 410 || res.status === 422) return { result: "gone" };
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

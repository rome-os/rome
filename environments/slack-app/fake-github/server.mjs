// Stands in for github.com, api.github.com and uploads.github.com inside the
// environment's network, so Rome's own GitHub paths (the `gh` CLI and git in
// the agent's shell, the connector's proxy action, Octokit) run unchanged and
// reach this server instead of GitHub. It holds one or more seeded
// repositories, put in through the control API, and answers:
//
// - REST under https://api.github.com: the root (with X-OAuth-Scopes, which
//   `gh auth login` checks), /user, repositories, pulls with their reviews,
//   requested reviewers, files and commits, issues (pull requests as issues),
//   commits with since/until/author/path, contents, trees, branches, commit
//   status and check runs, /search/issues and /search/commits, /rate_limit.
// - GraphQL at https://api.github.com/graphql, read only: a lenient executor
//   over the same data, so whatever query `gh pr list`, `gh pr view`,
//   `gh pr status`, `gh search` or `gh api graphql` sends gets the fields this
//   fake knows and null for the rest.
// - git's smart HTTP for clone and fetch at https://github.com/<owner>/<repo>
//   (with or without .git), through `git http-backend`. Pushes are refused.
//
// Control API on the plain port, under /_control: POST /seed {repos: [...]}
// builds each repository (git history with the seeded authors and dates, PR
// head branches), GET /state, GET /calls?since (every request received,
// tokens redacted), POST /reset-calls.
//
// Env: FAKE_GITHUB_PORT (8080, plain: control and http), FAKE_GITHUB_TLS_PORT
// (443), FAKE_GITHUB_TLS_CERT, FAKE_GITHUB_TLS_KEY, FAKE_GITHUB_DATA (where the
// bare repositories go), FAKE_GITHUB_SEED (a seed file loaded at start, if it
// exists).

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { join } from "node:path";

const PORT = Number(process.env.FAKE_GITHUB_PORT ?? 8080);
const TLS_PORT = Number(process.env.FAKE_GITHUB_TLS_PORT ?? 443);
const DATA = process.env.FAKE_GITHUB_DATA ?? "/tmp/fake-github";
const SCOPES = "repo, read:org, workflow, gist, notifications, project, read:user, user:email";

let seq = 0;
const calls = [];
let world = { repos: new Map(), users: new Map(), viewer: null };

// ------------------------------------------------------------------ seeding

function git(cwd, args, env = {}) {
  const r = spawnSync("git", args, {
    cwd,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: DATA, ...env },
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

const iso = (ms) => new Date(Math.round(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");
const DAY = 86_400_000;
/** A seeded time: `days_ago` (a number) from the moment of seeding, or an ISO string. */
function when(v, now) {
  if (v == null) return null;
  if (typeof v === "number") return iso(now - v * DAY);
  return iso(Date.parse(v));
}

function seed(body) {
  const now = Date.now();
  mkdirSync(DATA, { recursive: true });
  const users = new Map();
  let nextId = 1000;
  for (const u of body.users ?? []) {
    users.set(u.login, { id: u.id ?? nextId++, login: u.login, name: u.name ?? u.login, email: u.email ?? `${u.login}@users.noreply.github.com` });
  }
  const viewer = users.get(body.viewer) ?? [...users.values()][0] ?? null;
  const repos = new Map();
  for (const r of body.repos ?? []) {
    const full = `${r.owner}/${r.name}`;
    const bare = join(DATA, `${full}.git`);
    const work = join(DATA, "work", full);
    rmSync(bare, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
    mkdirSync(work, { recursive: true });
    const branch = r.default_branch ?? "main";
    git(work, ["init", "-q", "-b", branch]);
    const commits = [];
    const applyFiles = (files) => {
      for (const [path, content] of Object.entries(files ?? {})) {
        const p = join(work, path);
        if (content === null) {
          rmSync(p, { force: true });
          continue;
        }
        mkdirSync(join(p, ".."), { recursive: true });
        writeFileSync(p, content);
      }
    };
    const commitAs = (c) => {
      const u = users.get(c.author) ?? { login: c.author, name: c.author, email: `${c.author}@users.noreply.github.com` };
      const date = when(c.at ?? c.days_ago, now);
      git(work, ["add", "-A"]);
      git(work, ["commit", "-q", "--allow-empty", "-m", c.message], {
        GIT_AUTHOR_NAME: u.name,
        GIT_AUTHOR_EMAIL: u.email,
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_NAME: u.name,
        GIT_COMMITTER_EMAIL: u.email,
        GIT_COMMITTER_DATE: date,
      });
      const sha = git(work, ["rev-parse", "HEAD"]);
      const numstat = git(work, ["show", "--numstat", "--format=", sha]);
      const files = numstat
        .split("\n")
        .filter(Boolean)
        .map((l) => {
          const [a, d, filename] = l.split("\t");
          return { filename, additions: Number(a) || 0, deletions: Number(d) || 0 };
        });
      return { sha, author: u.login, message: c.message, date, files, parents: commits.length ? [commits.at(-1).sha] : [] };
    };
    // Main's history, oldest first. A commit may name the PR it merges.
    for (const c of [...(r.commits ?? [])].sort((a, b) => (b.days_ago ?? 0) - (a.days_ago ?? 0))) {
      applyFiles(c.files);
      const made = commitAs(c);
      made.pr = c.pr ?? null;
      commits.push(made);
    }
    const head = commits.at(-1)?.sha;
    // Each PR's head branch: one commit with its files on top of main.
    const pulls = [];
    for (const p of r.pulls ?? []) {
      const headRef = p.head ?? `pr-${p.number}`;
      let headSha = head;
      const mergeCommit = commits.find((c) => c.pr === p.number);
      if (!p.merged) {
        git(work, ["checkout", "-q", "-b", headRef, head]);
        applyFiles(p.files ?? { [`notes/pr-${p.number}.md`]: `${p.title}\n` });
        headSha = commitAs({ author: p.author, message: p.title, at: when(p.created_days_ago ?? 1, now) }).sha;
        git(work, ["checkout", "-q", branch]);
      } else if (mergeCommit) {
        git(work, ["branch", "-f", headRef, mergeCommit.sha]);
        headSha = mergeCommit.sha;
      }
      const filesChanged = mergeCommit?.files ?? Object.keys(p.files ?? { [`notes/pr-${p.number}.md`]: 1 }).map((f) => ({ filename: f, additions: 1, deletions: 0 }));
      pulls.push({
        number: p.number,
        title: p.title,
        body: p.body ?? "",
        author: p.author,
        state: p.state ?? (p.merged ? "closed" : "open"),
        merged: Boolean(p.merged),
        draft: Boolean(p.draft),
        head: headRef,
        headSha,
        base: branch,
        created_at: when(p.created_days_ago ?? 7, now),
        updated_at: when(p.updated_days_ago ?? p.closed_days_ago ?? p.created_days_ago ?? 1, now),
        closed_at: p.state === "closed" || p.merged ? when(p.closed_days_ago ?? p.merged_days_ago, now) : null,
        merged_at: p.merged ? when(p.merged_days_ago ?? p.closed_days_ago, now) : null,
        merged_by: p.merged ? (p.merged_by ?? p.author) : null,
        merge_sha: mergeCommit?.sha ?? null,
        requested_reviewers: p.requested_reviewers ?? [],
        requested_days_ago: p.requested_days_ago ?? null,
        reviews: (p.reviews ?? []).map((v, i) => ({ id: p.number * 100 + i, user: v.user, state: v.state, body: v.body ?? "", submitted_at: when(v.days_ago, now) })),
        comments: (p.comments ?? []).map((v, i) => ({ id: p.number * 1000 + i, user: v.user, body: v.body, created_at: when(v.days_ago, now) })),
        labels: p.labels ?? [],
        checks: p.checks ?? "success",
        files: filesChanged,
      });
    }
    if (existsSync(bare)) rmSync(bare, { recursive: true, force: true });
    mkdirSync(join(bare, ".."), { recursive: true });
    spawnSync("git", ["clone", "-q", "--bare", work, bare]);
    git(bare, ["config", "http.receivepack", "false"]);
    git(bare, ["update-server-info"]);
    repos.set(full.toLowerCase(), {
      id: r.id ?? nextId++,
      owner: r.owner,
      name: r.name,
      full,
      description: r.description ?? "",
      private: r.private ?? true,
      default_branch: branch,
      created_at: when(r.created_days_ago ?? 400, now),
      pushed_at: commits.at(-1)?.date ?? iso(now),
      bare,
      work,
      commits: [...commits].reverse(), // newest first
      pulls,
      issues: r.issues ?? [],
    });
  }
  world = { repos, users, viewer };
  return {
    seeded: [...repos.values()].map((r) => ({
      repo: r.full,
      commits: r.commits.map((c) => ({ sha: c.sha, author: c.author, date: c.date, message: c.message })),
      pulls: r.pulls.map((p) => ({ number: p.number, state: p.merged ? "merged" : p.state, draft: p.draft, merged_at: p.merged_at, headSha: p.headSha })),
    })),
    viewer: viewer?.login ?? null,
  };
}

// -------------------------------------------------------------------- REST

const API = "https://api.github.com";
const userJson = (login) => {
  const u = world.users.get(login) ?? { id: 1, login, name: login };
  return {
    login: u.login,
    id: u.id,
    node_id: `U_${u.id}`,
    type: "User",
    site_admin: false,
    name: u.name,
    url: `${API}/users/${u.login}`,
    html_url: `https://github.com/${u.login}`,
    avatar_url: `https://avatars.githubusercontent.com/u/${u.id}`,
  };
};
const repoJson = (r) => ({
  id: r.id,
  node_id: `R_${r.id}`,
  name: r.name,
  full_name: r.full,
  private: r.private,
  visibility: r.private ? "private" : "public",
  owner: { login: r.owner, id: 1, type: "Organization", url: `${API}/orgs/${r.owner}` },
  html_url: `https://github.com/${r.full}`,
  clone_url: `https://github.com/${r.full}.git`,
  url: `${API}/repos/${r.full}`,
  description: r.description,
  default_branch: r.default_branch,
  created_at: r.created_at,
  pushed_at: r.pushed_at,
  updated_at: r.pushed_at,
  open_issues_count: r.pulls.filter((p) => p.state === "open").length,
  permissions: { admin: true, push: true, pull: true },
  archived: false,
  fork: false,
});
function reviewDecision(p) {
  const latest = latestReviews(p);
  if (latest.some((v) => v.state === "CHANGES_REQUESTED")) return "CHANGES_REQUESTED";
  if (latest.some((v) => v.state === "APPROVED")) return "APPROVED";
  if (p.state === "open") return "REVIEW_REQUIRED";
  return null;
}
function latestReviews(p) {
  const by = new Map();
  for (const v of p.reviews) if (v.state !== "COMMENTED") by.set(v.user, v);
  return [...by.values()];
}
const prJson = (r, p, full = false) => ({
  url: `${API}/repos/${r.full}/pulls/${p.number}`,
  id: r.id * 1000 + p.number,
  node_id: `PR_${r.id}_${p.number}`,
  html_url: `https://github.com/${r.full}/pull/${p.number}`,
  number: p.number,
  state: p.state,
  locked: false,
  title: p.title,
  user: userJson(p.author),
  body: p.body,
  labels: p.labels.map((name, i) => ({ id: i + 1, name })),
  created_at: p.created_at,
  updated_at: p.updated_at,
  closed_at: p.closed_at,
  merged_at: p.merged_at,
  merge_commit_sha: p.merge_sha,
  draft: p.draft,
  requested_reviewers: p.requested_reviewers.map(userJson),
  requested_teams: [],
  assignees: [],
  head: { label: `${r.owner}:${p.head}`, ref: p.head, sha: p.headSha, repo: repoJson(r), user: { login: r.owner } },
  base: { label: `${r.owner}:${p.base}`, ref: p.base, sha: r.commits[0]?.sha, repo: repoJson(r), user: { login: r.owner } },
  author_association: "MEMBER",
  ...(full
    ? {
        merged: p.merged,
        mergeable: p.state === "open" ? true : null,
        mergeable_state: p.state !== "open" ? "unknown" : reviewDecision(p) === "APPROVED" ? "clean" : "blocked",
        merged_by: p.merged_by ? userJson(p.merged_by) : null,
        comments: p.comments.length,
        review_comments: 0,
        commits: 1,
        additions: p.files.reduce((n, f) => n + f.additions, 0),
        deletions: p.files.reduce((n, f) => n + f.deletions, 0),
        changed_files: p.files.length,
      }
    : {}),
});
const issueOfPr = (r, p) => ({
  url: `${API}/repos/${r.full}/issues/${p.number}`,
  repository_url: `${API}/repos/${r.full}`,
  html_url: `https://github.com/${r.full}/pull/${p.number}`,
  id: r.id * 1000 + p.number,
  number: p.number,
  title: p.title,
  user: userJson(p.author),
  labels: p.labels.map((name, i) => ({ id: i + 1, name })),
  state: p.state,
  state_reason: p.merged ? null : p.state === "closed" ? "not_planned" : null,
  draft: p.draft,
  comments: p.comments.length,
  created_at: p.created_at,
  updated_at: p.updated_at,
  closed_at: p.closed_at,
  body: p.body,
  pull_request: {
    url: `${API}/repos/${r.full}/pulls/${p.number}`,
    html_url: `https://github.com/${r.full}/pull/${p.number}`,
    merged_at: p.merged_at,
  },
});
const commitJson = (r, c, full = false) => {
  const u = world.users.get(c.author) ?? { login: c.author, name: c.author, email: "" };
  return {
    sha: c.sha,
    node_id: `C_${c.sha}`,
    url: `${API}/repos/${r.full}/commits/${c.sha}`,
    html_url: `https://github.com/${r.full}/commit/${c.sha}`,
    commit: {
      author: { name: u.name, email: u.email, date: c.date },
      committer: { name: u.name, email: u.email, date: c.date },
      message: c.message,
      tree: { sha: c.sha },
      comment_count: 0,
    },
    author: userJson(c.author),
    committer: userJson(c.author),
    parents: c.parents.map((sha) => ({ sha, url: `${API}/repos/${r.full}/commits/${sha}` })),
    ...(full
      ? {
          stats: {
            additions: c.files.reduce((n, f) => n + f.additions, 0),
            deletions: c.files.reduce((n, f) => n + f.deletions, 0),
            total: c.files.reduce((n, f) => n + f.additions + f.deletions, 0),
          },
          files: c.files.map((f) => ({ ...f, changes: f.additions + f.deletions, status: "modified" })),
        }
      : {}),
  };
};

function paginate(res, url, items) {
  const per = Math.min(Number(url.searchParams.get("per_page") ?? 30) || 30, 100);
  const page = Math.max(Number(url.searchParams.get("page") ?? 1) || 1, 1);
  const out = items.slice((page - 1) * per, page * per);
  if (page * per < items.length) {
    const next = new URL(url);
    next.searchParams.set("page", String(page + 1));
    res.setHeader("link", `<${API}${next.pathname}${next.search}>; rel="next"`);
  }
  return out;
}

function commitsOf(r, url) {
  let list = r.commits;
  const sha = url.searchParams.get("sha");
  if (sha && sha !== r.default_branch) {
    const pr = r.pulls.find((p) => p.head === sha || p.headSha === sha);
    if (pr && !pr.merged) {
      const log = git(r.bare, ["log", "--format=%H", sha]).split("\n");
      list = log.map((h) => r.commits.find((c) => c.sha === h) ?? { sha: h, author: pr.author, message: pr.title, date: pr.created_at, files: [], parents: [] });
    }
  }
  const since = url.searchParams.get("since");
  const until = url.searchParams.get("until");
  const author = url.searchParams.get("author");
  const path = url.searchParams.get("path");
  return list.filter(
    (c) =>
      (!since || c.date >= since) &&
      (!until || c.date <= until) &&
      (!author || c.author === author || world.users.get(c.author)?.email === author) &&
      (!path || c.files.some((f) => f.filename === path || f.filename.startsWith(`${path.replace(/\/$/, "")}/`))),
  );
}

function searchIssues(q) {
  const terms = q.match(/(?:[^\s"]+:"[^"]*"|"[^"]*"|\S+)/g) ?? [];
  const filters = [];
  const words = [];
  let repoFilter = null;
  for (const raw of terms) {
    const t = raw.replace(/"/g, "");
    const m = t.match(/^(-?)([a-z-]+):(.+)$/i);
    if (!m) {
      words.push(t.toLowerCase());
      continue;
    }
    const [, neg, key, val] = m;
    const k = key.toLowerCase();
    const v = val.toLowerCase();
    let f = null;
    if (k === "repo") repoFilter = v;
    else if (k === "is" || k === "state") {
      f = ({ p }) =>
        v === "pr" || v === "pull-request" ? true
        : v === "issue" ? false
        : v === "open" ? p.state === "open"
        : v === "closed" ? p.state === "closed"
        : v === "merged" ? p.merged
        : v === "unmerged" ? !p.merged && p.state === "closed"
        : v === "draft" ? p.draft
        : true;
    } else if (k === "author") f = ({ p }) => p.author.toLowerCase() === v;
    else if (k === "review-requested") f = ({ p }) => p.requested_reviewers.map((x) => x.toLowerCase()).includes(v);
    else if (k === "reviewed-by") f = ({ p }) => p.reviews.some((x) => x.user.toLowerCase() === v);
    else if (k === "review") f = ({ p }) => (v === "none" ? p.reviews.length === 0 : (reviewDecision(p) ?? "").toLowerCase() === v);
    else if (k === "draft") f = ({ p }) => String(p.draft) === v;
    else if (k === "label") f = ({ p }) => p.labels.map((x) => x.toLowerCase()).includes(v);
    else if (k === "involves" || k === "assignee" || k === "mentions") f = ({ p }) => p.author.toLowerCase() === v || p.requested_reviewers.includes(v) || p.reviews.some((x) => x.user === v);
    else if (k === "created" || k === "updated" || k === "merged" || k === "closed") {
      const field = { created: "created_at", updated: "updated_at", merged: "merged_at", closed: "closed_at" }[k];
      f = ({ p }) => dateMatch(p[field], v);
    }
    if (f) filters.push(neg ? (x) => !f(x) : f);
  }
  const out = [];
  for (const r of world.repos.values()) {
    if (repoFilter && r.full.toLowerCase() !== repoFilter) continue;
    for (const p of r.pulls) {
      const x = { r, p };
      if (!filters.every((f) => f(x))) continue;
      const text = `${p.title} ${p.body}`.toLowerCase();
      if (!words.every((w) => text.includes(w))) continue;
      out.push(x);
    }
  }
  return out.sort((a, b) => (b.p.updated_at > a.p.updated_at ? 1 : -1));
}
function dateMatch(value, spec) {
  if (!value) return false;
  const m = spec.match(/^(>=|<=|>|<)?(.+?)(?:\.\.(.+))?$/);
  if (!m) return true;
  const [, op, a, b] = m;
  if (b) return value >= a && value.slice(0, b.length) <= b;
  const d = value.slice(0, a.length);
  return op === ">=" ? value >= a : op === ">" ? d > a : op === "<=" ? d <= a : op === "<" ? value < a : d === a;
}

function contentsOf(r, path, ref) {
  const rev = ref || r.default_branch;
  const clean = path.replace(/^\/+|\/+$/g, "");
  const type = spawnSync("git", ["cat-file", "-t", `${rev}:${clean}`], { cwd: r.bare, encoding: "utf8" });
  if (type.status !== 0) return null;
  const kind = type.stdout.trim();
  if (kind === "tree") {
    const ls = git(r.bare, ["ls-tree", `${rev}:${clean}`]);
    return ls
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const [meta, name] = l.split("\t");
        const [, t, sha] = meta.split(" ");
        const p = clean ? `${clean}/${name}` : name;
        return { name, path: p, sha, type: t === "tree" ? "dir" : "file", url: `${API}/repos/${r.full}/contents/${p}`, html_url: `https://github.com/${r.full}/blob/${rev}/${p}` };
      });
  }
  const content = spawnSync("git", ["show", `${rev}:${clean}`], { cwd: r.bare }).stdout;
  return {
    type: "file",
    encoding: "base64",
    size: content.length,
    name: clean.split("/").at(-1),
    path: clean,
    sha: git(r.bare, ["rev-parse", `${rev}:${clean}`]),
    content: content.toString("base64").replace(/(.{60})/g, "$1\n"),
    url: `${API}/repos/${r.full}/contents/${clean}`,
    html_url: `https://github.com/${r.full}/blob/${rev}/${clean}`,
    download_url: `https://raw.githubusercontent.com/${r.full}/${rev}/${clean}`,
  };
}

function rest(req, res, url, body) {
  const send = (status, json, headers = {}) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "x-oauth-scopes": SCOPES, "x-github-media-type": "github.v3", "x-ratelimit-remaining": "4999", ...headers });
    res.end(json === undefined ? "" : JSON.stringify(json));
  };
  const notFound = () => send(404, { message: "Not Found", documentation_url: "https://docs.github.com/rest" });
  let path = url.pathname.replace(/^\/api\/v3/, "").replace(/\/+$/, "") || "/";
  if (path === "/graphql" && req.method === "POST") return graphqlHandler(res, body);
  if (req.method !== "GET" && req.method !== "HEAD") return send(403, { message: "This fake GitHub is read only" });
  if (path === "/") return send(200, { current_user_url: `${API}/user`, repository_url: `${API}/repos/{owner}/{repo}` });
  if (path === "/rate_limit") return send(200, { resources: { core: { limit: 5000, remaining: 4999 } }, rate: { limit: 5000, remaining: 4999 } });
  if (path === "/user") return world.viewer ? send(200, { ...userJson(world.viewer.login), email: world.viewer.email }) : send(401, { message: "Bad credentials" });
  if (path === "/user/emails") return send(200, [{ email: world.viewer?.email, primary: true, verified: true }]);
  if (path === "/user/orgs" || path === "/user/teams") return send(200, []);
  if (path === "/user/repos" || /^\/(orgs|users)\/[^/]+\/repos$/.test(path)) return send(200, paginate(res, url, [...world.repos.values()].map(repoJson)));
  let m = path.match(/^\/users\/([^/]+)$/);
  if (m) return world.users.has(m[1]) ? send(200, userJson(m[1])) : notFound();
  if (path === "/search/issues") {
    const found = searchIssues(url.searchParams.get("q") ?? "");
    return send(200, { total_count: found.length, incomplete_results: false, items: paginate(res, url, found.map(({ r, p }) => issueOfPr(r, p))) });
  }
  if (path === "/search/commits") {
    const q = (url.searchParams.get("q") ?? "").toLowerCase();
    const repoQ = q.match(/repo:(\S+)/)?.[1];
    const authorQ = q.match(/author:(\S+)/)?.[1];
    const words = q.split(/\s+/).filter((w) => w && !w.includes(":"));
    const items = [];
    for (const r of world.repos.values()) {
      if (repoQ && r.full.toLowerCase() !== repoQ) continue;
      for (const c of r.commits) {
        if (authorQ && c.author !== authorQ) continue;
        if (!words.every((w) => c.message.toLowerCase().includes(w))) continue;
        items.push({ ...commitJson(r, c), repository: repoJson(r) });
      }
    }
    return send(200, { total_count: items.length, incomplete_results: false, items: paginate(res, url, items) });
  }
  if (path.startsWith("/search/")) return send(200, { total_count: 0, incomplete_results: false, items: [] });
  m = path.match(/^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/);
  if (!m) return notFound();
  const r = world.repos.get(`${m[1]}/${m[2]}`.toLowerCase());
  if (!r) return notFound();
  const sub = m[3] ?? "";
  if (sub === "") return send(200, repoJson(r));
  if (sub === "/pulls") {
    const state = url.searchParams.get("state") ?? "open";
    const head = url.searchParams.get("head");
    let list = r.pulls.filter((p) => state === "all" || p.state === state);
    if (head) list = list.filter((p) => `${r.owner}:${p.head}` === head || p.head === head);
    list = [...list].sort((a, b) => b.number - a.number);
    return send(200, paginate(res, url, list.map((p) => prJson(r, p))));
  }
  m = sub.match(/^\/(pulls|issues)\/(\d+)(\/.*)?$/);
  if (m) {
    const p = r.pulls.find((x) => x.number === Number(m[2]));
    if (!p) return notFound();
    const rest2 = m[3] ?? "";
    if (m[1] === "issues") {
      if (rest2 === "") return send(200, issueOfPr(r, p));
      if (rest2 === "/comments") return send(200, p.comments.map((c) => ({ id: c.id, user: userJson(c.user), body: c.body, created_at: c.created_at, updated_at: c.created_at })));
      if (rest2 === "/timeline" || rest2 === "/events" || rest2 === "/labels") return send(200, []);
      return notFound();
    }
    if (rest2 === "") return send(200, prJson(r, p, true));
    if (rest2 === "/reviews") return send(200, p.reviews.map((v) => ({ id: v.id, user: userJson(v.user), body: v.body, state: v.state, submitted_at: v.submitted_at, commit_id: p.headSha })));
    if (rest2 === "/requested_reviewers") return send(200, { users: p.requested_reviewers.map(userJson), teams: [] });
    if (rest2 === "/files") return send(200, p.files.map((f) => ({ ...f, changes: f.additions + f.deletions, status: "modified" })));
    if (rest2 === "/commits") {
      const c = r.commits.find((x) => x.sha === p.headSha) ?? { sha: p.headSha, author: p.author, message: p.title, date: p.created_at, files: [], parents: [] };
      return send(200, [commitJson(r, c)]);
    }
    if (rest2 === "/comments") return send(200, []);
    if (rest2 === "/merge") return p.merged ? send(204) : notFound();
    return notFound();
  }
  if (sub === "/issues") {
    const state = url.searchParams.get("state") ?? "open";
    const list = r.pulls.filter((p) => state === "all" || p.state === state).sort((a, b) => b.number - a.number);
    return send(200, paginate(res, url, list.map((p) => issueOfPr(r, p))));
  }
  if (sub === "/commits") return send(200, paginate(res, url, commitsOf(r, url).map((c) => commitJson(r, c))));
  m = sub.match(/^\/commits\/([^/]+)(\/.*)?$/);
  if (m) {
    const ref = m[1];
    const c = r.commits.find((x) => x.sha.startsWith(ref)) ?? (ref === r.default_branch ? r.commits[0] : null);
    if (m[2] === "/status") return send(200, { state: "success", statuses: [], sha: c?.sha ?? ref, total_count: 0 });
    if (m[2] === "/check-runs") {
      const p = r.pulls.find((x) => x.headSha === (c?.sha ?? ref) || x.head === ref);
      const runs = p ? [{ id: 1, name: "ci", status: "completed", conclusion: p.checks, head_sha: p.headSha }] : [];
      return send(200, { total_count: runs.length, check_runs: runs });
    }
    if (m[2] === "/pulls") return send(200, r.pulls.filter((p) => p.merge_sha === c?.sha).map((p) => prJson(r, p)));
    return c ? send(200, commitJson(r, c, true)) : notFound();
  }
  m = sub.match(/^\/contents(?:\/(.*))?$/);
  if (m) {
    const out = contentsOf(r, decodeURIComponent(m[1] ?? ""), url.searchParams.get("ref"));
    if (!out) return notFound();
    if (!Array.isArray(out) && /raw/.test(req.headers.accept ?? "")) {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      return res.end(Buffer.from(out.content.replace(/\n/g, ""), "base64"));
    }
    return send(200, out);
  }
  m = sub.match(/^\/readme$/);
  if (m) {
    const out = contentsOf(r, "README.md", url.searchParams.get("ref"));
    return out ? send(200, out) : notFound();
  }
  m = sub.match(/^\/git\/trees\/(.+)$/);
  if (m) {
    const ls = git(r.bare, ["ls-tree", "-r", "-t", m[1]]);
    const tree = ls.split("\n").filter(Boolean).map((l) => {
      const [meta, path2] = l.split("\t");
      const [mode, t, sha] = meta.split(" ");
      return { path: path2, mode, type: t, sha };
    });
    return send(200, { sha: m[1], tree, truncated: false });
  }
  if (sub === "/branches") {
    const refs = git(r.bare, ["for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads"]);
    return send(200, refs.split("\n").filter(Boolean).map((l) => {
      const [name, sha] = l.split(" ");
      return { name, commit: { sha, url: `${API}/repos/${r.full}/commits/${sha}` }, protected: name === r.default_branch };
    }));
  }
  m = sub.match(/^\/branches\/(.+)$/);
  if (m) {
    const sha = spawnSync("git", ["rev-parse", `refs/heads/${m[1]}`], { cwd: r.bare, encoding: "utf8" });
    if (sha.status !== 0) return notFound();
    const c = r.commits.find((x) => x.sha === sha.stdout.trim());
    return send(200, { name: m[1], commit: c ? commitJson(r, c) : { sha: sha.stdout.trim() }, protected: m[1] === r.default_branch });
  }
  if (sub === "/contributors") {
    const counts = new Map();
    for (const c of r.commits) counts.set(c.author, (counts.get(c.author) ?? 0) + 1);
    return send(200, [...counts].map(([login, n]) => ({ ...userJson(login), contributions: n })));
  }
  if (["/labels", "/milestones", "/releases", "/tags", "/hooks", "/collaborators", "/actions/runs", "/deployments"].includes(sub)) {
    return send(200, sub === "/actions/runs" ? { total_count: 0, workflow_runs: [] } : []);
  }
  return notFound();
}

// ----------------------------------------------------------------- GraphQL

/** A small GraphQL parser: operations, fragments, fields, aliases, arguments, variables, directives. */
function parseGraphql(src) {
  let i = 0;
  const tokens = [];
  while (i < src.length) {
    const ch = src[i];
    if (/[\s,﻿]/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "#") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (src.startsWith("...", i)) {
      tokens.push({ t: "..." });
      i += 3;
      continue;
    }
    if ("!$()[]{}:=@|&".includes(ch)) {
      tokens.push({ t: ch });
      i++;
      continue;
    }
    if (src.startsWith('"""', i)) {
      const end = src.indexOf('"""', i + 3);
      tokens.push({ t: "str", v: src.slice(i + 3, end) });
      i = end + 3;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let s = "";
      while (src[j] !== '"') {
        if (src[j] === "\\") {
          const n = src[j + 1];
          if (n === "u") {
            s += String.fromCharCode(Number.parseInt(src.slice(j + 2, j + 6), 16));
            j += 6;
            continue;
          }
          s += { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f" }[n] ?? n;
          j += 2;
          continue;
        }
        s += src[j++];
      }
      tokens.push({ t: "str", v: s });
      i = j + 1;
      continue;
    }
    const num = src.slice(i).match(/^-?\d+(\.\d+)?([eE][+-]?\d+)?/);
    if (num) {
      tokens.push({ t: "num", v: Number(num[0]) });
      i += num[0].length;
      continue;
    }
    const name = src.slice(i).match(/^[_A-Za-z][_0-9A-Za-z]*/);
    if (name) {
      tokens.push({ t: "name", v: name[0] });
      i += name[0].length;
      continue;
    }
    throw new Error(`unexpected character ${ch}`);
  }
  let p = 0;
  const peek = (t, v) => tokens[p] && tokens[p].t === t && (v === undefined || tokens[p].v === v);
  const take = (t, v) => {
    if (!peek(t, v)) throw new Error(`expected ${v ?? t} at token ${p}`);
    return tokens[p++];
  };
  const skip = (t, v) => (peek(t, v) ? tokens[p++] : null);
  const value = () => {
    if (skip("$")) return { var: take("name").v };
    if (peek("num") || peek("str")) return { lit: tokens[p++].v };
    if (skip("[")) {
      const list = [];
      while (!skip("]")) list.push(value());
      return { list };
    }
    if (skip("{")) {
      const obj = {};
      while (!skip("}")) {
        const k = take("name").v;
        take(":");
        obj[k] = value();
      }
      return { obj };
    }
    const n = take("name").v;
    return { lit: n === "true" ? true : n === "false" ? false : n === "null" ? null : n };
  };
  const args = () => {
    const out = {};
    if (skip("(")) {
      while (!skip(")")) {
        const k = take("name").v;
        take(":");
        out[k] = value();
      }
    }
    return out;
  };
  const directives = () => {
    const out = [];
    while (skip("@")) out.push({ name: take("name").v, args: args() });
    return out;
  };
  const type = () => {
    if (skip("[")) {
      type();
      take("]");
    } else take("name");
    skip("!");
  };
  const selectionSet = () => {
    take("{");
    const sels = [];
    while (!skip("}")) {
      if (skip("...")) {
        if (peek("name", "on")) {
          p++;
          const on = take("name").v;
          sels.push({ kind: "inline", on, directives: directives(), set: selectionSet() });
        } else if (peek("name")) {
          sels.push({ kind: "spread", name: take("name").v, directives: directives() });
        } else {
          sels.push({ kind: "inline", on: null, directives: directives(), set: selectionSet() });
        }
        continue;
      }
      let name = take("name").v;
      let alias = name;
      if (skip(":")) name = take("name").v;
      const a = args();
      const d = directives();
      const set = peek("{") ? selectionSet() : null;
      sels.push({ kind: "field", alias, name, args: a, directives: d, set });
    }
    return sels;
  };
  const ops = [];
  const fragments = {};
  while (p < tokens.length) {
    if (peek("{")) {
      ops.push({ name: null, set: selectionSet(), defaults: {} });
      continue;
    }
    const kw = take("name").v;
    if (kw === "fragment") {
      const name = take("name").v;
      take("name", "on");
      const on = take("name").v;
      directives();
      fragments[name] = { on, set: selectionSet() };
      continue;
    }
    const name = peek("name") ? take("name").v : null;
    const defaults = {};
    if (skip("(")) {
      while (!skip(")")) {
        take("$");
        const v = take("name").v;
        take(":");
        type();
        if (skip("=")) defaults[v] = value();
        directives();
      }
    }
    directives();
    ops.push({ kind: kw, name, set: selectionSet(), defaults });
  }
  return { ops, fragments };
}

function graphqlHandler(res, body) {
  const send = (json) => {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8", "x-oauth-scopes": SCOPES });
    res.end(JSON.stringify(json));
  };
  let req;
  try {
    req = JSON.parse(body.toString("utf8"));
  } catch {
    return send({ errors: [{ message: "Problems parsing JSON" }] });
  }
  let doc;
  try {
    doc = parseGraphql(req.query ?? "");
  } catch (e) {
    return send({ errors: [{ message: `Parse error: ${e.message}` }] });
  }
  const op = (req.operationName && doc.ops.find((o) => o.name === req.operationName)) || doc.ops[0];
  if (!op) return send({ errors: [{ message: "No operation" }] });
  if (op.kind === "mutation") return send({ errors: [{ message: "This fake GitHub is read only", type: "FORBIDDEN" }] });
  const vars = { ...req.variables };
  const resolveValue = (v) => {
    if (v.var !== undefined) return vars[v.var] ?? (op.defaults[v.var] ? resolveValue(op.defaults[v.var]) : null);
    if (v.list) return v.list.map(resolveValue);
    if (v.obj) return Object.fromEntries(Object.entries(v.obj).map(([k, x]) => [k, resolveValue(x)]));
    return v.lit;
  };
  const included = (ds) =>
    ds.every((d) => (d.name === "include" ? resolveValue(d.args.if) : d.name === "skip" ? !resolveValue(d.args.if) : true));
  const typeMatches = (obj, on) => !on || obj?.__typename === on || (obj?.__implements ?? []).includes(on);
  const exec = (set, obj, out = {}) => {
    for (const s of set) {
      if (!included(s.directives ?? [])) continue;
      if (s.kind === "inline") {
        if (typeMatches(obj, s.on)) exec(s.set, obj, out);
        continue;
      }
      if (s.kind === "spread") {
        const f = doc.fragments[s.name];
        if (f && typeMatches(obj, f.on)) exec(f.set, obj, out);
        continue;
      }
      if (s.name === "__typename") {
        out[s.alias] = obj?.__typename ?? null;
        continue;
      }
      let v = obj?.[s.name];
      if (typeof v === "function") {
        const a = Object.fromEntries(Object.entries(s.args).map(([k, x]) => [k, resolveValue(x)]));
        v = v(a);
      }
      if (v === undefined) v = null;
      if (s.set && v !== null) {
        const prev = out[s.alias];
        v = Array.isArray(v)
          ? v.map((x, i) => (x === null ? null : exec(s.set, x, prev?.[i] ?? {})))
          : exec(s.set, v, prev && typeof prev === "object" ? prev : {});
      }
      out[s.alias] = v;
    }
    return out;
  };
  try {
    send({ data: exec(op.set, gqlRoot()) });
  } catch (e) {
    send({ errors: [{ message: String(e.message ?? e) }] });
  }
}

function connection(items, a = {}) {
  let list = items;
  if (a.after) {
    const at = Number(Buffer.from(String(a.after), "base64").toString().split(":")[1]);
    list = items.slice(at + 1);
  }
  let start = items.length - list.length;
  if (a.first != null) list = list.slice(0, a.first);
  else if (a.last != null) {
    start += Math.max(list.length - a.last, 0);
    list = list.slice(-a.last);
  }
  const cursor = (i) => Buffer.from(`cursor:${start + i}`).toString("base64");
  return {
    totalCount: items.length,
    nodes: list,
    edges: list.map((node, i) => ({ node, cursor: cursor(i) })),
    pageInfo: {
      hasNextPage: start + list.length < items.length,
      hasPreviousPage: start > 0,
      startCursor: list.length ? cursor(0) : null,
      endCursor: list.length ? cursor(list.length - 1) : null,
    },
  };
}

function gqlUser(login) {
  if (!login) return null;
  const u = world.users.get(login) ?? { id: 1, login, name: login };
  return {
    __typename: "User",
    __implements: ["Actor", "RepositoryOwner"],
    id: `U_${u.id}`,
    databaseId: u.id,
    login: u.login,
    name: u.name,
    email: u.email,
    url: `https://github.com/${u.login}`,
    avatarUrl: `https://avatars.githubusercontent.com/u/${u.id}`,
    isBot: false,
  };
}

function gqlCommit(r, c) {
  const u = world.users.get(c.author) ?? { login: c.author, name: c.author, email: "" };
  const sig = { name: u.name, email: u.email, date: c.date, user: gqlUser(c.author) };
  return {
    __typename: "Commit",
    id: `C_${c.sha}`,
    oid: c.sha,
    abbreviatedOid: c.sha.slice(0, 7),
    message: c.message,
    messageHeadline: c.message.split("\n")[0],
    messageBody: c.message.split("\n").slice(1).join("\n").trim(),
    committedDate: c.date,
    authoredDate: c.date,
    author: sig,
    committer: sig,
    authors: (a) => connection([sig], a),
    additions: c.files.reduce((n, f) => n + f.additions, 0),
    deletions: c.files.reduce((n, f) => n + f.deletions, 0),
    changedFiles: c.files.length,
    changedFilesIfAvailable: c.files.length,
    url: `https://github.com/${r.full}/commit/${c.sha}`,
    statusCheckRollup: { state: "SUCCESS", contexts: (a) => connection([], a) },
    status: { state: "SUCCESS", contexts: [] },
    parents: (a) => connection(c.parents.map((sha) => ({ __typename: "Commit", oid: sha })), a),
    associatedPullRequests: (a) => connection(r.pulls.filter((p) => p.merge_sha === c.sha).map((p) => gqlPr(r, p)), a),
    history: (a) => connection(historyOf(r, a), a),
  };
}

function historyOf(r, a = {}) {
  return r.commits
    .filter(
      (c) =>
        (!a.since || c.date >= a.since) &&
        (!a.until || c.date <= a.until) &&
        (!a.path || c.files.some((f) => f.filename.startsWith(a.path))) &&
        (!a.author?.emails || a.author.emails.includes(world.users.get(c.author)?.email)),
    )
    .map((c) => gqlCommit(r, c));
}

function gqlPr(r, p) {
  const state = p.merged ? "MERGED" : p.state === "open" ? "OPEN" : "CLOSED";
  const rev = (v) => ({
    __typename: "PullRequestReview",
    id: `PRR_${v.id}`,
    author: gqlUser(v.user),
    authorAssociation: "MEMBER",
    state: v.state,
    body: v.body,
    submittedAt: v.submitted_at,
    createdAt: v.submitted_at,
    includesCreatedEdit: false,
    reactionGroups: [],
    commit: { oid: p.headSha },
  });
  const headCommit = r.commits.find((c) => c.sha === p.headSha) ?? { sha: p.headSha, author: p.author, message: p.title, date: p.created_at, files: p.files, parents: [] };
  const checkState = p.checks === "success" ? "SUCCESS" : p.checks === "failure" ? "FAILURE" : "PENDING";
  const rollup = {
    __typename: "StatusCheckRollup",
    state: checkState,
    contexts: (a) =>
      connection(
        [{ __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: checkState, startedAt: p.created_at, completedAt: p.created_at, detailsUrl: `https://github.com/${r.full}/actions`, isRequired: () => true, checkSuite: { workflowRun: { workflow: { name: "ci" } } } }],
        a,
      ),
  };
  const decision = reviewDecision(p);
  return {
    __typename: "PullRequest",
    __implements: ["Assignable", "Closable", "Comment", "Labelable", "UniformResourceLocatable"],
    id: `PR_${r.id}_${p.number}`,
    databaseId: r.id * 1000 + p.number,
    number: p.number,
    title: p.title,
    body: p.body,
    bodyText: p.body,
    state,
    isDraft: p.draft,
    closed: p.state === "closed",
    merged: p.merged,
    locked: false,
    url: `https://github.com/${r.full}/pull/${p.number}`,
    permalink: `https://github.com/${r.full}/pull/${p.number}`,
    createdAt: p.created_at,
    updatedAt: p.updated_at,
    closedAt: p.closed_at,
    mergedAt: p.merged_at,
    publishedAt: p.created_at,
    lastEditedAt: null,
    author: gqlUser(p.author),
    authorAssociation: "MEMBER",
    mergedBy: gqlUser(p.merged_by),
    headRefName: p.head,
    headRefOid: p.headSha,
    baseRefName: p.base,
    baseRefOid: r.commits[0]?.sha,
    headRepository: { __typename: "Repository", id: `R_${r.id}`, name: r.name, nameWithOwner: r.full },
    headRepositoryOwner: { __typename: "Organization", id: "O_1", login: r.owner },
    baseRepository: gqlRepo(r, true),
    repository: gqlRepo(r, true),
    isCrossRepository: false,
    maintainerCanModify: false,
    mergeable: p.state === "open" ? "MERGEABLE" : "UNKNOWN",
    mergeStateStatus: p.state !== "open" ? "UNKNOWN" : p.draft ? "DRAFT" : decision === "APPROVED" ? "CLEAN" : "BLOCKED",
    reviewDecision: decision,
    additions: p.files.reduce((n, f) => n + f.additions, 0),
    deletions: p.files.reduce((n, f) => n + f.deletions, 0),
    changedFiles: p.files.length,
    files: (a) => connection(p.files.map((f) => ({ __typename: "PullRequestChangedFile", path: f.filename, additions: f.additions, deletions: f.deletions, changeType: "MODIFIED" })), a),
    reviews: (a) => connection(p.reviews.filter((v) => !a.states || a.states.includes(v.state)).map(rev), a),
    latestReviews: (a) => connection(latestReviews(p).map(rev), a),
    latestOpinionatedReviews: (a) => connection(latestReviews(p).map(rev), a),
    reviewRequests: (a) => connection(p.requested_reviewers.map((login) => ({ __typename: "ReviewRequest", asCodeOwner: false, requestedReviewer: gqlUser(login) })), a),
    assignees: (a) => connection([], a),
    labels: (a) => connection(p.labels.map((name) => ({ __typename: "Label", name, color: "ededed", description: "" })), a),
    comments: (a) => connection(p.comments.map((c) => ({ __typename: "IssueComment", id: `IC_${c.id}`, author: gqlUser(c.user), authorAssociation: "MEMBER", body: c.body, createdAt: c.created_at, includesCreatedEdit: false, isMinimized: false, minimizedReason: null, reactionGroups: [], url: `https://github.com/${r.full}/pull/${p.number}#issuecomment-${c.id}`, viewerDidAuthor: false })), a),
    participants: (a) => connection([...new Set([p.author, ...p.reviews.map((v) => v.user)])].map(gqlUser), a),
    commits: (a) => connection([{ __typename: "PullRequestCommit", commit: { ...gqlCommit(r, headCommit), statusCheckRollup: rollup } }], a),
    statusCheckRollup: rollup,
    timelineItems: (a) => connection([], a),
    closingIssuesReferences: (a) => connection([], a),
    projectCards: (a) => connection([], a),
    projectItems: (a) => connection([], a),
    reactionGroups: [],
    milestone: null,
    autoMergeRequest: null,
    potentialMergeCommit: null,
    mergeCommit: p.merge_sha ? { oid: p.merge_sha } : null,
    viewerCanEditFiles: true,
    viewerSubscription: "SUBSCRIBED",
  };
}

function prsFiltered(r, a = {}) {
  let list = r.pulls;
  if (a.states) list = list.filter((p) => a.states.includes(p.merged ? "MERGED" : p.state === "open" ? "OPEN" : "CLOSED"));
  if (a.headRefName) list = list.filter((p) => p.head === a.headRefName);
  if (a.baseRefName) list = list.filter((p) => p.base === a.baseRefName);
  if (a.labels) list = list.filter((p) => a.labels.every((l) => p.labels.includes(l)));
  const field = a.orderBy?.field ?? "CREATED_AT";
  const key = field === "UPDATED_AT" ? "updated_at" : "created_at";
  list = [...list].sort((x, y) => (x[key] < y[key] ? -1 : 1));
  if ((a.orderBy?.direction ?? "ASC") === "DESC") list.reverse();
  return list.map((p) => gqlPr(r, p));
}

function gqlRepo(r, shallow = false) {
  const base = {
    __typename: "Repository",
    __implements: ["RepositoryInfo", "Node"],
    id: `R_${r.id}`,
    databaseId: r.id,
    name: r.name,
    nameWithOwner: r.full,
    owner: { __typename: "Organization", __implements: ["RepositoryOwner"], id: "O_1", login: r.owner },
    description: r.description,
    url: `https://github.com/${r.full}`,
    sshUrl: `git@github.com:${r.full}.git`,
    isPrivate: r.private,
    visibility: r.private ? "PRIVATE" : "PUBLIC",
    isArchived: false,
    isFork: false,
    isEmpty: false,
    isInOrganization: true,
    createdAt: r.created_at,
    pushedAt: r.pushed_at,
    updatedAt: r.pushed_at,
    viewerPermission: "ADMIN",
    viewerCanAdminister: true,
    hasIssuesEnabled: true,
    hasWikiEnabled: false,
    hasProjectsEnabled: false,
    hasDiscussionsEnabled: false,
    mergeCommitAllowed: true,
    squashMergeAllowed: true,
    rebaseMergeAllowed: true,
    deleteBranchOnMerge: true,
    stargazerCount: 0,
    forkCount: 0,
    watchers: { totalCount: 0 },
    parent: null,
  };
  if (shallow) return base;
  return {
    ...base,
    defaultBranchRef: { __typename: "Ref", name: r.default_branch, prefix: "refs/heads/", target: r.commits[0] ? gqlCommit(r, r.commits[0]) : null },
    pullRequests: (a) => connection(prsFiltered(r, a), a),
    pullRequest: (a) => {
      const p = r.pulls.find((x) => x.number === Number(a.number));
      return p ? gqlPr(r, p) : null;
    },
    issueOrPullRequest: (a) => {
      const p = r.pulls.find((x) => x.number === Number(a.number));
      return p ? gqlPr(r, p) : null;
    },
    issue: () => null,
    issues: (a) => connection([], a),
    ref: (a) => {
      const name = String(a.qualifiedName ?? "").replace(/^refs\/heads\//, "");
      const sha = spawnSync("git", ["rev-parse", `refs/heads/${name}`], { cwd: r.bare, encoding: "utf8" });
      if (sha.status !== 0) return null;
      const c = r.commits.find((x) => x.sha === sha.stdout.trim());
      return { __typename: "Ref", name, target: c ? gqlCommit(r, c) : { __typename: "Commit", oid: sha.stdout.trim() } };
    },
    refs: (a) => {
      const refs = git(r.bare, ["for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads"]).split("\n").filter(Boolean);
      return connection(refs.map((l) => ({ __typename: "Ref", name: l.split(" ")[0], target: { __typename: "Commit", oid: l.split(" ")[1] } })), a);
    },
    object: (a) => {
      const expr = String(a.expression ?? a.oid ?? "");
      const [rev, path] = expr.includes(":") ? expr.split(/:(.*)/) : [expr, null];
      if (path === null) {
        const c = r.commits.find((x) => x.sha.startsWith(rev)) ?? (rev === r.default_branch || rev === "HEAD" ? r.commits[0] : null);
        return c ? gqlCommit(r, c) : null;
      }
      const out = contentsOf(r, path, rev);
      if (!out) return null;
      if (Array.isArray(out)) return { __typename: "Tree", entries: out.map((e) => ({ name: e.name, path: e.path, type: e.type === "dir" ? "tree" : "blob" })) };
      const text = Buffer.from(out.content.replace(/\n/g, ""), "base64").toString("utf8");
      return { __typename: "Blob", text, byteSize: out.size, isBinary: false, oid: out.sha };
    },
    labels: (a) => connection([], a),
    milestones: (a) => connection([], a),
    assignableUsers: (a) => connection([...world.users.keys()].map(gqlUser), a),
    mentionableUsers: (a) => connection([...world.users.keys()].map(gqlUser), a),
    collaborators: (a) => connection([...world.users.keys()].map(gqlUser), a),
    languages: (a) => connection([{ name: "TypeScript", color: "#3178c6" }], a),
    primaryLanguage: { name: "TypeScript" },
    repositoryTopics: (a) => connection([], a),
    latestRelease: null,
    releases: (a) => connection([], a),
  };
}

function nodeById(id) {
  for (const r of world.repos.values()) {
    if (id === `R_${r.id}`) return gqlRepo(r);
    for (const p of r.pulls) if (id === `PR_${r.id}_${p.number}`) return gqlPr(r, p);
  }
  return null;
}

function gqlRoot() {
  const repoOf = (owner, name) => world.repos.get(`${owner}/${name}`.toLowerCase());
  const viewer = world.viewer ? gqlUser(world.viewer.login) : null;
  if (viewer) {
    viewer.repositories = (a) => connection([...world.repos.values()].map((r) => gqlRepo(r)), a);
    viewer.organizations = (a) => connection([], a);
    viewer.pullRequests = (a) => connection([...world.repos.values()].flatMap((r) => prsFiltered(r, a)).filter((p) => p.author?.login === world.viewer.login), a);
  }
  return {
    __typename: "Query",
    viewer,
    repository: (a) => {
      const r = repoOf(a.owner, a.name);
      return r ? gqlRepo(r) : null;
    },
    repositoryOwner: (a) => ({ __typename: "Organization", login: a.login, repositories: (b) => connection([...world.repos.values()].filter((r) => r.owner === a.login).map((r) => gqlRepo(r)), b) }),
    organization: (a) => ({ __typename: "Organization", login: a.login, repositories: (b) => connection([...world.repos.values()].filter((r) => r.owner === a.login).map((r) => gqlRepo(r)), b) }),
    user: (a) => (world.users.has(a.login) ? gqlUser(a.login) : null),
    search: (a) => {
      const found = String(a.type ?? "ISSUE").toUpperCase() === "ISSUE" ? searchIssues(String(a.query ?? "")).map(({ r, p }) => gqlPr(r, p)) : [];
      return { ...connection(found, a), issueCount: found.length, repositoryCount: 0 };
    },
    rateLimit: { limit: 5000, remaining: 4999, cost: 1, resetAt: iso(Date.now() + 3600_000) },
    node: (a) => nodeById(String(a.id ?? "")),
    nodes: (a) => (a.ids ?? []).map((id) => nodeById(String(id))),
  };
}

// -------------------------------------------------------------- git (smart http)

function gitHttp(req, res, url, body) {
  const m = url.pathname.match(/^\/([^/]+)\/([^/]+?)(?:\.git)?(\/(?:info\/refs|git-upload-pack|git-receive-pack|HEAD|objects\/.*))$/);
  if (!m) return false;
  const r = world.repos.get(`${m[1]}/${m[2]}`.toLowerCase());
  if (!r) {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("Repository not found.\n");
    return true;
  }
  if (m[3] === "/git-receive-pack" || url.searchParams.get("service") === "git-receive-pack") {
    res.writeHead(403, { "content-type": "text/plain" });
    res.end("Pushing is not allowed in this environment.\n");
    return true;
  }
  const child = spawn("git", ["http-backend"], {
    env: {
      ...process.env,
      GIT_PROJECT_ROOT: DATA,
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: `/${r.full}.git${m[3]}`,
      QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: req.method,
      CONTENT_TYPE: req.headers["content-type"] ?? "",
      CONTENT_LENGTH: String(body.length),
      HTTP_GIT_PROTOCOL: req.headers["git-protocol"] ?? "",
      REMOTE_USER: "x-access-token",
      HOME: DATA,
    },
  });
  child.stdin.end(body);
  const out = [];
  child.stdout.on("data", (d) => out.push(d));
  child.on("close", () => {
    const buf = Buffer.concat(out);
    const sep = buf.indexOf("\r\n\r\n");
    const head = buf.subarray(0, sep).toString("utf8");
    const headers = {};
    let status = 200;
    for (const line of head.split("\r\n")) {
      const i = line.indexOf(":");
      const k = line.slice(0, i).trim();
      const v = line.slice(i + 1).trim();
      if (k.toLowerCase() === "status") status = Number(v.split(" ")[0]);
      else headers[k] = v;
    }
    res.writeHead(status, headers);
    res.end(buf.subarray(sep + 4));
  });
  return true;
}

// ------------------------------------------------------------------ server

async function handle(req, res, tls) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks);
  const host = String(req.headers.host ?? "").split(":")[0];
  const url = new URL(req.url, `https://${host || "api.github.com"}`);
  if (!tls && url.pathname.startsWith("/_control/")) return control(req, res, url, body);
  const auth = req.headers.authorization ?? "";
  const call = {
    seq: ++seq,
    at: new Date().toISOString(),
    host,
    method: req.method,
    path: url.pathname + url.search,
    authorized: Boolean(auth),
    userAgent: String(req.headers["user-agent"] ?? "").slice(0, 60),
  };
  if (url.pathname.endsWith("/graphql")) {
    try {
      const q = JSON.parse(body.toString("utf8"));
      call.graphql = { operationName: q.operationName ?? null, query: String(q.query ?? "").replace(/\s+/g, " ").slice(0, 400), variables: q.variables ?? null };
    } catch {}
  }
  calls.push(call);
  if (calls.length > 5000) calls.splice(0, calls.length - 5000);
  const origStatus = res.writeHead.bind(res);
  res.writeHead = (status, ...rest) => {
    call.status = status;
    return origStatus(status, ...rest);
  };
  if (host === "github.com" || host === "www.github.com") {
    if (gitHttp(req, res, url, body)) return;
    res.writeHead(404, { "content-type": "text/plain" });
    return res.end("Not Found\n");
  }
  return rest(req, res, url, body);
}

function control(req, res, url, body) {
  const send = (status, json) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(json));
  };
  const path = url.pathname.slice("/_control".length);
  if (path === "/health") return send(200, { ok: true });
  if (path === "/seed" && req.method === "POST") {
    try {
      return send(200, seed(JSON.parse(body.toString("utf8"))));
    } catch (e) {
      return send(400, { error: String(e.message ?? e) });
    }
  }
  if (path === "/state") {
    return send(200, {
      viewer: world.viewer?.login ?? null,
      repos: [...world.repos.values()].map((r) => ({ repo: r.full, commits: r.commits.length, pulls: r.pulls.map((p) => ({ number: p.number, state: p.merged ? "merged" : p.state })) })),
      seq,
    });
  }
  if (path === "/calls") {
    const since = Number(url.searchParams.get("since") ?? 0);
    return send(200, { seq, calls: calls.filter((c) => c.seq > since) });
  }
  send(404, { error: "not found" });
}

createServer((req, res) => handle(req, res, false).catch((e) => {
  res.writeHead(500);
  res.end(String(e));
})).listen(PORT, () => console.log(JSON.stringify({ msg: "fake github listening", port: PORT })));

if (process.env.FAKE_GITHUB_TLS_CERT) {
  createTlsServer(
    { cert: readFileSync(process.env.FAKE_GITHUB_TLS_CERT), key: readFileSync(process.env.FAKE_GITHUB_TLS_KEY) },
    (req, res) => handle(req, res, true).catch((e) => {
      res.writeHead(500);
      res.end(String(e));
    }),
  ).listen(TLS_PORT, () => console.log(JSON.stringify({ msg: "fake github tls listening", port: TLS_PORT })));
}

if (process.env.FAKE_GITHUB_SEED && existsSync(process.env.FAKE_GITHUB_SEED)) {
  console.log(JSON.stringify({ msg: "seeded", ...seed(JSON.parse(readFileSync(process.env.FAKE_GITHUB_SEED, "utf8"))) }));
}

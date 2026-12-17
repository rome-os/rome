// Decides whether a pull request may merge without a person. The rules and
// their reasons: docs/authoring/prs.md#merging.
//
// Every rule resolves doubt toward holding the PR. A PR held by mistake costs
// its owner one review; a PR merged by mistake costs a revert.

import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Most lines a PR may add and still merge without its owner. */
export const MAX_ADDED_LINES = 400;

/**
 * Paths a person looks at before they merge, by the reason they are risky. A
 * changed file under any pattern holds the PR.
 */
export const RISKY_PATHS = {
  "a database schema or migration": [
    /(^|\/)drizzle\//,
    /\/db\/migrations\//,
    /\/db\/schema/,
    /(^|\/)schema\.ts$/,
    /(^|\/)drizzle[^/]*\.config\.ts$/,
  ],
  "a design or domain doc": [
    /^docs\/(adrs|architecture|concepts|design|domains|product|threats|ui)\//,
    /^DESIGN\.md$/,
  ],
  "a view a person sees": [
    /^(ios|android)\//,
    /^packages\/(ui|web|web-content|desktop-base-web|rome-node-ui|rome-node-web)\/.*\.(tsx|css|html|svg|png)$/,
    /^rome_apps\/[^/]+\/src\/web\//,
  ],
  "an app SDK or the API types": [
    /^packages\/(app-runtime-sdk|app-web-sdk|api-types)\//,
    /^protocols\//,
  ],
  "the gate's own files": [
    /^\.github\//,
    // What agents are told and allowed, including the rule on releasing a PR.
    /^\.(claude|codex|cursor)\//,
    /(^|\/)(AGENTS|CLAUDE)\.md$/,
    /^docs\/authoring\//,
    /^lint\//,
    /^infra\//,
    // What builds and runs the production image, and the root scripts and
    // dependencies every check runs through.
    /^(Dockerfile|(docker-)?compose[^/]*|sshd_config|Caddyfile|package\.json)$/,
    /^scripts\/docker\//,
    /^scripts\/merge-gate/,
    // CI runs the branch's copy of these to choose which tests run.
    /^scripts\/(ci-changed-areas|test-env)/,
    /(^|\/)CODEOWNERS$/,
  ],
};

/** Tests and stories under a view's tree change nothing a person sees. */
const NOT_A_VIEW = /\.(test|spec|stories)\.[a-z]+$|\/(__tests__|mock|e2e)\//;

/** Files whose added lines nobody reads, so they do not count toward the size. */
const UNCOUNTED = /(^|\/)pnpm-lock\.yaml$|\.snap$|\/meta\/[^/]+\.json$/;

/** The whole body of the review an owner posts to release a PR. */
const RELEASE = /^\s*human-approved\s*$/i;

/**
 * The heading the review bot opens a review with, such as
 * `## Code Review: ✅ APPROVE`. Only an emoji may stand before the verdict, so
 * `NOT APPROVE` is no verdict.
 */
const VERDICT_HEADING = /^## (.+?):\s+(?:[^\w\s]+\s+)?(APPROVE|REQUEST_CHANGES|COMMENT)\s*$/;

/** A review's first line with text. A heading quoted further down is not the review's own. */
function firstLine(body) {
  return (body ?? "").trim().split("\n", 1)[0];
}

/** The reasons a changed file list holds a PR, one per risky group it touches. */
export function riskyPathReasons(files) {
  // A rename out of a risky tree changes that tree as much as a rename into it.
  const paths = files.flatMap((f) => [f.filename, f.previous_filename].filter(Boolean));
  const reasons = [];
  for (const [group, patterns] of Object.entries(RISKY_PATHS)) {
    const hit = paths.find(
      (path) =>
        patterns.some((p) => p.test(path)) &&
        !(group === "a view a person sees" && NOT_A_VIEW.test(path)),
    );
    if (hit) reasons.push(`touches ${group}: \`${hit}\``);
  }
  return reasons;
}

/**
 * The latest verdict each writer holds per kind of review, read from the
 * heading the review bot writes. A review the bot replaced carries no heading,
 * so it drops out by itself.
 */
function latestVerdicts(reviews) {
  const latest = new Map();
  for (const r of reviews) {
    const heading = VERDICT_HEADING.exec(firstLine(r.body));
    if (!heading) continue;
    const key = `${r.user.login}\n${heading[1]}`;
    const previous = latest.get(key);
    if (previous && previous.submitted_at > r.submitted_at) continue;
    latest.set(key, {
      login: r.user.login,
      kind: heading[1],
      verdict: heading[2],
      commit: r.commit_id,
      submitted_at: r.submitted_at,
    });
  }
  return [...latest.values()];
}

/** The writers whose latest GitHub review, approve or request changes, asks for changes. */
function changeRequesters(reviews) {
  const latest = new Map();
  for (const r of reviews) {
    if (r.state !== "APPROVED" && r.state !== "CHANGES_REQUESTED") continue;
    const previous = latest.get(r.user.login);
    if (!previous || previous.submitted_at <= r.submitted_at) latest.set(r.user.login, r);
  }
  return [...latest.values()]
    .filter((r) => r.state === "CHANGES_REQUESTED")
    .map((r) => r.user.login);
}

/** Why the reviews do not yet let the PR merge, or an empty list when they do. */
export function reviewReasons({ author, headSha, reviews }) {
  const verdicts = latestVerdicts(reviews);
  const reasons = [
    ...verdicts
      .filter((v) => v.verdict !== "APPROVE")
      .map((v) => `has a ${v.kind} from ${v.login} that says ${v.verdict}`),
    ...changeRequesters(reviews).map((login) => `has changes requested by ${login}`),
  ];
  const independent = verdicts.some(
    (v) =>
      v.login !== author &&
      v.kind === "Code Review" &&
      v.verdict === "APPROVE" &&
      v.commit === headSha,
  );
  if (!independent) {
    reasons.push(
      "has no Code Review that approves the head commit from an account other than the author's",
    );
  }
  return reasons;
}

/**
 * Judges one PR. `merge` lets it merge by itself, `wait` holds it until the
 * reviews change, and `human` holds it until its owner releases it.
 *
 * `writers` holds the logins with write access to the repository. Only their
 * reviews count, and a dismissed review counts for nothing. The owner releases
 * a PR by posting a review whose body is `human-approved`. The owner is the
 * author, or any writer when the author cannot write. GitHub ties a review to
 * the commit it was posted on, so a release covers that commit alone and wins
 * over every reason there: the owner's decision is final.
 */
export function judge({ pr, files, reviews, writers }) {
  const author = pr.user.login;
  const counted = reviews.filter((r) => r.state !== "DISMISSED" && writers.has(r.user.login));
  const release = counted.find(
    (r) =>
      r.commit_id === pr.head.sha &&
      RELEASE.test(r.body ?? "") &&
      (r.user.login === author || !writers.has(author)),
  );
  if (release) {
    return { verdict: "merge", reasons: [`was released by ${release.user.login} for this commit`] };
  }

  const human = riskyPathReasons(files);
  const added = files
    .filter((f) => !UNCOUNTED.test(f.filename))
    .reduce((sum, f) => sum + f.additions, 0);
  if (added > MAX_ADDED_LINES) human.push(`adds ${added} lines, over ${MAX_ADDED_LINES}`);
  // GitHub lists at most 3,000 files, and an unlisted file may be a risky one.
  if (files.length !== pr.changed_files) human.push("changes more files than GitHub lists");
  if (!writers.has(author)) human.push("has an author without write access");
  if (pr.labels.some((l) => l.name === "needs-human")) human.push("carries `needs-human`");
  if (human.length > 0) return { verdict: "human", reasons: human };

  const wait = reviewReasons({ author, headSha: pr.head.sha, reviews: counted });
  if (pr.draft) wait.push("is a draft");
  if (wait.length > 0) return { verdict: "wait", reasons: wait };
  return { verdict: "merge", reasons: [] };
}

async function github(path, init = {}) {
  const response = await fetch(
    `https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}${path}`,
    {
      ...init,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      },
    },
  );
  if (!response.ok) {
    throw Object.assign(new Error(`${init.method ?? "GET"} ${path}: ${response.status}`), {
      status: response.status,
    });
  }
  return response.status === 204 ? null : response.json();
}

async function everyPage(path) {
  const items = [];
  for (let page = 1; ; page++) {
    const batch = await github(`${path}?per_page=100&page=${page}`);
    items.push(...batch);
    if (batch.length < 100) return items;
  }
}

/**
 * The logins among `logins` with write access. `lookup` resolves one login's
 * permission and rejects with `status: 404` for an account GitHub does not
 * know as a collaborator. Any other failure rejects the whole call: dropping
 * an account whose access is unknown would drop its request for changes too.
 */
export async function writersAmong(logins, lookup) {
  const checked = await Promise.all(
    [...new Set(logins)].map(async (login) => {
      const access = await lookup(login).catch((error) => {
        if (error.status === 404) return null;
        throw error;
      });
      return access?.permission === "admin" || access?.permission === "write" ? login : null;
    }),
  );
  return new Set(checked.filter(Boolean));
}

async function main() {
  const number = process.env.PR_NUMBER;
  const pr = await github(`/pulls/${number}`);
  // Only `main` requires this check. A PR retargeted to it is judged when
  // merge-gate-recheck.yml re-runs this run.
  if (pr.base.ref !== pr.base.repo.default_branch) {
    console.log("Not a pull request into the default branch, so the gate has no say.");
    return;
  }
  const [files, reviews] = await Promise.all([
    everyPage(`/pulls/${number}/files`),
    everyPage(`/pulls/${number}/reviews`),
  ]);
  const writers = await writersAmong(
    [pr.user.login, ...reviews.map((r) => r.user.login)],
    (login) => github(`/collaborators/${login}/permission`),
  );
  const { verdict, reasons } = judge({ pr, files, reviews, writers });

  const headline = {
    merge: "This pull request may merge once CI is green.",
    wait: "This pull request waits for its reviews. Its owner can release it with a review that says `human-approved`.",
    human:
      "This pull request waits for its owner. Post a review that says `human-approved` to release it. On a pull request from a fork, re-run this check afterwards.",
  }[verdict];
  const summary = [`### ${headline}`, ...reasons.map((r) => `- It ${r}.`)].join("\n");
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);

  if (verdict === "human" && !pr.labels.some((l) => l.name === "needs-human")) {
    // A fork's token cannot label. The red check still holds the PR.
    await github(`/issues/${number}/labels`, {
      method: "POST",
      body: JSON.stringify({ labels: ["needs-human"] }),
    }).catch((error) => console.log(`Could not add needs-human: ${error.message}`));
  }
  if (verdict !== "merge") process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();

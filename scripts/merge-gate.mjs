// Decides whether a pull request may merge without a person. The rules and
// their reasons: docs/authoring/prs.md#merging.
//
// Every rule resolves doubt toward holding the PR. A PR held by mistake costs
// its owner one label; a PR merged by mistake costs a revert.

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
    /^packages\/(ui|web|web-content|desktop-base-web|rome-node-ui|rome-node-web)\/.*\.(tsx|css|svg|png)$/,
  ],
  "an app SDK or the API types": [
    /^packages\/(app-runtime-sdk|app-web-sdk|api-types)\//,
    /^protocols\//,
  ],
  "the gate's own files": [
    /^\.github\//,
    /^\.claude\//,
    /^lint\//,
    /^infra\//,
    /^scripts\/merge-gate/,
    /(^|\/)CODEOWNERS$/,
  ],
};

/** Tests and stories under a view's tree change nothing a person sees. */
const NOT_A_VIEW = /\.(test|spec|stories)\.[a-z]+$|\/(__tests__|mock|e2e)\//;

/** Files whose added lines nobody reads, so they do not count toward the size. */
const UNCOUNTED = /(^|\/)pnpm-lock\.yaml$|\.snap$|\/meta\/[^/]+\.json$/;

/** Accounts whose word counts: people with write access to the repository. */
const MEMBERS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

const VERDICT_HEADING = /^## (.+?):\s+(?:\S+\s+)?(APPROVE|REQUEST_CHANGES|COMMENT)\s*$/m;

/** The reasons a changed file list holds a PR, one per risky group it touches. */
export function riskyPathReasons(files) {
  const reasons = [];
  for (const [group, patterns] of Object.entries(RISKY_PATHS)) {
    const hit = files.find(
      (f) =>
        patterns.some((p) => p.test(f.filename)) &&
        !(group === "a view a person sees" && NOT_A_VIEW.test(f.filename)),
    );
    if (hit) reasons.push(`touches ${group}: \`${hit.filename}\``);
  }
  return reasons;
}

/**
 * The latest verdict each member holds per kind of review, read from the
 * heading the review bot writes. A review the bot replaced carries no heading,
 * so it drops out by itself.
 */
function latestVerdicts(reviews) {
  const latest = new Map();
  for (const r of reviews) {
    const heading = VERDICT_HEADING.exec(r.body ?? "");
    if (!heading || !MEMBERS.has(r.author_association)) continue;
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

/** Why the reviews do not yet let the PR merge, or an empty list when they do. */
export function reviewReasons({ author, headSha, reviews }) {
  const verdicts = latestVerdicts(reviews);
  const reasons = verdicts
    .filter((v) => v.verdict !== "APPROVE")
    .map((v) => `${v.login}'s ${v.kind} says ${v.verdict}`);
  const independent = verdicts.some(
    (v) =>
      v.login !== author &&
      v.kind === "Code Review" &&
      v.verdict === "APPROVE" &&
      v.commit === headSha,
  );
  if (!independent) {
    reasons.push("no Code Review approves the head commit from an account other than the author's");
  }
  return reasons;
}

/**
 * Judges one PR. `merge` lets it merge by itself, `wait` holds it until the
 * reviews change, and `human` holds it until its owner adds `human-approved`.
 * `human-approved` wins over every reason: the owner's decision is final.
 */
export function judge({ pr, files, reviews }) {
  const labels = pr.labels.map((l) => l.name);
  if (labels.includes("human-approved")) {
    return { verdict: "merge", reasons: ["released by its owner with `human-approved`"] };
  }
  const human = riskyPathReasons(files);
  const added = files
    .filter((f) => !UNCOUNTED.test(f.filename))
    .reduce((sum, f) => sum + f.additions, 0);
  if (added > MAX_ADDED_LINES) human.push(`adds ${added} lines, over ${MAX_ADDED_LINES}`);
  if (!MEMBERS.has(pr.author_association)) human.push("its author is not a member");
  if (labels.includes("needs-human")) human.push("carries `needs-human`");
  if (human.length > 0) return { verdict: "human", reasons: human };

  const wait = reviewReasons({ author: pr.user.login, headSha: pr.head.sha, reviews });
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
  if (!response.ok) throw new Error(`${init.method ?? "GET"} ${path}: ${response.status}`);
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

async function main() {
  const number = process.env.PR_NUMBER;
  let pr = await github(`/pulls/${number}`);
  if (pr.base.ref !== pr.base.repo.default_branch) {
    console.log("Not a pull request into the default branch, so the gate has no say.");
    return;
  }
  // The owner approved the commits they saw, not the ones pushed since.
  if (
    process.env.EVENT_ACTION === "synchronize" &&
    pr.labels.some((l) => l.name === "human-approved")
  ) {
    await github(`/issues/${number}/labels/human-approved`, { method: "DELETE" });
    pr = await github(`/pulls/${number}`);
  }
  const [files, reviews] = await Promise.all([
    everyPage(`/pulls/${number}/files`),
    everyPage(`/pulls/${number}/reviews`),
  ]);
  const { verdict, reasons } = judge({ pr, files, reviews });

  const headline = {
    merge: "This pull request may merge once CI is green.",
    wait: "This pull request waits for its reviews. Its owner can release it with `human-approved`.",
    human: "This pull request waits for its owner. Add `human-approved` to release it.",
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

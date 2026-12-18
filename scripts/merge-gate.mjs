// Decides whether a pull request may merge without a person. The two states
// it judges and the events that change them: docs/authoring/prs.md#merging.
//
// Every rule resolves doubt toward holding the PR. A PR held by mistake costs
// its owner one review; a PR merged by mistake costs a revert.

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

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
    // Code that creates, drops or rewrites tables when the app starts.
    /\/db\/(migrate|database|[^/]*backfill)\.ts$/,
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
    // pnpm reads dependency overrides and which install scripts may run from
    // pnpm-workspace.yaml, and the registry from .npmrc.
    /^(Dockerfile|(docker-)?compose[^/]*|sshd_config|Caddyfile|package\.json|pnpm-workspace\.yaml|\.npmrc)$/,
    /^scripts\/docker\//,
    /^scripts\/merge-gate/,
    /^scripts\/check-pr-title\.sh$/,
    // CI runs the branch's copy of these to choose which tests run.
    /^scripts\/(ci-changed-areas|test-env)/,
    /(^|\/)CODEOWNERS$/,
  ],
};

/** Tests and stories under a view's tree change nothing a person sees. */
const NOT_A_VIEW = /\.(test|spec|stories)\.[a-z]+$|\/(__tests__|mock|e2e)\//;

/** Files whose added lines nobody reads, so they do not count toward the size. */
const UNCOUNTED = /(^|\/)pnpm-lock\.yaml$|\.snap$/;

/** The label of a PR that waits for its owner. */
export const HELD = "needs-human";

/** The label an owner adds to release their PR. */
export const RELEASED = "human-approved";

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

/** Why the gate holds a PR that nobody has released, or an empty list. */
function riskReasons({ pr, files, writers }) {
  const reasons = riskyPathReasons(files);
  const added = files
    .filter((f) => !UNCOUNTED.test(f.filename))
    .reduce((sum, f) => sum + f.additions, 0);
  if (added > MAX_ADDED_LINES) reasons.push(`adds ${added} lines, over ${MAX_ADDED_LINES}`);
  // GitHub lists at most 3,000 files, and an unlisted file may be a risky one.
  if (files.length !== pr.changed_files) reasons.push("changes more files than GitHub lists");
  if (!writers.has(pr.user.login)) reasons.push("has an author without write access");
  return reasons;
}

/**
 * Judges one PR by its two states. The owner's word belongs to the whole PR
 * and is read from its labels: `held` with `needs-human`, `released` with
 * `human-approved` alone, `ordinary` with neither. Whether the head commit
 * passed is read from the reviews of that commit.
 *
 * `merge` lets the PR merge by itself, `wait` holds it until the reviews of
 * its head commit change, and `human` holds it until its owner releases it.
 * `hold` is true when an `ordinary` PR turns out risky, so the caller marks
 * it `held`.
 *
 * `writers` holds the logins with write access. Only their reviews count, and
 * a dismissed review counts for nothing. `releasedBy` is the login whose
 * `human-approved` stands. It releases the PR only when it is the owner: the author,
 * or any writer when the author cannot write. A release covers every later
 * push, and never replaces the review of the head commit.
 */
export function judge({ pr, files, reviews, writers, releasedBy }) {
  const author = pr.user.login;
  const labels = new Set(pr.labels.map((l) => l.name));
  if (labels.has(HELD)) {
    return { verdict: "human", hold: false, reasons: [`carries \`${HELD}\``] };
  }
  const byOwner = writers.has(author) ? releasedBy === author : writers.has(releasedBy);
  if (!(labels.has(RELEASED) && byOwner)) {
    const risks = riskReasons({ pr, files, writers });
    if (risks.length > 0) {
      if (labels.has(RELEASED))
        risks.push(
          `carries a \`${RELEASED}\` that is not its owner's or is older than its last hold`,
        );
      return { verdict: "human", hold: true, reasons: risks };
    }
  }

  const counted = reviews.filter((r) => r.state !== "DISMISSED" && writers.has(r.user.login));
  const wait = reviewReasons({ author, headSha: pr.head.sha, reviews: counted });
  if (pr.draft) wait.push("is a draft");
  if (wait.length > 0) return { verdict: "wait", hold: false, reasons: wait };
  return { verdict: "merge", hold: false, reasons: [] };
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

/**
 * The login whose `human-approved` stands, from a PR's issue events, oldest
 * first. A release stands only when it is newer than the last hold: taking
 * `needs-human` off a PR that was held again does not bring an old release back.
 */
export function standingRelease(events) {
  const added = (label) => events.findLast((e) => e.event === "labeled" && e.label?.name === label);
  const release = added(RELEASED);
  const hold = added(HELD);
  if (!release || (hold && events.indexOf(hold) > events.indexOf(release))) return undefined;
  return release.actor?.login;
}

/**
 * A push, an edit or a hold can arrive while the gate reads CI results.
 * The old verdict must not open the gate while the next run waits.
 */
export function sameRevision(before, after) {
  const has = (pr, name) => pr.labels.some((label) => label.name === name);
  return (
    before.draft === after.draft &&
    has(before, HELD) === has(after, HELD) &&
    has(before, RELEASED) === has(after, RELEASED) &&
    before.head.sha === after.head.sha &&
    before.base.ref === after.base.ref &&
    before.title === after.title
  );
}

export function validTitle(title) {
  const validator = fileURLToPath(new URL("./check-pr-title.sh", import.meta.url));
  if (!existsSync(validator)) {
    throw new Error("This run predates the title validator. Push a commit or reopen the PR.");
  }
  return (
    spawnSync("bash", [validator, title], { stdio: "ignore", env: { PATH: process.env.PATH } })
      .status === 0
  );
}

// Older workflow runs also load this script from main when they run again.
export function inTrial(pr) {
  return pr.user.login.toLowerCase() === "zhangfand" && pr.head.repo?.full_name === "rome-os/rome";
}

// A head can belong to several PRs. Reopening a PR can also give the same
// head another run. Only the latest run for this PR can satisfy the gate.
function matchesHead(run, pr) {
  return (
    run.event === "pull_request" &&
    run.head_sha === pr.head.sha &&
    run.pull_requests.some((link) => link.number === pr.number && link.base.ref === "main")
  );
}

export function passedForHead(runs, pr) {
  const latest = runs
    .filter((run) => matchesHead(run, pr))
    .sort((a, b) => b.run_number - a.run_number)[0];
  return (
    latest?.pull_requests.length === 1 &&
    latest.status === "completed" &&
    latest.conclusion === "success"
  );
}

function changesBase(event) {
  return ["base_ref_changed", "automatic_base_change_succeeded"].includes(event.event);
}

export function pendingForHead(runs, pr, events = []) {
  // GitHub rewrites old run links to show the current base. Keep the names
  // of checks that ran, but accept only results newer than the retarget.
  const change = events.findLast(changesBase);
  const required = new Set(["ci.yml", "pr-title.yml"]);
  const workflows = new Map();
  for (const run of runs) {
    if (!matchesHead(run, pr)) continue;
    const path = run.path.replace(/^\.github\/workflows\//, "");
    const name = path.replace(/@(?:refs\/heads\/)?main$/, "");
    if (name === "merge-gate.yml" || name === "merge-gate-recheck.yml") continue;
    required.delete(name);
    // Run numbers are comparable only within one workflow.
    const key = JSON.stringify([run.workflow_id, name]);
    if (!workflows.has(key)) workflows.set(key, { name, runs: [] });
    workflows.get(key).runs.push(run);
  }
  const pending = [...required];
  for (const { name, runs: group } of workflows.values()) {
    const candidates = change
      ? group.filter((run) => Date.parse(run.created_at) > Date.parse(change.created_at))
      : group;
    if (!passedForHead(candidates, pr)) pending.push(name);
  }
  return pending;
}

// workflow_run uses the names on main, even when a PR changes the listener.
export const recheckedWorkflows = [
  "CI",
  "PR title",
  "Rome Node package",
  "Host helper",
  "Desktop native helper",
  "Android CI",
  "iOS CI",
];
export async function pendingChecks(pr, read = github, events = [], wait = null) {
  const runs = [];
  const ids = new Set();
  let expected;
  // GitHub caps a filtered workflow search at 1,000 results.
  for (let page = 1; page <= 10; page++) {
    const { workflow_runs, total_count } = await read(
      `/actions/runs?event=pull_request&head_sha=${pr.head.sha}&per_page=100&page=${page}`,
    );
    expected ??= total_count;
    for (const run of workflow_runs) ids.add(run.id);
    runs.push(...workflow_runs);
    if (
      total_count !== expected ||
      ids.size !== runs.length ||
      ids.has(undefined) ||
      ids.has(null)
    ) {
      return ["stable workflow history (rerun the gate)"];
    }
    if (runs.length === total_count) {
      const pending = pendingForHead(runs, pr, events);
      if (
        wait &&
        runs.some(
          (run) =>
            matchesHead(run, pr) &&
            run.status !== "completed" &&
            !recheckedWorkflows.includes(run.name) &&
            pending.includes(
              run.path
                .replace(/^\.github\/workflows\//, "")
                .replace(/@(?:refs\/heads\/)?main$/, ""),
            ),
        ) &&
        (await wait())
      ) {
        return pendingChecks(pr, read, events, wait);
      }
      return pending;
    }
    if (workflow_runs.length < 100) break;
  }
  return ["complete workflow history (push a new commit)"];
}

// Refresh permissions and the verdict after CI, then check for CI restarts.
// The final read compares review records without another round of permission
// lookups. GitHub cannot read both services in one transaction.
export async function judgeAfterChecks(readVerdict, readPending, readSnapshot) {
  const first = await readVerdict();
  if (first.verdict !== "merge") return { ...first, pending: [] };
  const pending = await readPending(first.events);
  if (pending.length) return { ...first, pending };
  const current = await readVerdict();
  if (current.verdict !== "merge") return { ...current, pending: [] };
  const latest = await readPending(current.events);
  if (latest.length) return { ...current, pending: latest };
  if (
    !isDeepStrictEqual({ reviews: current.reviews, events: current.events }, await readSnapshot())
  ) {
    return {
      verdict: "wait",
      hold: false,
      reasons: ["changed during the CI check"],
      pending: [],
    };
  }
  return { ...current, pending: [] };
}

async function main() {
  const number = process.env.PR_NUMBER;
  // Every base is judged alike. Only `main` requires the check, and a PR
  // retargeted to `main` must not carry a green it got for free.
  const pr = await github(`/pulls/${number}`);
  if (!inTrial(pr)) {
    console.log("Skipping the merge gate for a PR outside the trial.");
    return;
  }
  // A re-run keeps the commit of its first run, and its result lands on that
  // commit. A newer head has a run of its own.
  if (pr.head.sha !== process.env.HEAD_SHA) {
    console.log(`This run is for ${process.env.HEAD_SHA}, and the head is now ${pr.head.sha}.`);
    process.exitCode = 1;
    return;
  }
  const files = await everyPage(`/pulls/${number}/files`);
  const readSnapshot = async () => {
    const [reviews, events] = await Promise.all([
      everyPage(`/pulls/${number}/reviews`),
      everyPage(`/issues/${number}/events`),
    ]);
    return {
      reviews,
      events: events.filter(
        (e) => changesBase(e) || e.label?.name === HELD || e.label?.name === RELEASED,
      ),
    };
  };
  const readVerdict = async () => {
    const { reviews, events } = await readSnapshot();
    const releasedBy = standingRelease(events);
    const writers = await writersAmong(
      [pr.user.login, ...reviews.map((r) => r.user.login), ...(releasedBy ? [releasedBy] : [])],
      (login) => github(`/collaborators/${login}/permission`),
    );
    return { ...judge({ pr, files, reviews, writers, releasedBy }), reviews, events };
  };
  const deadline = Date.now() + 30 * 60_000;
  const waitForUnlisted = async () => {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 30_000));
    return true;
  };
  const { verdict, hold, reasons, pending } = await judgeAfterChecks(
    readVerdict,
    (events) => pendingChecks(pr, github, events, waitForUnlisted),
    readSnapshot,
  );
  // The files and reviews were read after the PR. A push or a new base in
  // between would mix two revisions into one judgement.
  if (!sameRevision(pr, await github(`/pulls/${number}`))) {
    console.log("The pull request changed while it was judged. Its newer state has its own run.");
    process.exitCode = 1;
    return;
  }
  if (verdict === "merge" && !validTitle(pr.title)) {
    console.log("The current title did not pass the title check from main.");
    process.exitCode = 1;
    return;
  }
  if (pending.length) {
    console.log(
      `Waiting for successful runs of ${pending.join(", ")} on this PR and head. If retargeting to main left CI missing, push a commit or close and reopen the PR.`,
    );
    process.exitCode = 1;
    return;
  }

  const headline = {
    merge: "The review and merge checks passed.",
    wait: "This pull request waits for the review of its head commit.",
    human: `This pull request waits for its owner. To release it, the owner adds \`${RELEASED}\` and removes \`${HELD}\`.`,
  }[verdict];
  const summary = [`### ${headline}`, ...reasons.map((r) => `- It ${r}.`)].join("\n");
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);

  if (hold) {
    // A fork's token cannot label. The red check still holds the PR.
    await github(`/issues/${number}/labels`, {
      method: "POST",
      body: JSON.stringify({ labels: [HELD] }),
    }).catch((error) => console.log(`Could not add ${HELD}: ${error.message}`));
  }
  if (verdict !== "merge") process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();

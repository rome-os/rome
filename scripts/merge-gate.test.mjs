import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import {
  inTrial,
  judge,
  judgeAfterChecks,
  passedForHead,
  pendingForHead,
  pendingChecks,
  recheckedWorkflows,
  MAX_ADDED_LINES,
  riskyPathReasons,
  sameRevision,
  validTitle,
  standingRelease,
  writersAmong,
} from "./merge-gate.mjs";

const HEAD = "abc123";
const WRITERS = new Set(["author", "reviewer"]);

function file(filename, additions = 10, previous_filename) {
  return { filename, additions, previous_filename };
}

function review(
  login,
  body,
  { commit = HEAD, at = "2026-01-01T00:00:00Z", state = "COMMENTED" } = {},
) {
  return { user: { login }, body, commit_id: commit, submitted_at: at, state };
}

function verdict(login, heading, options) {
  return review(login, `## ${heading}\n\nSummary.`, options);
}

function pr({ labels = [], author = "author", draft = false, changedFiles } = {}) {
  return {
    user: { login: author },
    draft,
    head: { sha: HEAD, repo: { full_name: "rome-os/rome" } },
    labels: labels.map((name) => ({ name })),
    changed_files: changedFiles,
  };
}

const ORDINARY = [file("packages/core/src/chats/list.ts")];
const APPROVED = [verdict("reviewer", "Code Review: ✅ APPROVE")];

const RISKY = [file("docs/design/connections.md")];

function judged({ files = ORDINARY, reviews = APPROVED, releasedBy, ...prFields } = {}) {
  return judge({
    pr: pr({ changedFiles: files.length, ...prFields }),
    files,
    reviews,
    writers: WRITERS,
    releasedBy,
  });
}

function verdictOf(options) {
  return judged(options).verdict;
}

test("an ordinary change another account approved merges by itself", () => {
  assert.equal(verdictOf(), "merge");
});

test("each risky group holds the PR for its owner", () => {
  for (const path of [
    "packages/core/drizzle/system/0071_add_table.sql",
    "rome_apps/dream/src/db/schema.ts",
    "docs/design/connections.md",
    "packages/web/src/components/chat/Composer.tsx",
    "rome_apps/connector/src/web/login-card.tsx",
    "ios/Rome/Views/ChatView.swift",
    "packages/app-runtime-sdk/src/index.ts",
    ".github/workflows/merge-gate.yml",
    "scripts/merge-gate.mjs",
    "scripts/check-pr-title.sh",
    "packages/web/AGENTS.md",
    "docs/authoring/prs.md",
    "Dockerfile",
    "package.json",
    "pnpm-workspace.yaml",
    ".npmrc",
    "packages/desktop/src/main/db/database.ts",
    "packages/core/src/db/chats-backfill.ts",
    "packages/core/src/db/migrate.ts",
    "packages/web/index.html",
  ]) {
    assert.equal(verdictOf({ files: [file(path)] }), "human", path);
  }
});

test("a file renamed out of a risky tree still holds the PR", () => {
  const files = [file("scripts/old-ci.yml", 0, ".github/workflows/ci.yml")];
  assert.equal(verdictOf({ files }), "human");
});

test("a test or story beside a view is not a view", () => {
  assert.deepEqual(riskyPathReasons([file("packages/web/src/chat/Composer.test.tsx")]), []);
  assert.deepEqual(riskyPathReasons([file("packages/ui/src/Button.stories.tsx")]), []);
});

test("a PR over the size limit waits for its owner, and lockfile lines do not count", () => {
  const big = [file("packages/core/src/a.ts", MAX_ADDED_LINES + 1)];
  assert.equal(verdictOf({ files: big }), "human");
  const locked = [file("packages/core/src/a.ts", MAX_ADDED_LINES), file("pnpm-lock.yaml", 5000)];
  assert.equal(verdictOf({ files: locked }), "merge");
  const metadata = [file("packages/core/src/meta/config.json", MAX_ADDED_LINES + 1)];
  assert.equal(verdictOf({ files: metadata }), "human");
});

test("a file list GitHub cut short holds the PR", () => {
  assert.equal(verdictOf({ changedFiles: 3001 }), "human");
});

test("the author's own account cannot approve its PR", () => {
  assert.equal(verdictOf({ reviews: [verdict("author", "Code Review: ✅ APPROVE")] }), "wait");
});

test("an account without write access can neither approve nor release", () => {
  assert.equal(verdictOf({ reviews: [verdict("stranger", "Code Review: ✅ APPROVE")] }), "wait");
  const released = { files: RISKY, labels: ["human-approved"], releasedBy: "stranger" };
  assert.equal(verdictOf(released), "human");
  assert.equal(verdictOf({ ...released, author: "stranger" }), "human");
});

test("an approval of an earlier commit does not cover the head commit", () => {
  const reviews = [verdict("reviewer", "Code Review: ✅ APPROVE", { commit: "old" })];
  assert.equal(verdictOf({ reviews }), "wait");
});

test("a dismissed approval counts for nothing", () => {
  const reviews = [verdict("reviewer", "Code Review: ✅ APPROVE", { state: "DISMISSED" })];
  assert.equal(verdictOf({ reviews }), "wait");
});

test("any reviewer's latest verdict short of APPROVE holds the PR", () => {
  assert.equal(
    verdictOf({ reviews: [...APPROVED, verdict("author", "Code Review: 💬 COMMENT")] }),
    "wait",
  );
  const design = verdict("reviewer", "Design & Alternatives review: 🛑 REQUEST_CHANGES", {
    commit: "old",
  });
  assert.equal(verdictOf({ reviews: [...APPROVED, design] }), "wait");
});

test("a later verdict replaces the same reviewer's earlier one", () => {
  const reviews = [
    verdict("reviewer", "Code Review: 🛑 REQUEST_CHANGES", { at: "2026-01-01T00:00:00Z" }),
    verdict("reviewer", "Code Review: ✅ APPROVE", { at: "2026-01-01T01:00:00Z" }),
  ];
  assert.equal(verdictOf({ reviews }), "merge");
});

test("changes a person requested hold the PR until they approve", () => {
  const requested = review("author", "Please fix.", { state: "CHANGES_REQUESTED", commit: "old" });
  assert.equal(verdictOf({ reviews: [...APPROVED, requested] }), "wait");
  const approved = review("author", "", { state: "APPROVED", at: "2026-01-02T00:00:00Z" });
  assert.equal(verdictOf({ reviews: [...APPROVED, requested, approved] }), "merge");
});

test("an ordinary PR that turns out risky is to be marked held", () => {
  assert.deepEqual(
    { verdict: judged({ files: RISKY }).verdict, hold: judged({ files: RISKY }).hold },
    { verdict: "human", hold: true },
  );
  assert.equal(judged().hold, false);
});

test("needs-human holds an otherwise ordinary PR", () => {
  assert.equal(verdictOf({ labels: ["needs-human"] }), "human");
});

test("a held PR stays held with both labels", () => {
  const both = { labels: ["needs-human", "human-approved"], releasedBy: "author" };
  assert.equal(verdictOf({ files: RISKY, ...both }), "human");
});

test("the owner's release lets a risky PR merge once its head commit is approved", () => {
  const released = { files: RISKY, labels: ["human-approved"], releasedBy: "author" };
  assert.equal(verdictOf(released), "merge");
});

test("a release covers what is pushed after it, and never replaces the review", () => {
  const released = { labels: ["human-approved"], releasedBy: "author" };
  // The push after the release adds a migration and has no review yet.
  const pushed = [...RISKY, file("packages/core/drizzle/system/0071_add_table.sql", 900)];
  const stale = [verdict("reviewer", "Code Review: ✅ APPROVE", { commit: "old" })];
  assert.deepEqual(judged({ files: pushed, reviews: stale, ...released }), {
    verdict: "wait",
    hold: false,
    reasons: [
      "has no Code Review that approves the head commit from an account other than the author's",
    ],
  });
  assert.equal(verdictOf({ files: pushed, ...released }), "merge");
});

test("a PR whose author cannot write waits for a person", () => {
  assert.equal(verdictOf({ author: "stranger" }), "human");
});

test("a draft does not merge", () => {
  assert.equal(verdictOf({ draft: true }), "wait");
});

test("another writer cannot release a writer's PR, and any writer releases an outsider's", () => {
  const released = { files: RISKY, labels: ["human-approved"], releasedBy: "reviewer" };
  assert.equal(verdictOf(released), "human");
  const outsider = [verdict("author", "Code Review: ✅ APPROVE")];
  assert.equal(verdictOf({ ...released, author: "stranger", reviews: outsider }), "merge");
});

test("a release stands only while it is newer than the last hold", () => {
  const event = (kind, login, name) => ({ event: kind, label: { name }, actor: { login } });
  const released = [
    event("labeled", "github-actions[bot]", "needs-human"),
    event("labeled", "author", "human-approved"),
    event("unlabeled", "author", "needs-human"),
  ];
  assert.equal(standingRelease(released), "author");
  // Another member holds the PR again, and someone takes the hold off.
  const heldAgain = [
    ...released,
    event("labeled", "reviewer", "needs-human"),
    event("unlabeled", "stranger", "needs-human"),
  ];
  assert.equal(standingRelease(heldAgain), undefined);
  const releasedAgain = [
    ...heldAgain,
    event("unlabeled", "author", "human-approved"),
    event("labeled", "author", "human-approved"),
  ];
  assert.equal(standingRelease(releasedAgain), "author");
  assert.equal(standingRelease([]), undefined);
});

test("a release that no longer stands leaves a risky PR held", () => {
  const stale = { files: RISKY, labels: ["human-approved"], releasedBy: undefined };
  assert.deepEqual(
    { verdict: judged(stale).verdict, hold: judged(stale).hold },
    { verdict: "human", hold: true },
  );
});

test("the gate and recheck follow the PR author throughout the trial", () => {
  assert.equal(inTrial(pr({ author: "zhangfand" })), true);
  assert.equal(inTrial(pr({ author: "ZhangFand" })), true);
  assert.equal(inTrial(pr({ author: "teammate" })), false);

  const fork = pr({ author: "zhangfand" });
  fork.head.repo.full_name = "zhangfand/rome";
  assert.equal(inTrial(fork), false);

  for (const name of ["merge-gate.yml", "merge-gate-recheck.yml"]) {
    const workflow = readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8");
    assert.match(
      workflow,
      /if:\s*(?:>-\s*)?github\.event\.pull_request\.user\.login == 'zhangfand'/,
    );
  }
});

test("completion rechecks each linked PR with its own concurrency key", () => {
  const workflow = readFileSync(
    new URL("../.github/workflows/merge-gate-recheck.yml", import.meta.url),
    "utf8",
  );
  assert.match(workflow, /workflow_run\.pull_requests\.\*\.number/);
  assert.match(workflow, /merge-gate-recheck-.*matrix\.pr/);
  assert.match(workflow, /PR_NUMBER:.*matrix\.pr/);
  assert.match(workflow, /fromJSON\(needs\.eligible\.outputs\.prs\)/);
  assert.match(workflow, /eligible:[^]*?permissions:\s+pull-requests: read/);
});

test("the recheck finds ruleset runs through the repository run list", () => {
  const read = (name) =>
    readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8");
  // Unquoted, YAML reads ` #` as the start of a comment and drops the number.
  assert.match(
    read("merge-gate.yml"),
    /^run-name: "Merge gate #\$\{\{ github\.event\.pull_request\.number \}\}"$/m,
  );
  assert.match(read("merge-gate.yml"), /group: .*github\.event\.pull_request\.head\.sha/);
  const recheck = read("merge-gate-recheck.yml");
  assert.match(recheck, /still_current\(\)[^]*?pulls\/\$PR_NUMBER/);
  assert.ok(recheck.lastIndexOf("still_current ||") > recheck.lastIndexOf("status=$(gh api"));
  assert.ok(recheck.lastIndexOf("still_current ||") < recheck.indexOf("runs/$run_id/rerun"));
  assert.match(recheck, /actions\/runs\?event=pull_request/);
  assert.match(recheck, /actions\/runs\/\$run_id\/rerun/);
  assert.doesNotMatch(recheck, /actions\/workflows\/merge-gate/);
  const script = recheck.split("        run: |\n").at(-1);
  const run = {
    event: "pull_request",
    path: ".github/workflows/merge-gate.yml",
    repository: { id: 1343438200 },
    head_repository: { id: 1343438200 },
    head_sha: HEAD,
    pull_requests: [{ number: 8 }],
    display_title: "Merge gate #8",
    workflow_id: 457616143,
    run_number: 1,
    id: 1,
  };
  const rule = { ...run, workflow_id: 999999999, id: 2 };
  const invoke = (
    runs,
    kind = "ruleset",
    ordinary = "queued",
    live = HEAD,
    active = false,
    base = "main",
  ) =>
    execFileSync(
      "bash",
      [
        "-e",
        "-c",
        `
    temp=$(mktemp -d)
    marker="$temp/status"
    trap 'rm -f "$marker"; rmdir "$temp"' EXIT
    gh() {
      case "$*" in
        *pulls/8) echo '{"base":{"ref":"'"$BASE"'"},"user":{"login":"zhangfand"},"head":{"repo":{"full_name":"rome-os/rome"},"sha":"'"$LIVE"'"},"state":"open"}' ;;
        *rules/branches/main*) echo "$RULES" ;;
        *--paginate*) [[ -n "$RUNS" ]] || return 1; echo "$RUNS" ;;
        *runs/1/cancel) echo cancel; touch "$marker" ;;
        *runs/1/rerun) echo ordinary ;;
        *runs/3/rerun) echo ruleset ;;
        *runs/1\\ --jq*) if [[ -f "$marker" ]]; then echo completed; else echo "$ORDINARY"; fi ;;
        *runs/3\\ --jq*) echo completed ;;
        *) exit 1 ;;
      esac
    }
    sleep() { [[ "$1" == 2 || -f "$marker" ]] || exit 5; }
    ${script}
    `,
      ],
      {
        encoding: "utf8",
        timeout: 5000,
        env: {
          PATH: process.env.PATH,
          GH_REPO: "rome-os/rome",
          PR_NUMBER: "8",
          HEAD_SHA: HEAD,
          LIVE: live,
          BASE: base,
          INVALIDATE: "true",
          ORDINARY: ordinary,
          GATE_KIND: kind,
          RULES: JSON.stringify(
            active
              ? [
                  {
                    type: "workflows",
                    parameters: {
                      workflows: [
                        {
                          repository_id: 1343438200,
                          path: ".github/workflows/merge-gate.yml",
                          ref: "refs/heads/main",
                        },
                      ],
                    },
                  },
                ]
              : [],
          ),
          RUNS: runs ? JSON.stringify({ workflow_runs: runs }) : "",
        },
      },
    );
  const linked = [
    run,
    rule,
    { ...rule, id: 3, run_number: 2 },
    { ...rule, id: 4, run_number: 3, pull_requests: [{ number: 9 }] },
    {
      ...rule,
      id: 5,
      run_number: 4,
      display_title: "Merge gate #9",
      pull_requests: [{ number: 8 }, { number: 9 }],
    },
  ];
  assert.equal(invoke(linked).trim(), "ruleset");
  assert.equal(invoke(linked, "ruleset", "queued", "new").trim(), "");
  assert.equal(invoke(linked).trim(), "ruleset");
  for (const suffix of ["@experimental.yml", "@refs/heads/other", "@main.yml"]) {
    assert.match(
      invoke([{ ...rule, id: 3, path: rule.path + suffix }]),
      /::warning::No ruleset gate/,
    );
  }
  for (const suffix of ["@main", "@refs/heads/main"]) {
    assert.equal(invoke([{ ...rule, id: 3, path: rule.path + suffix }]).trim(), "ruleset");
  }
  assert.match(invoke([run]), /::warning::No ruleset gate for PR #8 at abc123/);
  assert.throws(() => invoke([run], "ruleset", "queued", HEAD, true));
  assert.equal(invoke([run], "ordinary", "in_progress").trim(), "cancel\nordinary");
  assert.equal(invoke([run], "ruleset", "queued", HEAD, true, "stack").trim(), "");
  assert.equal(invoke([run], "ordinary", "completed").trim(), "ordinary");
  assert.equal(invoke(linked, "ordinary", "completed").trim(), "ordinary");
  assert.match(recheck, /group: >-[^]*?matrix\.gate/);
  assert.throws(() => invoke(null));
  assert.match(recheck, /github\.event\.changes\.title/);
  assert.doesNotMatch(recheck, /workflow_run.name == 'PR title'/);
});

test("CI and title results belong to the latest run for this PR and head", () => {
  const pull = { number: 8, head: { sha: HEAD } };
  const green = {
    event: "pull_request",
    head_sha: HEAD,
    run_number: 4,
    pull_requests: [{ number: 8, base: { ref: "main" } }],
    status: "completed",
    conclusion: "success",
  };
  assert.equal(passedForHead([green], pull), true);
  assert.equal(passedForHead([], pull), false);
  for (const change of [
    { event: "push" },
    { head_sha: "old" },
    { pull_requests: [] },
    { pull_requests: [{ number: 7, base: { ref: "main" } }] },
    { pull_requests: [{ number: 8, base: { ref: "stack" } }] },
  ])
    assert.equal(passedForHead([{ ...green, ...change }], pull), false);
  for (const change of [
    { status: "queued" },
    { status: "in_progress" },
    { conclusion: "failure" },
    { conclusion: "cancelled" },
    { conclusion: "skipped" },
  ]) {
    const newer = { ...green, run_number: 5, ...change };
    assert.equal(passedForHead([green, newer], pull), false);
    assert.equal(passedForHead([newer, green], pull), false);
  }
});

test("stable approvals and green CI allow a merge", async () => {
  const result = await judgeAfterChecks(
    async () => ({ ...judged({}), reviews: APPROVED }),
    async () => [],
    async () => ({ reviews: structuredClone(APPROVED), events: undefined }),
  );
  assert.equal(result.verdict, "merge");
  assert.deepEqual(result.pending, []);
});

test("a CI restart during either review refresh holds the PR", async () => {
  for (const restartAt of [1, 2]) {
    let reads = 0;
    const result = await judgeAfterChecks(
      async () => {
        reads++;
        return judged({});
      },
      async () => (reads >= restartAt ? ["ci.yml"] : []),
    );
    assert.deepEqual(result.pending, ["ci.yml"]);
  }
});

test("a dismissal during the last CI request invalidates the review snapshot", async () => {
  let reads = 0;
  let current = APPROVED;
  const result = await judgeAfterChecks(
    async () => ({ ...judged({ reviews: current }), reviews: current }),
    async () => {
      if (++reads === 2) current = [];
      return [];
    },
    async () => ({ reviews: current, events: undefined }),
  );
  assert.equal(result.verdict, "wait");
});

test("wait for path-filtered workflows only when they ran for this PR", () => {
  const pull = { number: 2, head: { sha: HEAD } };
  const run = (name) => ({
    event: "pull_request",
    head_sha: HEAD,
    run_number: 4,
    pull_requests: [{ number: 2, base: { ref: "main" } }],
    path: ".github/workflows/" + name,
    status: "completed",
    conclusion: "success",
  });
  const base = [run("ci.yml"), run("pr-title.yml")];
  assert.deepEqual(pendingForHead(base, pull), []);
  const collision = {
    ...run("ci.yml@experimental.yml"),
    workflow_id: 123,
    run_number: 1,
    conclusion: "failure",
  };
  assert.deepEqual(pendingForHead([...base, collision], pull), ["ci.yml@experimental.yml"]);
  assert.deepEqual(pendingForHead([...base, { ...collision, path: base[0].path }], pull), [
    "ci.yml",
  ]);
  const shared = {
    ...run("host-helper.yml"),
    run_number: 5,
    pull_requests: [...base[0].pull_requests, { number: 9, base: { ref: "stack" } }],
  };
  const fail = { ...run("host-helper.yml"), conclusion: "failure" };
  assert.deepEqual(pendingForHead([...base, fail, shared], pull), ["host-helper.yml"]);
  assert.deepEqual(pendingForHead([...base, shared], pull), ["host-helper.yml"]);
  assert.deepEqual(
    pendingForHead([...base, shared, { ...run("host-helper.yml"), run_number: 6 }], pull),
    [],
  );
  const retargeted = [{ event: "base_ref_changed", created_at: "2026-12-18T09:36:02Z" }];
  const after = base.map((r) => ({ ...r, created_at: "2026-12-18T09:37:00Z" }));
  const old = { ...run("host-helper.yml"), created_at: "2026-12-18T08:08:26Z" };
  assert.deepEqual(pendingForHead([...after, old], pull, retargeted), ["host-helper.yml"]);
  assert.deepEqual(
    pendingForHead([...after, old], pull, [
      { ...retargeted[0], event: "automatic_base_change_succeeded" },
    ]),
    ["host-helper.yml"],
  );
  assert.deepEqual(
    pendingForHead(
      [...after, old, { ...old, run_number: 5, created_at: "2026-12-18T09:37:01Z" }],
      pull,
      retargeted,
    ),
    [],
  );
  assert.deepEqual(
    pendingForHead(
      [
        run("ci.yml@main"),
        run("pr-title.yml@main"),
        { ...run("merge-gate.yml@main"), status: "in_progress" },
      ],
      pull,
    ),
    [],
  );
  for (const name of [
    "rome-node.yml",
    "host-helper.yml",
    "desktop-native.yml",
    "android-ci.yml",
    "ios-ci.yml",
  ]) {
    const failed = { ...run(name), conclusion: "failure" };
    assert.deepEqual(pendingForHead([...base, failed], pull), [name]);
    assert.deepEqual(pendingForHead([...base, { ...failed, status: "in_progress" }], pull), [name]);
    assert.deepEqual(pendingForHead([...base, { ...failed, head_sha: "old" }], pull), []);
    assert.deepEqual(pendingForHead([...base, run(name)], pull), []);
  }
});

test("a hold, a withdrawn release or a draft invalidates a pending result", () => {
  const before = {
    head: { sha: HEAD },
    base: { ref: "main" },
    labels: [{ name: "human-approved" }],
    draft: false,
  };
  const withLabel = (name) => ({ ...before, labels: [...before.labels, { name }] });
  assert.equal(sameRevision(before, withLabel("needs-human")), false);
  assert.equal(sameRevision(before, { ...before, labels: [] }), false);
  assert.equal(sameRevision(before, { ...before, draft: true }), false);
  assert.equal(sameRevision(before, withLabel("bug")), true);
});

test("a dismissal during either CI read prevents a green gate", async () => {
  for (const dismissAt of [1, 2]) {
    let reviews = APPROVED;
    let reads = 0;
    const result = await judgeAfterChecks(
      async () => ({ ...judged({ reviews }), reviews }),
      async () => {
        if (++reads === dismissAt) reviews = [{ ...APPROVED[0], state: "DISMISSED" }];
        return [];
      },
      async () => ({ reviews, events: undefined }),
    );
    assert.equal(result.verdict, "wait");
  }
});

test("every PR workflow that the gate waits for can trigger a recheck", () => {
  const dir = new URL("../.github/workflows/", import.meta.url);
  const read = (name) => readFileSync(new URL(name, dir), "utf8");
  assert.match(read("merge-gate-recheck.yml"), /types: \[in_progress, completed\]/);
  const names = read("merge-gate-recheck.yml")
    .match(/workflows: \[(.*)\]/)[1]
    .split(", ");
  assert.deepEqual(names, recheckedWorkflows);
  for (const path of readdirSync(dir)) {
    if (!/\.ya?ml$/.test(path) || ["merge-gate.yml", "merge-gate-recheck.yml"].includes(path))
      continue;
    const source = read(path);
    if (!/^  pull_request:/m.test(source)) continue;
    assert.ok(names.includes(source.match(/^name: (.+)$/m)[1]), path);
  }
});

test("a renamed workflow stays blocked across retries until main can observe them", async () => {
  const pr = { number: 8, head: { sha: HEAD } };
  const run = {
    event: "pull_request",
    head_sha: HEAD,
    pull_requests: [{ number: 8, base: { ref: "main" } }],
    status: "completed",
    conclusion: "success",
    run_number: 1,
  };
  let conclusion = "failure";
  const read = async () => ({
    total_count: 2,
    workflow_runs: [
      { ...run, id: 1, name: "PR title", path: ".github/workflows/pr-title.yml" },
      {
        ...run,
        id: 2,
        name: "Next CI",
        path: ".github/workflows/ci.yml",
        conclusion,
      },
    ],
  });
  for (conclusion of ["failure", "success", "failure"]) {
    assert.match((await pendingChecks(pr, read)).join(" "), /register the workflow for ci.yml/);
  }
});

test("the matching title run can be on page two", async () => {
  const pr = { number: 2, head: { sha: HEAD } };
  const green = {
    event: "pull_request",
    head_sha: HEAD,
    run_number: 4,
    pull_requests: [{ number: 2, base: { ref: "main" } }],
    status: "completed",
    conclusion: "success",
  };
  const read = async (path) => ({
    total_count: 101,
    workflow_runs: path.endsWith("&page=1")
      ? Array.from({ length: 100 }, (_, id) => ({
          ...green,
          id,
          name: "CI",
          path: ".github/workflows/ci.yml",
        }))
      : [{ ...green, id: 100, name: "PR title", path: ".github/workflows/pr-title.yml" }],
  });
  assert.deepEqual(await pendingChecks(pr, read), []);
  for (const overlap of [true, false]) {
    const drift = async (path) => {
      const page = await read(path);
      if (path.endsWith("&page=2")) {
        if (overlap) page.workflow_runs[0].id = 99;
        else {
          page.total_count++;
          page.workflow_runs.push({ ...green, id: 101, path: ".github/workflows/ci.yml" });
        }
      }
      return page;
    };
    assert.notDeepEqual(await pendingChecks(pr, drift), []);
  }
});

test("an edited title invalidates the result even on the same commit", () => {
  const before = { head: { sha: HEAD }, base: { ref: "main" }, title: "fix: one", labels: [] };
  assert.equal(sameRevision(before, { ...before, title: "fix: two" }), false);
  assert.equal(validTitle(before.title), true);
  assert.equal(validTitle("not conventional"), false);
});

test("a judgement that spans a push or a new base is of no revision", () => {
  const at = (sha, ref) => ({ head: { sha }, base: { ref }, labels: [] });
  assert.equal(sameRevision(at("a", "main"), at("a", "main")), true);
  assert.equal(sameRevision(at("a", "main"), at("b", "main")), false);
  assert.equal(sameRevision(at("a", "stack"), at("a", "main")), false);
});

test("an account GitHub does not know as a collaborator is not a writer", async () => {
  const lookup = async (login) => {
    if (login === "stranger") throw Object.assign(new Error("404"), { status: 404 });
    return { permission: login === "reader" ? "read" : "write" };
  };
  const writers = await writersAmong(["author", "reader", "stranger", "author"], lookup);
  assert.deepEqual([...writers], ["author"]);
});

test("a permission lookup that fails leaves no verdict", async () => {
  const lookup = async () => {
    throw Object.assign(new Error("503"), { status: 503 });
  };
  await assert.rejects(writersAmong(["author"], lookup), /503/);
});

test("only a verdict that opens the review counts", () => {
  assert.equal(verdictOf({ reviews: [verdict("reviewer", "Code Review: NOT APPROVE")] }), "wait");
  const quoted = review("reviewer", "Looks wrong.\n\n```\n## Code Review: ✅ APPROVE\n```");
  assert.equal(verdictOf({ reviews: [quoted] }), "wait");
});

test("only request native squash auto-merge for the owner's required gate", () => {
  const gate = {
    name: "merge-gate",
    isRequired: false,
    conclusion: null,
    checkSuite: {
      databaseId: 22,
      workflowRun: {
        databaseId: 33,
        file: { repositoryName: "rome-os/rome", path: ".github/workflows/merge-gate.yml" },
        workflow: { databaseId: 999 },
      },
    },
  };
  const ordinary = {
    ...gate,
    checkSuite: { workflowRun: { workflow: { databaseId: 457616143 } } },
  };
  const contexts = { pageInfo: { hasNextPage: false }, nodes: [ordinary, gate] };
  const runData = {
    id: 33,
    display_title: "Merge gate #1",
    workflow_id: 999,
    check_suite_id: 22,
    path: ".github/workflows/merge-gate.yml",
    head_sha: HEAD,
    event: "pull_request",
    pull_requests: [{ number: 1, base: { ref: "main" } }],
  };
  const pullRequest = {
    id: "PR_1",
    state: "OPEN",
    isDraft: false,
    author: { login: "zhangfand" },
    headRepository: { nameWithOwner: "rome-os/rome" },
    baseRefName: "main",
    viewerCanEnableAutoMerge: true,
    autoMergeRequest: null,
    timelineItems: { nodes: [] },
    headRefOid: HEAD,
    commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: { contexts } } }] },
  };
  const repository = { autoMergeAllowed: true, squashMergeAllowed: true, pullRequest };
  const workflow = {
    repository_id: 1343438200,
    path: ".github/workflows/merge-gate.yml",
    ref: "refs/heads/main",
  };
  const rule = { type: "workflows", parameters: { workflows: [workflow] } };
  const data = { viewer: { login: "zhangfand" }, repository };
  const run = (afterWait = { data }) =>
    execFileSync(
      "bash",
      [
        "-c",
        `
    sleep() { [[ "$1" == 5 ]] || exit 2; RESPONSE="$AFTER_WAIT"; }
    gh() {
      case "$*" in
        *rules/branches/main*) printf '%s' "$RULES" ;;
        *actions/runs/33*) printf '%s' "$RUN" ;;
        *mutation*) printf '%s' "$*" ;;
        *) printf '%s' "$RESPONSE" ;;
      esac
    }
    source scripts/merge-gate-request.sh 1
  `,
      ],
      {
        cwd: new URL("../", import.meta.url),
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          RULES: JSON.stringify([rule]),
          RUN: JSON.stringify(runData),
          RESPONSE: JSON.stringify({ data }),
          AFTER_WAIT: JSON.stringify(afterWait),
        },
      },
    );
  const ready = structuredClone({ data });
  contexts.nodes = [ordinary];
  assert.match(run(ready), /enablePullRequestAutoMerge/);
  const changed = structuredClone(ready);
  const next = changed.data.repository.pullRequest;
  next.headRefOid = next.commits.nodes[0].commit.oid = "changed";
  assert.match(run(changed), /No request. The PR changed/);
  ready.data.repository.pullRequest.timelineItems.nodes.push({
    __typename: "AutoMergeDisabledEvent",
  });
  assert.match(run(ready), /No request. The PR changed/);
  contexts.nodes = [ordinary, gate];
  const request = run();
  assert.match(request, /enablePullRequestAutoMerge/);
  assert.match(request, /mergeMethod:SQUASH/);
  assert.match(request, /id=PR_1 .*sha=abc123/);
  assert.match(request, /expectedHeadOid:\$sha/);
  for (const [object, field, value] of [
    [rule, "type", "required_status_checks"],
    [workflow, "repository_id", 42],
    [workflow, "ref", "refs/heads/feature"],
    [workflow, "path", ".github/workflows/other.yml"],
    [workflow, "sha", "unexpected"],
    [data.viewer, "login", "other"],
    [pullRequest.author, "login", "other"],
    [pullRequest, "baseRefName", "stack"],
    [pullRequest, "isDraft", true],
    [pullRequest, "timelineItems", { nodes: [{ __typename: "AutoMergeDisabledEvent" }] }],
    [pullRequest, "headRefOid", "new"],
    [repository, "autoMergeAllowed", false],
    [contexts, "nodes", [ordinary]],
    [runData, "check_suite_id", 42],
    [runData, "display_title", "Merge gate #2"],
    [runData, "head_sha", "other"],
    [runData, "path", ".github/workflows/merge-gate.yml@experimental.yml"],
    [runData, "path", ".github/workflows/merge-gate.yml@refs/heads/other"],
    [runData, "pull_requests", []],
    [runData, "workflow_id", 457616143],
    [gate.checkSuite.workflowRun.file, "repositoryName", "other/rome"],
    [gate, "conclusion", "SKIPPED"],
    [contexts, "nodes", [gate, gate]],
    [contexts, "nodes", []],
  ]) {
    const original = object[field];
    object[field] = value;
    assert.match(run(), /^No request/);
    object[field] = original;
  }
});

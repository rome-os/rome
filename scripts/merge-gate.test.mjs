import assert from "node:assert/strict";
import test from "node:test";
import { judge, MAX_ADDED_LINES, riskyPathReasons, writersAmong } from "./merge-gate.mjs";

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
    head: { sha: HEAD },
    labels: labels.map((name) => ({ name })),
    changed_files: changedFiles,
  };
}

const ORDINARY = [file("packages/core/src/chats/list.ts")];
const APPROVED = [verdict("reviewer", "Code Review: ✅ APPROVE")];

function verdictOf({ files = ORDINARY, reviews = APPROVED, ...prFields } = {}) {
  return judge({
    pr: pr({ changedFiles: files.length, ...prFields }),
    files,
    reviews,
    writers: WRITERS,
  }).verdict;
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
    "packages/web/AGENTS.md",
    "docs/authoring/prs.md",
    "Dockerfile",
    "package.json",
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
  const release = [review("stranger", "human-approved")];
  assert.equal(verdictOf({ files: [file("docs/design/a.md")], reviews: release }), "human");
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

test("needs-human holds an otherwise ordinary PR", () => {
  assert.equal(verdictOf({ labels: ["needs-human"] }), "human");
});

test("a human-approved review releases the head commit whatever else holds it", () => {
  const held = { labels: ["needs-human"], files: [file("docs/design/connections.md", 900)] };
  assert.equal(verdictOf({ ...held, reviews: [review("author", "human-approved\n")] }), "merge");
});

test("a release does not cover commits pushed after it", () => {
  const reviews = [...APPROVED, review("author", "human-approved", { commit: "old" })];
  assert.equal(verdictOf({ files: [file("docs/design/a.md")], reviews }), "human");
});

test("a PR whose author cannot write waits for a person", () => {
  assert.equal(verdictOf({ author: "stranger" }), "human");
});

test("a draft does not merge", () => {
  assert.equal(verdictOf({ draft: true }), "wait");
});

test("another writer cannot release a writer's PR, and any writer releases an outsider's", () => {
  const files = [file("docs/design/a.md")];
  const release = [review("reviewer", "human-approved")];
  assert.equal(verdictOf({ files, reviews: release }), "human");
  assert.equal(verdictOf({ files, reviews: release, author: "stranger" }), "merge");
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

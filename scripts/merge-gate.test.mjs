import assert from "node:assert/strict";
import test from "node:test";
import { judge, MAX_ADDED_LINES, riskyPathReasons } from "./merge-gate.mjs";

const HEAD = "abc123";

function file(filename, additions = 10) {
  return { filename, additions };
}

function review(
  login,
  heading,
  { commit = HEAD, at = "2026-01-01T00:00:00Z", association = "MEMBER" } = {},
) {
  return {
    user: { login },
    body: `## ${heading}\n\nSummary.`,
    commit_id: commit,
    submitted_at: at,
    author_association: association,
  };
}

function pr({ labels = [], association = "MEMBER", draft = false } = {}) {
  return {
    user: { login: "author" },
    author_association: association,
    draft,
    head: { sha: HEAD },
    labels: labels.map((name) => ({ name })),
  };
}

const ORDINARY_FILES = [file("packages/core/src/chats/list.ts")];
const APPROVED = [review("reviewer", "Code Review: ✅ APPROVE")];

test("an ordinary change another account approved merges by itself", () => {
  assert.equal(judge({ pr: pr(), files: ORDINARY_FILES, reviews: APPROVED }).verdict, "merge");
});

test("each risky group holds the PR for its owner", () => {
  for (const path of [
    "packages/core/drizzle/system/0071_add_table.sql",
    "rome_apps/dream/src/db/schema.ts",
    "docs/design/connections.md",
    "packages/web/src/components/chat/Composer.tsx",
    "ios/Rome/Views/ChatView.swift",
    "packages/app-runtime-sdk/src/index.ts",
    ".github/workflows/merge-gate.yml",
    "scripts/merge-gate.mjs",
  ]) {
    const result = judge({ pr: pr(), files: [file(path)], reviews: APPROVED });
    assert.equal(result.verdict, "human", path);
  }
});

test("a test or story beside a view is not a view", () => {
  assert.deepEqual(
    riskyPathReasons([file("packages/web/src/components/chat/Composer.test.tsx")]),
    [],
  );
  assert.deepEqual(riskyPathReasons([file("packages/ui/src/Button.stories.tsx")]), []);
});

test("a PR over the size limit waits for its owner, and lockfile lines do not count", () => {
  const big = [file("packages/core/src/a.ts", MAX_ADDED_LINES + 1)];
  assert.equal(judge({ pr: pr(), files: big, reviews: APPROVED }).verdict, "human");
  const locked = [file("packages/core/src/a.ts", MAX_ADDED_LINES), file("pnpm-lock.yaml", 5000)];
  assert.equal(judge({ pr: pr(), files: locked, reviews: APPROVED }).verdict, "merge");
});

test("the author's own account cannot approve its PR", () => {
  const reviews = [review("author", "Code Review: ✅ APPROVE")];
  assert.equal(judge({ pr: pr(), files: ORDINARY_FILES, reviews }).verdict, "wait");
});

test("an account without write access cannot approve", () => {
  const reviews = [review("stranger", "Code Review: ✅ APPROVE", { association: "NONE" })];
  assert.equal(judge({ pr: pr(), files: ORDINARY_FILES, reviews }).verdict, "wait");
});

test("an approval of an earlier commit does not cover the head commit", () => {
  const reviews = [review("reviewer", "Code Review: ✅ APPROVE", { commit: "old" })];
  assert.equal(judge({ pr: pr(), files: ORDINARY_FILES, reviews }).verdict, "wait");
});

test("any reviewer's latest verdict short of APPROVE holds the PR", () => {
  const reviews = [...APPROVED, review("author", "Code Review: 💬 COMMENT")];
  assert.equal(judge({ pr: pr(), files: ORDINARY_FILES, reviews }).verdict, "wait");
  const design = [
    ...APPROVED,
    review("reviewer", "Design & Alternatives review: 🛑 REQUEST_CHANGES", { commit: "old" }),
  ];
  assert.equal(judge({ pr: pr(), files: ORDINARY_FILES, reviews: design }).verdict, "wait");
});

test("a later verdict replaces the same reviewer's earlier one", () => {
  const reviews = [
    review("reviewer", "Code Review: 🛑 REQUEST_CHANGES", { at: "2026-01-01T00:00:00Z" }),
    review("reviewer", "Code Review: ✅ APPROVE", { at: "2026-01-01T01:00:00Z" }),
  ];
  assert.equal(judge({ pr: pr(), files: ORDINARY_FILES, reviews }).verdict, "merge");
});

test("needs-human holds an otherwise ordinary PR", () => {
  const result = judge({
    pr: pr({ labels: ["needs-human"] }),
    files: ORDINARY_FILES,
    reviews: APPROVED,
  });
  assert.equal(result.verdict, "human");
});

test("human-approved releases a PR whatever else holds it", () => {
  const result = judge({
    pr: pr({ labels: ["needs-human", "human-approved"] }),
    files: [file("docs/design/connections.md", 900)],
    reviews: [],
  });
  assert.equal(result.verdict, "merge");
});

test("a PR from outside the repository waits for a person", () => {
  const result = judge({
    pr: pr({ association: "CONTRIBUTOR" }),
    files: ORDINARY_FILES,
    reviews: APPROVED,
  });
  assert.equal(result.verdict, "human");
});

test("a draft does not merge", () => {
  assert.equal(
    judge({ pr: pr({ draft: true }), files: ORDINARY_FILES, reviews: APPROVED }).verdict,
    "wait",
  );
});

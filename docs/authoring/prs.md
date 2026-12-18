# Pull Requests

## Cutting

A PR either refactors or changes behavior, never both. A reviewer checks a refactor by asking whether anything changed, and a behavior change by asking whether the new behavior is right. One PR cannot be read both ways.

Try to keep a PR under 400 changed lines, not counting lockfiles, generated files and snapshots. Past that, split it before opening, as a stack if the parts depend on each other. Small PRs let bots and people review every new line, and keep us from adding code too fast. A PR that deletes a deprecated feature may be larger, as long as it adds only the edits the deletion needs, because it adds no new code to review.

Each PR leaves `main` working once it and the PRs below it have landed. A PR that only works once a later one lands is not finished.

## Title

Every PR title is a Conventional Commit — `<type>[(<scope>)][!]: <subject>`, with a lower-case type and scope. Allowed types: `build`, `chore`, `ci`, `docs`, `feat`, `fix`, `perf`, `refactor`, `revert`, `style`, `test`.

> Prefer: `feat(app-runtime): add IpcRpcTimeoutError`
> Over: `Add IpcRpcTimeoutError to the app runtime`

The subject says what a teammate would notice, in words they already use: the feature, and what is different now. A fix names the problem it ends. One change only: if the subject needs "and" or a semicolon, name the bigger change. Keep it under about 60 characters. The terms in [`docs/domains/`](../domains/README.md) count as words a teammate uses. Code-only names do not, except in a refactor whose subject is that code.

> Prefer: `refactor(web): replace Radix and Feather icons with lucide`
> Over: `refactor(web): draw every glyph from lucide`

> Prefer: `fix(system): keep paging chat history when Slack returns a short page`
> Over: `fix(system): page a chat's history on past a short page, until an empty one`

Squash-and-merge writes the title as the commit subject on `main`, and release-please reads those subjects to pick the next version. A title that does not parse falls out of the release flow with no error. CI's `lint` job turns that into a loud failure at PR time — it is the first step, so the answer arrives before any of the build runs.

Check a title before opening the PR:

```bash
scripts/check-pr-title.sh "feat(app-runtime): add IpcRpcTimeoutError"
```

When the PR touches `packages/app-runtime-sdk/`, `packages/app-web-sdk/`, or `packages/ui/`, the type also decides the published version bump. [releases.md](../releases.md) covers which types move a version and what happens after merge.

## Description

The body is a one-minute briefing for a reviewer who already has the diff, and it becomes the squash commit body. Keep it under about 40 lines. Each section is short, and a section with nothing to say is left out, not filled with a placeholder. Use these `##` headings in this order:

| Section | When | Length |
|---|---|---|
| [Why](#why) | Always | 1–3 sentences |
| [Sketch](#sketch) | Always | One small block, about 10 lines |
| [Scope](#scope) | Always | Up to 3 bullets |
| [Merge danger](#merge-danger) | Always | 1–2 lines |
| [Evidence](#evidence) | Always | Up to 3 bullets, or one per task-spec check |

Stack history, full SHAs, and file-by-file checklists go in a PR comment, since none of it needs to reach `main`. Design rationale stays in the body: a rejected design fits in one [Scope](#scope) bullet, and rationale that will keep constraining future changes earns an [ADR](adrs.md).

### Why

Open with the problem — what was missing, broken, or accreted — and the approach, not with what changed.

> Prefer: "Two paths could write the app lockfile, so a crash mid-install stranded the app half-registered."
> Over: "Adds `installLock` to `AppManager`, updates `install.ts`, adds a test."

### Sketch

Show the shape of the change as a picture: a `diff` of an API, a call tree, a component tree, or a file tree. Keep only the parts that carry the change. A `refactor:` PR uses the sketch as its contract, since its contract is the code structure.

```diff
 AgentSession
-  sendTurn(input)
-  submitInput(input, onTurn)
+  submit(input, { priority: now | next | after })
```

### Scope

What the PR covers and what it deliberately leaves out, such as a follow-up or a known gap. When more than one reasonable design existed, one bullet names the rejected one and why. A PR stacked on or blocked by another names it here.

### Merge danger

Whether the change is a one-way door (a migration, a deleted record, a published API) or a two-way door that a revert undoes, and its blast radius: who or what it touches, and why that is safe.

> "One-way only for the old email-only records, which a revert does not restore. The next sign-in rebuilds them. Blast radius: visitor sign-in. The worst case is one extra small resend per listed visitor."

### Evidence

The behaviors the PR proves, each a scenario and its observable outcome. Mark the ones that fail without the change, since that shows the test covers it. Say how they were exercised when it is not unit tests.

> Prefer: "- Two Telegram bots, remove one: the guardian still reaches Rome through the other. Fails without the fix."
> Over: "- New cases in `connections.test.ts`."

Leave out the checks CI runs on every PR — lint, format, typecheck, the unit suite, the PR title check. List a CI job only when the PR changes what it checks, such as a migration the `db-schema` job validates.

A PR that changes what the dashboard or an app shows pastes screenshots of the changed view at phone (390×844, touch on) and desktop (1280×900, touch off) sizes, plus 320×800 when the view holds a table, a toolbar, or a row of buttons. GitHub hosts pasted images outside the repository, so never commit them. For a dashboard view, `pnpm start:web:mock` is enough. For an app, use `pnpm dev:all` with the changed app rebuilt, since mock mode serves apps from committed bundles under `packages/web/mock/public/recorded-apps`. A phone screenshot shows the layout was designed rather than left to shrink: no sideways scroll, nothing cut off at the edge, and every action reachable without hover.

### Example

````markdown
## Why
A listed visitor who deleted their Rome Cloud account and signed up again
with the same email lost the shared instance. The instance remembered
sign-ins by email, so the new account looked like a repeat and the list
was never resent.

## Sketch
```diff
 shared instance: listed visitor
   email
-  signed in before: yes | no
+  account that signed in last
```

## Scope
- Covers re-registration and an email moving between accounts.
- Old email-only records are dropped, not migrated: each listed visitor
  resends once on next sign-in. Guessing their account could bring the bug back.

## Merge danger
One-way only for the old email-only records, which a revert does not restore. The next sign-in rebuilds them. Blast radius: visitor sign-in. The worst case is one extra small resend per listed visitor.

## Evidence
- Same email, new account: resends once. Fails without the fix.
- Same account from browser then phone: one resend total.
- Old email-only record: counts once, then the field is gone. Fails without the fix.
````

## Merging

The `merge-gate` trial covers only PRs opened by `zhangfand` from branches in `rome-os/rome`. Other authors can ignore the gate labels on their existing PRs. The rules below describe the trial.

When an agent opens a non-draft PR as `zhangfand` from `rome-os/rome` into `main`, it runs `scripts/merge-gate-request.sh NUMBER` from a trusted checkout of `main` once the gate appears. The script asks GitHub for native squash auto-merge on that head commit. If GitHub does not require the gate or the request fails, leave the PR open for its owner. Never fall back to a direct merge.

An organization admin first sets **Require workflows to pass before merging** to **Evaluate** for `rome-os/rome` on `main` alone. Select `.github/workflows/merge-gate.yml` from `refs/heads/main`. In Actions, open the gate run for each open PR. Match the PR number, head SHA and workflow source to the rule. If you cannot distinguish the ruleset run from a branch run, keep the rule in Evaluate. Use Rule Insights after an intended trial merge. A merge attempt in Evaluate can merge the PR. Older PRs may need a push or a reopen to trigger the rule.

Verify a release PR when the release job opens it and when the job updates it. The job uses `GITHUB_TOKEN`, and [those events do not trigger ruleset workflows](https://docs.github.com/en/enterprise-cloud@latest/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/troubleshooting-rules#supported-ruleset-workflow-events). Keep the rule in **Evaluate** if any PR lacks coverage. Confirm that other authors can merge with a skipped gate before switching to **Active**. Enable repository auto-merge only after the rule takes effect.

A person judges the direction of a PR, and the review bot judges its code. So the gate keeps two states apart.

**The owner's word** belongs to the whole PR, and a push never changes it. The owner is the person whose account opened the PR, or any account with write access when the author has none.

| State | Label | Meaning |
|---|---|---|
| `ordinary` | neither | Nobody needs to look. |
| `held` | `needs-human` | The PR waits for its owner to look at its direction. |
| `released` | `human-approved` alone | The owner has said the direction is right. |

Three events change it, and nothing else does:

- **The gate finds a risk in an `ordinary` PR, and marks it `held`.** A risk is a risky path, more than 400 added lines not counting lockfiles and snapshots, or an author without write access. The risky paths are a database schema or migration, a design or domain doc, a view a person sees, an app SDK or the API types, and the gate's own files. The list is `RISKY_PATHS` in [`scripts/merge-gate.mjs`](../../scripts/merge-gate.mjs).
- **The owner releases a `held` PR** by adding `human-approved` first and then removing `needs-human`. A `human-approved` from anyone else counts for nothing, and so does one older than the PR's last hold: to release a PR that was held again, the owner takes `human-approved` off and adds it again.
- **Anyone holds a PR** by adding `needs-human`. With both labels a PR is `held`. On a PR in which the gate finds no risk, the hold is only as strong as the label: whoever removes it makes the PR `ordinary` again. To be sure a PR does not merge, turn its auto-merge off.

A released PR stays released when its agent pushes again: the owner approved a direction, not a commit. A held PR leaves that state only through its owner's release.

**Whether the head commit passed** is judged afresh for each commit. It passed when a `Code Review` from an account other than the author's approves it, no reviewer's latest verdict is short of APPROVE, no person's request for changes is open, and the PR is not a draft. Only a review from an account with write access counts, and a dismissed review counts for nothing.

**The gate is green when the owner's word is `ordinary` or `released`, and the head commit passed.** The latest CI and PR title runs for this PR and head against `main` must also succeed. The gate also waits for each path-specific PR workflow that ran for this head. Each start and completion triggers a recheck. If a stacked PR moves to `main` without a CI run, push a commit or close and reopen the PR to start CI. A release does not replace the review: the owner does not read the fixes that follow it, so the bot still approves the last commit.

GitHub matches workflow names against the listener on `main`. Before you add or rename a PR workflow, land its new name in both the `workflows` list in `merge-gate-recheck.yml` and `recheckedWorkflows` in `scripts/merge-gate.mjs`. Keep the old name while open PRs use it. The trial gate blocks an unknown name even after a successful retry. Once the listener reaches `main`, rerun the gate.

The gate judges again after every event that can change either state: a push, a review, either label, a new base, and a draft's state. A hold stops a PR that has not merged yet. GitHub merges a PR the moment its checks are green, so to stop one that is about to merge, turn its auto-merge off.

An agent adds `human-approved` or removes `needs-human` only when its owner said to merge that PR. GitHub cannot tell an owner from their agent, since both use one account, so this rule holds only because agents keep it.

## Tone

A PR title and description follow the prose rules in [WRITING.md](WRITING.md) — word choice, verbs, sentences, punctuation, structure.

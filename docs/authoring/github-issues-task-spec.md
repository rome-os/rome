# Task Specs

A **task spec** is a GitHub issue for a scoped change a person or agent implements: a feature, a migration step, or a follow-up spun out of a PR, incident, or audit. [github-issues.md](github-issues.md) holds the rules every issue shares — the title shape, the Situation section, the type labels — and wins where a rule here conflicts with it.

## Title

A task title states the action in imperative mood.

> Prefer: "docs: write the ADR family authoring guideline".
> Over: "docs: ADR authoring guideline missing".

## Body

Required sections: Situation, Scope, Acceptance. When the task depends on other issues, a **Blocked by** line names them by number.

- **Scope** — the change, and what stays out.
- **Acceptance** — a checklist of observable outcomes, each naming what proves it: a committed test, or a run against the finished branch.

Acceptance items are observable from outside the implementation.

> Prefer: "- [ ] the test fails when an ad-hoc size enters a migrated file".
> Over: "- [ ] typography is cleaned up".

Every item names what proves it. A committed test lands in the tree and runs in CI on every later change. A check runs once against the finished branch, and the PR's [Evidence](prs.md#evidence) section carries its result. An implementer builds an item that names neither as a committed test.

An item earns a committed test when what it names can break later and nothing else catches the break. An item runs once against the finished branch when the type checker, a deleted route, or an existing test already decides it.

> Prefer: "- [ ] run once: a grep for `/api/persons` returns nothing outside git history."
> Over: "- [ ] committed test: the source contains no reference to `/api/persons`."

Unless the item states how the deleted thing comes back silently, an absence item runs once. A re-imported export fails the type check and a re-registered route fails the route test, so neither earns a committed test of its own.

Scope names what stays out. A task without a boundary grows during implementation.

> Prefer: "Scope it to the files migrated in C1–C6."
> Over: a scope section that only lists inclusions.

## Labels

A task spec carries the `task` label. A task spec ready for pickup also carries `ready-for-agent`. The label enters when an agent can implement from the body alone, without the conversation that produced the spec.

> Prefer: a body carrying Scope, Acceptance, and its Blocked by line.
> Over: a body that says "as discussed" or links a chat transcript as the spec.

## Tracking issue

A **tracking issue** is a task spec for work that takes more than one PR. It holds the plan for that work, and closes when the work is done. The docs say what the code should be; the issue says how this work gets it there.

Required sections: Situation, Target, Work items. Not in this change names what stays out. Target takes the place of Acceptance: it lists the doc lines the work makes true, and the issue closes when each holds in the code.

Work items are a checklist in the one issue. An item moves to its own sub-issue only when it needs a discussion of its own. Each item carries the PR that delivers it, and is ticked when that PR merges.

An item keeps its number, and a number is never used again. Write it as text, such as `W3`, because a Markdown list renumbers itself.

```markdown
## Situation
What is going on, in plain words, before any code is named.

## Target
The doc lines this work makes true, each linked:
- sessions.md S3: a user has one session at a time.

## Work items
- [ ] W1: key sessions by user, not by device (S3) — #PR
- [ ] W2: merge existing sessions per user (S3) — #PR
- [ ] W3: delete the per-device session path (S3) — #PR

## Not in this change
- Session expiry stays as it is; tracked in #456.
```

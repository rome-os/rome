# Design

The **design** is the set of docs that states what Rome should be: the lines that stay true while the code changes, and that the code cannot tell a reader. Unlike the other families under `docs/`, which state what is true now, a line of the design may be ahead of the code, and then the code is what changes. This file defines where the design lives, the format of its docs, and the bar a line clears to enter one. Prose rules come from [WRITING.md](WRITING.md).

The miss this family guards against is a design spread over many docs. What Connections should do was stated in five files, and the files drifted apart. An agent that writes, reviews or audits code then has no single line to judge the code against, and it reads the code as the design.

`pnpm lint:docs` decides the `[mech]` rules. The [check-docs](../../.claude/skills/check-docs/SKILL.md) skill runs it and judges the `[llm]` rules.

## Format

Three files in `docs/design/` cover the whole product. `purpose.md` says what Rome is for and what it is not for. `never.md` lists what must never happen, because the first mistake already costs too much. `together.md` holds one line for each place where one concept causes something in another. Each file exists and holds text. `[mech]`

Each component has one doc in `docs/design/components/`. `docs/design/components.md` lists each component as a top-level item that links to the doc and names, in code formatting, each folder of code the component covers. Every doc in `docs/design/components/` is listed, and no two components name the same folder or link to the same doc. `[mech]`

Every folder directly under `packages/`, `packages/core/` and `packages/core/src/` is covered by a component, sits inside a covered folder, or is named in code formatting under a `## Not components` heading with the reason. `[mech]`

The `AGENTS.md` of each folder a component covers links to the component's doc, so an agent that works on the code finds the design. `[mech]`

A component doc holds six sections, in this order and no other: `## Purpose`, `## Concepts`, `## Constraints`, `## Behavior at the edges`, `## What it uses`, `## Design decisions`. Every section but the last holds text. `[mech]`

A doc is written from the six headings alone. No sentence of this file, and none of another component's doc, is copied into it. `[llm]`

> Prefer: the first numbered line directly under `## Behavior at the edges`.
> Over: "What code outside Access can rely on. A number is the id of its line."

Every item in Constraints, Behavior at the edges, What it uses and Design decisions opens with a lead in bold: one sentence that states the point of the item. `[mech]`

A line that the code does not keep yet ends with "Not yet true". A line that no test checks fully ends with "Partly checked" and names what is checked. `[llm]`

> Prefer: "Partly checked: `adapter-conformance.ts` checks order where a kind has groups and lookups."
> Over: "Partly checked."

### Purpose

Purpose says what the component is for, in one or two sentences. A line in a later section that does not serve the purpose is in the wrong doc. `[llm]`

> Prefer: "Connections holds the access that the guardian gave Rome to external accounts and to their own devices, and it translates between each platform and Rome."
> Over: "Connections has an adapter for each platform, a registry of kinds, and a store for credentials."

### Concepts

Concepts names the words that the guardian or another component meets. It opens with a story of one to three paragraphs that uses every word, in bold where the story first uses it, and shows how the things fit together and change over time. `[llm]`

> Prefer: "The guardian **connects** an **account** by picking a **kind** of connection and giving Rome access. The **connection** then reaches that one account."
> Over: "This section defines connection, account and kind."

A table follows with the columns "Word" and "What it is", and one row for each word. `[mech]`

A row tells the meaning from what the guardian or the other component sees, on a real case, not from how the component is built. A word that only a builder needs goes under Design decisions. `[llm]`

> Prefer: "A connection is working while the platform accepts the access that the guardian gave, and Rome can hear and speak through it."
> Over: "A connection is working while its row has `status = active` and its token has not expired."

### Constraints

A constraint says what must always be true about the things in Concepts, or what must never happen. It is a lead in bold, at most one more sentence, and one real case. `[llm]`

> Prefer: "**One connection, one account.** A connection never moves to another account, and an account never has two connections. Case: connecting a Telegram bot that Rome already reaches is refused."
> Over: "**Accounts are handled safely.** Connections takes care that accounts are never mixed up."

A constraint says one thing. Behaviors that share one idea are one general constraint. `[llm]`

> Prefer: "A connection does what was asked, or it refuses and says why."
> Over: one line for a send that fails, one for a connect that fails, and one for a fix that fails.

A constraint is written from the Purpose and the Concepts: how two concepts relate, who may change a thing, and what the purpose demands. It is not copied from an older doc and not read off the code. A line from an older doc is a test case that the constraints should decide. `[human]`

There are few constraints. A case that they cannot decide is a question about the design for the owner, and it does not become a new line by itself. `[human]`

### Behavior at the edges

Behavior at the edges holds what code outside the component can rely on: what it offers, what it answers, and what happens when something fails. A line says nothing about how the component does it. `[llm]`

> Prefer: "It delivers a chat's messages in order and at least once, and a repeat has the same id."
> Over: "It keeps a cursor for each chat and sends again with a longer wait after each failure."

Every line is an item of one numbered list, and no two lines share a number. `[mech]`

A number is the id of its line, so that a test or another doc can point to it. The number of a line that left is never given to another line. `[human]`

### What it uses

What it uses names each other component this one depends on. An item opens with the name of the other component, then says what this component uses of it and why that is reasonable. The layer that every component uses, such as storage, is not listed, and neither is who uses this component. `[llm]`

> Prefer: "**Apps.** Connections uses its action contract to offer each kind's tools to agents, so every tool is offered and approved in the same way."
> Over: "**Apps.** Used for tools."

### Design decisions

Design decisions holds the decisions about how the component is built that an agent must follow. Its entries stand under up to three headings: `### Chosen`, `### Decided against` and `### Accepted limits`. `[mech]`

Each entry has its reason or its cost. `[llm]`

> Prefer: "**A sign-in to Rome as a connection.** A guardian who disconnects an account expects to keep signing in."
> Over: "**A sign-in to Rome as a connection.** We decided against it."

An entry goes in only when all three are true: the sections above leave more than one design open, an agent would likely pick another one, and a wrong pick is costly to undo because other components build on it. For most components this section is short or empty. `[human]`

## Admission

A line holds what should be true and the code cannot tell. `[llm]`

> Prefer: "The routing code cannot see which platform a message came from."
> Over: "Routing sits in `chats/routing.ts` and exports `route()`."

A line describes a state, not a step. Who does what, and in which order, stays in the issue. `[llm]`

> Prefer: "A request from outside is checked once, at the border."
> Over: "Phase 1: only the team gets in. Phase 2: guests get in too."

A line changes a judgment about the code: someone who writes, reviews or audits code decides differently because of it. `[llm]`

> Prefer: "A chat keeps its messages in the order the platform sent them."
> Over: "Chats is a core part of Rome, and its code is kept clean."

A line says something a reader can hold the code to. A placeholder fails, and so does a line so wide that no code breaks it. `[llm]`

> Prefer: "**Identity.** Access uses it to learn which person an email address or an account belongs to."
> Over: "Access uses whatever it needs."

A reader without context gets each line on the first read. A surprising line gets one more sentence, either what the thing is for or a case. A plain line gets nothing more. `[llm]`

> Prefer: "Two accounts exist for one email address: one for signing in, and one as the sender of a mail." with its case, and "A person's id never changes." with nothing after it.
> Over: "A person's id never changes. Case: the id of a person is the same after a year."

A fact is written in one place. A meaning is said once, in its row under Concepts. What Behavior at the edges says is not said again as a constraint. A rule that holds for every component is written once, never in the doc of each. `[llm]`

> Prefer: what a member may do, written once under Design decisions.
> Over: the same list in the story under Concepts and again in the row "Member".

These stay out of the design: what another component does, a rule that holds for every repo, the state of the work, the past, how to do a task, a name that the code already shows, and a choice for one place. The state of the work lives in issues, the past in git history, and a task in a skill or a script. The marks "Not yet true" and "Partly checked" are the one exception. `[llm]`

> Prefer: "A command's answer is text or a form."
> Over: "The form answer is half built, and Feishu comes next."

A line is in the design because a person decided it, in a discussion or as a correction. Where the design says nothing, the agent decides, and its choice is not part of the design. `[human]`

A person says yes to every changed line. An agent may propose a change. For work of more than one PR the doc changes first, in a PR of its own, and a change that fits in one PR carries its doc lines. `[human]`

## Eviction

When the design and the code disagree, the design is right. The code changes, or the line carries the mark. An agent never changes a line of the design to make it match the code. `[human]`

A component that has its doc has no other doc that states its design. The older docs that cover only that component leave in the same change, and git history keeps them. An older doc that covers several components stays as it is. `[llm]`

> Prefer: the change that adds `docs/design/components/access.md` also deletes `docs/domains/access.md`.
> Over: `docs/design/components/access.md` beside a `docs/domains/access.md` that defines the same roles.

Before an older doc leaves, each of its lines has one of three ends: it is in the new doc, it is left out on purpose, or it goes to a person as a line with no home. `[human]`

The PR that makes a marked line true removes the mark. An agent may do that, because the design stays the same. `[human]`

## Intake

A decision from a design discussion, or a correction a person gives, becomes a line in the doc of the component it is about, with the person's yes. `[human]`

When the check reports the same wrong finding twice, the rule it cites changes here, or its example pair does. `[human]`

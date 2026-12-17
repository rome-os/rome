# How to write the product docs

Read this before writing or changing a file of the product docs. A reader of the docs does not need it.

## What a concept is

**A concept serves one need of a user, remembers something, and has actions.** A thing that fails one of the three is not a concept.

> Prefer: Follow is a concept. It lets a person keep seeing another person's content, it remembers who follows whom, and a person can follow and unfollow.
> Over: Home feed as a concept. It remembers nothing, and only shows what two concepts hold.

**A switch on one concept stays inside that concept.**

> Prefer: "Require approval" as an action of Follow.
> Over: Private account as a concept of its own.

**A user would know the concept by its story.** Two things with one name and different stories are two concepts.

## A concept doc

**It names no other concept, except in one line under the title.** Where it acts on something from outside, it uses a neutral word such as "an item". The line under the title says what that word stands for in this product.

> Prefer: Group: "In this product, an item is a gap." Then: "A group holds the items put into it."
> Over: "item" with no line that says what it is, or "A group holds gaps, and closes when every gap in it is closed."

**A rule that needs only this concept is written at the action it limits.**

> Prefer: under "Follow a person": "When the person already follows them, nothing changes."

**An action is written as a user would say it.** No parameters, no variables, no return values.

**The story uses the actions in order and ends with the purpose served.**

Template:

````markdown
---
status: draft
---

# <Concept name>

<Only when the concept acts on something from outside: "In this product, an item is a <thing>.">

## Purpose

<One sentence: the need of a user that this concept serves.>

## State

- <One fact it keeps, in a full sentence.>

## Actions

- **<Action, as a short plain sentence.>** <When it may be done, and what is true afterwards. At most two sentences.>

## Story

<Two or three sentences with named people. The actions above, done in order, serve the purpose.>
````

## Between concepts

**A sentence that needs two or more concepts goes here and in no concept doc.**

**Write what must hold, not how the product makes it hold.** One requirement replaces every per-action check that enforces it.

> Prefer: "Never: a blocked person sees or reaches anything of the person who blocked them."
> Over: one line each for view, search, like, comment and message, each with "unless blocked".

**Test a requirement with an action the product does not have yet.** If the new action would have to follow the requirement without anyone writing a new line, the requirement is worded at the right level.

**Each requirement is Always, Never, or Whenever.** A sentence that fits none of the three describes a mechanism or belongs in a concept doc.

**A numbered requirement gives the reason for the lines under it.** A line with no requirement above it is a question for the person: what is it for?

**Use named people in a scene, not roles and variables.**

> Prefer: "Ming blocked Hong. Never: Hong learns that she is blocked."
> Over: "For users A and B where blocked(A, B), the system shall not disclose the block."

**When two requirements disagree, the doc says which one wins.** The person decides it.

**Who may do an action is a requirement here, written once.** A concept doc names no role.

**A case nobody decided stays under "Undecided".** The line says what the product does until the person decides.

Template:

````markdown
---
status: draft
---

# Between concepts

What the product must do when two or more concepts meet. Each requirement is one of three kinds:

- **Always**: this holds at every moment.
- **Never**: this does not happen at any moment.
- **Whenever**: each time the first thing happens, the second thing happens.

A numbered requirement says why the lines under it exist. The lines under it say how the product meets it.

## 1. <Always | Never | Whenever>: <the requirement, in one sentence>

<One line that sets the scene with named people.>

- <Always | Never | Whenever>: <one thing that must hold in that scene.>

<When this requirement and another one disagree, say here which one wins.>

## Undecided

- <A case the person has not decided, and what the product does until then.>
````

## Folders

**Each area of the product has its own folder, with its own README and concept docs, and a `between-concepts.md` once it has two or more concepts.** Rome is too large for one set, so an area such as Connections or Access stands alone, and its README says what that area is for.

## The README

**The README is the first doc a newcomer reads, and it says where the weight of the product is.**

**The purpose sentence, the core concepts, and the requirements the product cannot lose come from the person.** The docs alone do not show them, so ask.

**A concept is core when the product is not this product without it.**

> Prefer: Gap as core and Comment as support, in a product that tracks gaps.
> Over: every concept in one flat list.

**It does not list the files of its folder.** The folder already shows them. It names the core concepts in a sentence, because the folder does not show which ones are core.

**It names the source of a term only when that adds something.** The line brings in a rule the docs do not state, or it says where the docs differ from the source.

Template:

````markdown
---
status: draft
---

# <Product name>

## Purpose

<One sentence: what the product lets its user do, in the person's words.>

## Story

<One or two short paragraphs with named people. It walks the path that makes the product what it is, from the first action to the result.>

## Core

<One or two sentences that name the core concepts and what they do together. Without the core there is no product. The rest can be removed and the core still works.>

## Between concepts

[between-concepts.md](between-concepts.md) holds what must be true when concepts meet. The requirements that make this product what it is:

- <A requirement the person named as one the product cannot lose.>

## Where the terms come from

- **Concept**: from Daniel Jackson, "The Essence of Software". A concept has one purpose, stands alone, and names no other concept. Unlike Jackson, what holds between concepts is written as requirements in sentences, not as synchronizations.
````

## Format

**A heading names a section. Bold marks only the lead of a list item. Parallel items are a list.**

## Status

**The front matter of each doc carries `status`.** It is `draft` until the person agreed to every line in the doc, and `agreed` after that.

## Keep the docs true

**A change to product behavior changes these docs in the same pull request.**

**Before adding an action, read every requirement in `between-concepts.md` and decide which ones cover it.**

**When the code and a doc disagree, the doc is right.** Fix the code, or ask the person to change the doc.

**When a change needs behavior that no doc states, stop and ask the person.**

## What stays out

How the product is built, how it is run, the state of the work, and how the screens look. What a screen lets a user do or undo is behavior, and it stays in.

# Template: the doc of one component

Each component of a product gets one doc with the six sections below. Plain text says what goes into a section. Nothing in this template is copied into a doc, and the part "For the whole doc" is not one of the six sections. The examples are from the doc of a component named Sessions, which keeps track of who is signed in.

## For the whole doc

- **A doc says what should be true, not what the code does today.** A line that the code does not keep yet ends with "Not yet true". A line that no test checks fully ends with "Partly checked".
- **Every item opens with one bold sentence that states its point.** A surprising line gets one real case after it. A plain line gets nothing more. Surprising: "A person can be signed in twice on one device." Plain: "A session's id never changes."
- **A thing is said once, in the section where it belongs.**
- **Three things stay out.** What another component does, the state and the history of the work, and names that the code already shows, such as field names.

## Purpose

What the component is for, in one or two sentences.

Example: "Sessions keeps track of who is signed in on which device, and it ends a session when the person or the product asks for it."

## Concepts

The words that a user or another component meets, as a story and then a table. A word that only a builder needs goes under Design decisions.

The story is told one concern at a time: each paragraph opens with a question that any design for this problem must answer, in bold, and then tells the words that answer it. Each word is in bold where the story first uses it. A component so simple that each question would hold one word has no questions.

The table has the columns "Word" and "What it is", with one row per word. A row says what the word means from what the user or the other component sees, not how it is built.

Example of a paragraph: "**How does a session end?** A **session** ends when the person **signs out**, or when it **expires** after thirty days without use. The person can also end all their sessions at once, for example after losing a phone."

Example of a row: "Expires: A session expires when nobody used it for thirty days. The person then signs in again, and nothing else is lost."

## Constraints

What must always hold about the things in Concepts. There are few, and each says one thing. A constraint is written from the Purpose and the Concepts, not from the code and not from an older doc. A rule for builders goes under Design decisions.

Example: "**An ended session never works again.** Case: a request made with a session that was signed out is answered with nobody, also before the session would have expired."

## Behavior at the edges

What code outside the component can rely on: what it offers, what it answers, and what happens when something fails. The lines are numbered. A number is the id of its line and is never given to another line.

Example: "1. **It answers who is signed in for a request, or nobody.** Nobody is an answer and not an error. Partly checked: a test covers a signed-out session, and none covers an expired one."

## What it uses

Each part that the component depends on, what it uses of that part, and why. It uses no part that is not listed. The common layer that every part uses, such as storage, is not listed.

Example: "**Accounts.** Sessions asks it whether a person still exists, so that a deleted person's sessions end."

## Design decisions

How the component is built, in three parts: Chosen, Decided against, and Accepted limits. Each entry has its reason or its cost. An entry goes in only where an agent would likely choose otherwise and a wrong choice is costly to undo. For most components this section is short or empty.

Example of a chosen design: "**The session is kept on the server, and the cookie holds only its id.** Ending a session then works at once."

Example of a design decided against: "**A token that proves by itself who is signed in.** It cannot be ended before it expires."

Example of an accepted limit: "**Every request reads the session from storage.** That is one read more per request."

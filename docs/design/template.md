# Template: the doc of one component

This is the template for the one doc that each component of Rome gets, such as Connections. Plain text says what goes into a doc that is written from the template. Nothing in this template is copied into a doc. Every item in a section starts with a lead in bold: one sentence that states the point of the item. A line that the code does not keep yet, or that no test checks fully, says so at its end, with "Not yet true" or "Partly checked". *Text in italics is a comment about the template: how a section relates to the one before it, and why it is in the doc. A comment does not go into a doc.*

A reader without context gets each line on the first read. A surprising line gets one more sentence, either what the thing is for or a case. A plain line gets nothing more. Surprising: "Two accounts exist for one email address." Plain: "A person's id never changes."

## Purpose

What the component is for, in one or two sentences.

Example: "Connections holds the access that the guardian gave Rome to external accounts and to their own devices, and it translates between each platform and Rome."

*Relation to the section before: Every later section spells it out.*

*Why it is in the doc: It tells a reader what the component exists to do. A line in a later section that does not serve the purpose is in the wrong doc.*

## Concepts

The words of the component and what each one means. They are the words that the guardian or another component meets. A word that only a builder needs goes under Design decisions. First a short story, in one to three paragraphs, that uses every word once and shows how the things fit together and how they change over time. Each word is in bold where the story first uses it. Then a table with the columns "Word" and "What it is", with one row per word and its meaning on a real case. A row tells the meaning from what the guardian or the other component sees, not from how the component is built. A meaning is said once, in its own row, and no other row and no later section says it again.

Example of the story: "The guardian **connects** an **account** by picking a **kind** of connection and giving Rome access. The **connection** then reaches that one account. It is **working** until the platform stops accepting that access. Then it is **broken** until the guardian **reconnects** it, and it ends when the guardian **disconnects**."

Example of a row: "Working, broken: A connection is working while the platform accepts the access that the guardian gave, and Rome can hear and speak through it. It is broken when the platform stops accepting it, as when someone changes a Feishu app's secret, and Rome can do neither."

*Relation to the section before: Purpose says what the component is for. Concepts names the things it does that with.*

*Why it is in the doc: Every later section uses only these words, and a constraint cannot be read without them. An agent that knows a word uses it in the code and does not make a second word for the same thing.*

## Constraints

What must always be true about the things in Concepts, and what must never happen. A constraint holds whatever happens, and it is a decision that a person made. There are few. Many constraints are a sign that the design has a flaw, or that an exception should be split from the general case.

A constraint is written from the Purpose and the Concepts: how two concepts relate, who may change a thing, and what the purpose demands. It is not copied from an older doc and not read off the code. A line from an older doc is a test case: the constraints should decide it.

Each constraint says one thing. It is a lead in bold, at most one more sentence, and one real case. When several behaviors share one idea, they are written as one general constraint, such as "A connection does what was asked, or it refuses and says why."

A case that the constraints cannot decide is a question about the design. It is worked through with the owner, and it does not become a new line by itself. What Behavior at the edges says is not written again here, and a rule for builders goes under Design decisions.

Example: "**One connection, one account.** A connection never moves to another account, and an account never has two connections. Case: connecting a Telegram bot that Rome already reaches is refused."

*Relation to the section before: It uses only the words from Concepts. Concepts says what the things are, and Constraints says what must hold between them.*

*Why it is in the doc: This is what the code cannot tell a reader. The code shows what is, and a constraint says what ought to be. A reviewer holds a change against these lines.*

## Behavior at the edges

What code outside the component can rely on: what it offers, what it answers, and what happens when something fails. The lines are numbered. A number is the id of its line, so that a test or another doc can point to it, and a number is never given to another line.

Example: "**It delivers a chat's messages in order and at least once, and a repeat has the same id.** Partly checked: `adapter-conformance.ts` checks order where a kind has groups and lookups."

*Relation to the section before: Concepts and Constraints describe the component from the inside. This section is the view from the outside: the guarantees that other code depends on. What is said here is not written again as a constraint.*

*Why it is in the doc: The users and the maintainers of the component both need to know where its border is. When a change needs something that this section does not name, the agent stops and asks.*

## What it uses

What the component takes from other parts: each part it depends on, what it uses of that part, and why that dependency is reasonable. Each item starts with the name of the other part, and then says how this component uses what in it. It uses no other part that is not listed. The common layer that every part uses, such as storage, is not listed. Who uses the component is not listed here. That is in the doc of the part that uses it.

Example: "**Apps.** Connections uses its action contract to offer each kind's tools to agents, so every tool is offered and approved in the same way."

*Relation to the section before: Behavior at the edges is what other parts get from the component. This section is what the component takes from other parts.*

*Why it is in the doc: An unusual dependency between two parts is often a sign of a bad design or of an abstraction that leaks. A reason next to each dependency makes a new one easy to see, and an agent that needs a part that is not listed stops and asks.*

## Design decisions

The decisions about how the component is built that an agent must follow. There are three kinds: a design that was chosen, a design that was decided against, and a limit that was accepted. The section has one part for each kind: Chosen, Decided against, and Accepted limits. Each entry has its reason or its cost. A word that only a builder needs, such as "grant", is explained here.

An entry goes in only when all three are true: the sections above leave more than one design open, an agent would likely pick another one, and a wrong pick is costly to undo because other parts build on it. For most components this section is short or empty.

Example of a chosen design: "**A reconnect makes a new grant, and a renewal keeps it.** What the guardian allowed under one grant ends with that grant."

Example of a design that was decided against: "**A sign-in to Rome as a connection.** A guardian who disconnects an account expects to keep signing in."

Example of an accepted limit: "**A message may arrive twice.** A platform can send the same event again, and the repeat has the same id."

*Relation to the section before: The sections above say what must hold. They leave more than one way to build it, and this section picks among them.*

*Why it is in the doc: It makes the design space smaller for an agent. The owner prefers one design among those that the sections above allow, and an agent cannot guess which. A settled question is not argued again. An agent does not "improve" the code back to a rejected design, and does not try to remove a limit that was accepted.*

## What stays out

*What no section of a doc holds. This part does not become a section of a doc.*

- *What another component does. It belongs to the doc of that component.*
- *The state of the work, the past, and how to do a task. The one exception is the mark at the end of a line, "Not yet true" or "Partly checked".*
- *Names that the code already shows, such as tool names and field names.*
- *A choice for one place, such as the label of one button.*

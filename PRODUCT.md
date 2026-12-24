# Product

<!-- impeccable:product-schema 1 -->

How to decide what Rome's product does and how it feels to use. Read this before you add, change or remove something that a person sees or does. Each principle takes a side, and its case is a real decision made for Rome.

## Platform

web

The dashboard, the desktop shell and Rome Apps are web surfaces. The iOS app also follows [`ios/DESIGN.md`](ios/DESIGN.md).

## Users

**Design for a team whose people are not technical.** They share one Rome, hand it work and judge it by the result. They know their customers, orders and calendar. They do not know what a token, a webhook, an MCP server or an agent trace is, and using Rome must not require it.

- The **guardian** owns the Rome, and **members** are the rest of the team. Members do almost everything the guardian does ([access](docs/product/access/README.md)). A **visitor** opens one shared app and needs to know nothing about Rome.
- **Builders** write apps, read code and self-host. They get their depth one step further in, such as a trace behind a link. When the two groups need different things on one screen, the team that is not technical wins.

## Product Purpose

Rome does the work a person hands over, and keeps what it learned as tools for the next task ([`VISION.md`](VISION.md)). The person owns everything that builds up. They can inspect it, correct it and take it with them.

## Product Principles

### 1. Start from the person's job, not from how Rome is built

Before you design a screen or a step, write one sentence: who is here, what they want to get done, and how they know it is done. Keep what serves that sentence. What exists today is evidence, not the answer, and the same holds for what other products do.

**Check:** a person who never saw the code could explain every group, word and order on the screen.

> **Case.** Settings listed services in two groups, by the technology that connects them. A person who looks for Gmail does not know which group it is in. Now there is one list.

### 2. Build for a need that someone has

"It could happen" is not a need, and neither is a line in a plan or a finding from a review. Name the person who hits the problem and what it costs them. Without one, leave it out and say so. When you want to add something that nobody asked for, state what it costs and ask first.

**Check:** each new behavior in the diff traces to the request or to a problem someone met.

> **Case.** A review found that two browser tabs could disagree about a sign-in in progress. The fix grew over nine review rounds until the page tracked sign-ins across tabs. Nobody had met the problem, so the change was closed.

### 3. Decide for the person

A setting hands our decision to someone with less information than we have. Add one only when the right answer differs between people and only the person knows it. Otherwise pick one behavior and make it good.

**Check:** for each new setting, name two people who need different values, and why Rome cannot tell them apart. If you cannot, choose the value yourself.

> **Case.** With two accounts on one service, the usual move is to let people name each connection. Rome shows the account that the service reports, so there is nothing to name and nothing to keep up to date.

### 4. One idea, without exceptions

Make things that do the same job for the person behave the same, however different they are inside. When a rule needs an exception, look for the wrong idea behind the rule before you write the exception. Use words the person already knows, with one word for each thing.

**Check:** the behavior fits in one sentence without "except" or "unless".

> **Case.** A phone reported what it could do, and a computer was reached through a shell command. To the person both are devices that Rome can use. Rome now treats both as one thing, and the difference stays inside the device's own software.

### 5. Every element earns its place

A page answers one question. Rows of one kind show the same facts, in the same order and the same style, so every row says its state and not only the rows with a problem. Whatever does not fit that shape goes to the detail page. Show a fact once: a name beside an icon does not repeat what the icon says.

**Check:** remove each element in turn. If the person can still do the job, leave it out.

> **Case.** One service's settings page held its introduction, its accounts and its chat rules together. Each part was correct, and the page was still hard to use, because it answered three questions at once.

### 6. Carry the work through to its result

People come to Rome with a task, mostly in chat. Meet the need there: offer the missing step inside the task, then continue the task. Settings is where people go for a second look, to fix trouble and to turn things off. A step that succeeded for the system is not the end for the person.

**Check:** follow the flow from the person's first sentence to the result they wanted. Every stop on the way tells them what to do next.

> **Case.** A chat app shows "Connected", and the person does not know what to do with it. The design therefore counts setup as done when they have said something to Rome there and Rome has answered, and its last step says where to try it.

### 7. Tell the truth, and name the next step

Say what happened, why, and the one thing that fixes it. Put what is broken first. Before an action that reaches other people or cannot be undone, say what it will change. When you simplify, keep every fact that changes what the person does next.

**Check:** two causes with different fixes never share one message.

> **Case.** A simplification reduced a phone's abilities to on and off. When iOS had denied the calendar, Rome told people to turn on a switch that was already on. The reason came back: "switched off" and "not allowed by the system" lead to different places.

### 8. Do not change what people rely on without asking

A better design for new people is not permission to change how Rome behaves for the people who use it today. Work out who notices the change and what they lose. If someone loses something, the person who owns the product decides before the code ships.

**Check:** the PR says what an existing person will notice, or that they will notice nothing.

> **Case.** A design cut the chat settings from five to two. People who had set the other three would have seen Rome behave differently, so the design was changed to keep today's behavior.

## When principles conflict

The earlier line wins.

1. The person knows the truth and what an action will change (7).
2. People keep what they rely on (8).
3. The person gets the job done (1, 6).
4. The product stays small and consistent (2, 3, 4, 5).

For example, a page gets a line longer when the line tells the person how to fix a failure.

## When nothing here decides

- What Rome does today for its user is in [`docs/product/`](docs/product/writing-guide.md). When a change needs behavior that no doc states, ask, as that guide says.
- When the choice is easy to change later, take the option with the fewest new things for the person to learn, and name the choice in the PR.

Other questions have their own home: words on screen in [`docs/ui/VOICE.md`](docs/ui/VOICE.md) and [`docs/ui/secondary-text.md`](docs/ui/secondary-text.md), looks in [`DESIGN.md`](DESIGN.md), terms in [`docs/domains/`](docs/domains/README.md) and [`docs/concepts/`](docs/concepts/index.md).

## Accessibility & Inclusion

- New UI meets WCAG 2.2 AA, with touch targets of 44 to 48px on compact surfaces.
- Every action works by keyboard, touch, mouse, pen and assistive technology. Hover, long-press, right-click, drag and shortcuts are never the only way.
- Motion respects `prefers-reduced-motion`, and nothing depends on motion.
- Layouts hold both English and Simplified Chinese.

## Changing this file

Add a principle only when it changed a real decision and a careful person could get it wrong without it. Remove one that everybody follows without reading it. Never invent customers, quotes or numbers as evidence.

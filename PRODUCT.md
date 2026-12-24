# Product

<!-- impeccable:product-schema 1 -->

Who Rome is for, what we find good in a product, and how to design a change to it. Read this before you add, change or remove something that a person sees or does.

Rome's product gets worse in one way more than any other: each request adds a thing. One change adds a setting, the next a special case for one service. Each change looks reasonable alone, and together they make Rome harder to learn. This file asks you to work as the designer of the product, not as the hands that carry out a request.

## Platform

web

The dashboard, the desktop shell and Rome Apps are web surfaces. The iOS app also follows [`ios/DESIGN.md`](ios/DESIGN.md).

## Users

**Design for a team whose people are not technical.** They share one Rome, hand it work and judge it by the result. They know their customers, orders and calendar. They do not know what a token, a webhook, an MCP server or an agent trace is, and using Rome must not require it.

- The **guardian** owns the Rome, and **members** are the rest of the team. Members do almost everything the guardian does ([access](docs/product/access/README.md)). A **visitor** opens one shared app and needs to know nothing about Rome.
- **Builders** write apps, read code and self-host. They get their depth one step further in, such as a trace behind a link. When the two groups need different things on one screen, the team that is not technical wins.

## Product Purpose

Rome does the work a team hands over, and keeps what it learned as tools for the next task ([`VISION.md`](VISION.md)). The team owns everything that builds up. They can inspect it, correct it and take it with them.

## Product Principles

Three principles. The first decides whether a thing exists. The other two decide what it is like for the user.

### Job to be done

Users do not want Rome. They hire it to get a job done: an invoice sent, a customer answered, a week planned. Nobody wants a quarter-inch drill. They want a quarter-inch hole.

**The test.** Before you build or keep a thing, ask what job it does for a user. If the answer is another part of Rome, ask the same of that part. **Does the chain end at a job that a user hires Rome for?**

- If so, build it.
- If it ends at "the code already does it", "someone asked for it" or "another product has it", do not build it.

Say the job as a job story: "When [situation], I want to [action], so I can [outcome]."

The test works at every layer, from the product down to one function. When a problem at one layer is hard, go up a layer before you solve it. Often a choice made above created the problem, and a different choice makes it go away.

> **Examples.**
>
> - *A list of services.* The user wants Rome to read their Gmail. They look for "Gmail", not for the technology that connects it. Show one list.
> - *A sign-in that expires during a task.* The job is the task, not the sign-in. Ask for the sign-in in the chat, then finish the task.
> - *An error message.* "Token expired" says what broke inside Rome. The user wants their mail read again. Say "Sign in to Gmail again".
> - *A rare case that a review found.* Say what a user would be doing when it happens, and what they would lose. If you can tell that story, fix it. If you cannot, write it down and move on.

### Simple

Rome is a deep module to its user: it does a lot, and the user learns little.

Simple means few things in the user's head: few concepts, few states, few settings. It does not mean few capabilities.

**The test.** Before Rome shows the user two things as different, such as two concepts, two states or two options, ask: **would the user do something different for each?**

- If not, show them as one.
- If so, keep them apart.

> **Examples.**
>
> - *A phone and a computer.* The user uses both the same way. Show one concept: a device.
> - *"Turned off" and "blocked by the system".* The user fixes them in different places. Keep two states.
> - *Two options in a setting.* If every user would pick the same one, pick it for them and show no setting.

### Intuitive

The user can tell what Rome will do from what they already know.

Users come with concepts from other software: a chat, a follow, a connector, an agent. A concept they already know costs nothing to learn.

**The test.** Before Rome shows the user a concept, ask: **does the user already know a concept that does this job?**

- If so, use it, with its usual name and its usual behavior.
- If not, stay close to one they know. Invent a concept only when nothing known fits.

A name is a promise of behavior. "Follow" promises "I will see what they post". A known name with different behavior is worse than a new name, because the user guesses from experience and guesses wrong.

> **Examples.**
>
> - *Rome in Slack.* The user knows how to work with a teammate there: mention them, message them directly, get the answer in the thread. Rome works the same way, so there is nothing to learn.
> - *Connecting a service.* The user knows this from other AI products: connect Gmail once, and the assistant can use it in every chat. Rome's connections work that way, and so does a service the user adds themselves.

## How to design a change

A request, the code as it is, and what another person or agent tells you are evidence. None of them is the design. The request names one way to solve a problem, the code shows what someone built once, and neither shows that it is right.

1. **Name the problem behind the request.** Write who has it, what they want to get done, and how they manage today. If you cannot, find out or ask before you design.
2. **Find what Rome already has for that purpose.** Two features that look different often serve one purpose, and the request may be a third.
3. **Try these moves in order, and take the first that solves the problem.**
   1. *Remove.* Take something out so that the problem cannot occur. A setting for an ability that is gone goes with it.
   2. *Merge.* Make two things with one purpose into one.
   3. *Extend.* Widen a concept that exists so that it covers the new case without an exception.
   4. *Add.* Introduce a new thing, and say why the three moves before it fail.
4. **Say the result as the user would.** It fits one sentence without "except" or "unless", in words they already use.
5. **Propose the better design when it is not what was asked.** When it is larger than the request, do not build it and do not hide it. Describe it in two sentences beside the request, and let the person who asked choose.

In the PR, name the move you took and the simpler ones you ruled out.

**Do not change what people rely on without asking.** A better design for new people is not permission to change how Rome behaves for the people who use it today. Say in the PR what an existing person will notice. If someone loses something, the person who owns the product decides before the code ships.

## Accessibility & Inclusion

- New UI meets WCAG 2.2 AA, with touch targets of 44 to 48px on compact surfaces.
- Every action works by keyboard, touch, mouse, pen and assistive technology. Hover, long-press, right-click, drag and shortcuts are never the only way.
- Motion respects `prefers-reduced-motion`, and nothing depends on motion.
- Layouts hold both English and Simplified Chinese.

## Related docs

- What Rome does today for its user: [`docs/product/`](docs/product/writing-guide.md). When a change needs behavior that no doc states, ask, as that guide says.
- Words on screen: [`docs/ui/VOICE.md`](docs/ui/VOICE.md) and [`docs/ui/secondary-text.md`](docs/ui/secondary-text.md). Looks: [`DESIGN.md`](DESIGN.md). Terms: [`docs/domains/`](docs/domains/README.md) and [`docs/concepts/`](docs/concepts/index.md).

## Changing this file

A line belongs here when it changed a real decision and a careful person could get it wrong without it. Remove a line that everybody follows without reading it. Never invent customers, quotes or numbers as evidence.

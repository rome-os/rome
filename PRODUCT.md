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

What we find good in a product. Two qualities come before all others. A design that lacks one of them is not finished, however well it is built.

### Simple

Simple means that the person has few things to learn: few concepts, few settings, few pages, and no exceptions. Count them in the person's head, not in the code. Rome takes on the complexity so that the person does not have to.

- **Add nothing that the purpose can do without.** Name the real case in which a person fails without the new thing. "It could happen", a line in a plan and a finding from a review are not such a case.
- **One rule for every service.** Rome connects many outside services, and they differ. Decide first what a person gets from any service, in one sentence. A service then fits the sentence, or it lacks the feature. It does not get a rule of its own. When a rule needs an exception, the idea behind the rule is wrong, so correct the idea.
- **Decide for the person.** A setting hands our decision to someone who knows less than we do. Add one only when the answer differs between people and only the person knows it.
- **Every element earns its place.** A page answers one question. Rows of one kind show the same facts in the same order. Remove each element in turn, and keep only those the job fails without.

> **Case.** A phone reported what it could do, and a computer was reached through a shell command. To the person both are devices that Rome can use. Rome now treats both as one thing, and the difference stays inside the device's own software.

> **Case.** With two accounts on one service, the usual move is to let people name each connection. Rome shows the account that the service reports, so there is nothing to name and nothing to keep up to date.

### Intuitive

Intuitive means that the person can tell what Rome will do from what they already know.

- **Use concepts and words the person already has.** Take them from daily life and from the products they use, with one word for each thing. A concept that confuses people is wrong, however clean it is in the code.
- **Follow the person's job, not Rome's structure.** Groups, order and names on a screen come from what the person wants to get done. A person who never saw the code could explain each of them.
- **Carry the work through to its result.** People come with a task, mostly in chat. Offer the missing step inside the task, then continue the task. A step that succeeded for the system is not the end for the person.
- **Tell the truth, and name the next step.** Say what happened, why, and the one thing that fixes it. Two causes with different fixes never share one message.

> **Case.** Settings listed services in two groups, by the technology that connects them. A person who looks for Gmail does not know which group it is in. Now there is one list.

> **Case.** A simplification reduced a phone's abilities to on and off. When iOS had denied the calendar, Rome told people to turn on a switch that was already on. Simple must not cost the person the fact that tells them what to do next.

## How to design a change

A request, the code as it is, and what another person or agent tells you are evidence. None of them is the design. The request names one way to solve a problem, the code shows what someone built once, and neither shows that it is right.

1. **Name the problem behind the request.** Write who has it, what they want to get done, and how they manage today. If you cannot, find out or ask before you design.
2. **Find what Rome already has for that purpose.** Two features that look different often serve one purpose, and the request may be a third.
3. **Try these moves in order, and take the first that solves the problem.**
   1. *Remove.* Take something out so that the problem cannot occur. A setting for an ability that is gone goes with it.
   2. *Merge.* Make two things with one purpose into one.
   3. *Extend.* Widen a concept that exists so that it covers the new case without an exception.
   4. *Add.* Introduce a new thing, and say why the three moves before it fail.
4. **Say the result as the person would.** It fits one sentence without "except" or "unless", in words they already use.
5. **Propose the better design when it is not what was asked.** When it is larger than the request, do not build it and do not hide it. Describe it in two sentences beside the request, and let the person who asked choose.

In the PR, name the move you took and the simpler ones you ruled out.

**Do not change what people rely on without asking.** A better design for new people is not permission to change how Rome behaves for the people who use it today. Say in the PR what an existing person will notice. If someone loses something, the person who owns the product decides before the code ships.

When simple and intuitive pull apart, the person's next step wins: a page gets a line longer when the line tells them how to fix a failure.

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

# packages/core/src/connections/

What Connections promises. Code inside and outside this folder keeps each promise. "Not yet true" means the code breaks it today and nothing checks it.

1. It offers only what [`index.ts`](index.ts) exports: connect, fix and disconnect with state changes, a message arrived, a command arrived and a way to answer it, send as the account, each kind's tools, what can be watched with each watched event, and what an account holds, listed, searched and read by id ([`pull.ts`](pull.ts)). Not yet true.
2. Of `apps/`, it uses only the action contract, to offer each kind's tools. Not yet true.
3. Only the kind that made a message's `raw` reads its shape. A platform fact a kind exposes gets a named field. Not yet true.
4. It delivers a chat's messages in order and at least once, and a repeat has the same id. Partly checked: [`adapter-conformance.ts`](../test/kit/im/adapter-conformance.ts) checks order where a kind has groups and lookups.
5. It reports what the platform said and decides nothing from it, when an account connects as when a message arrives. The text is what the sender wrote, with nothing added. It reports every message the platform delivered and leaves none out. Not yet true for Feishu messages with only media and no text, and for Discord system notices. It names an account by the platform's id, and who the account belongs to is for Rome to work out. A message that is only mentions and a command, such as `/stop`, reports the bare command as its text, with the mentions kept in `mentions`: that is reporting, not deciding. Partly checked: [`reports-facts.test.ts`](reports-facts.test.ts) bans the addressing and bot fields. The rest is checked by review.
6. Code outside this folder never gets a service. It asks the registry for five facts of one (`serviceOf`), and the chat part and Settings for its messaging adapter (`messagingOf`). Partly checked: `pnpm lint:services` finds the type and the registry's `wholeService` by name.

## What a service answers

[`service.ts`](service.ts) is all that the connection layer asks of a service. Each service implements exactly that, and it is registered with up to two contracts that others declare: [`MessagingAdapter`](messaging/adapter.ts), for a kind that people chat on, and [`MailReader`](mail-reader.ts), for one that keeps mail. A service the person added is registered with `kept` too, which reads the address and tools of each account. A sign-in answers one `Access`. The connection layer stores it and hands it back whole as `Held` ([`types.ts`](types.ts)), so a service reads no stored profile and stores no account.

The words come from [`docs/design/connections.md`](../../../../docs/design/connections.md).

## Playbook

- When a change needs something from Connections that the six promises do not name, stop before writing it and ask the person. The answer is one of three: the promise grows, the use is removed, or the thing moves out of Connections.
- When a change seems to need a new member on `Service`, `Access` or `Held`, stop before writing it and ask the person. It qualifies only when it can mean something for any service and nothing already declared says it. A new interface that every service still fills is not a way around this. Otherwise it is one of these:
  - It follows from something already declared, so nothing is added.
  - It is what one part of Rome asks of some services, with behavior of its own: that part declares a contract, given at `register`.
  - It is Rome's decision, not the service's fact: a table in the part that decides, such as `WITHHELD` in [`offered-kinds.ts`](../api/offered-kinds.ts).
- When shared code here needs to know which service it has, the service answers it through a member it already has. `pnpm lint:services` fails when shared code names a service.

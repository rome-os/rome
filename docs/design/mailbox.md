# Mailbox

## Purpose

The mailbox lets a Rome that the internet cannot reach receive calls from outside. Rome Cloud holds each call until the Rome takes it, and the Rome hands each call to the part it is for.

## Concepts

**How does a call reach a Rome that nobody can dial?** Rome Cloud keeps one **mailbox** for each Rome, at a public **address**. A **sender** makes a **call** to that address, and the mailbox **holds** the call. The Rome **drains** its mailbox: it dials Rome Cloud itself and takes the held calls, oldest first. A Rome that was asleep takes its calls when it wakes.

**Which part of Rome is a call for?** A **consumer** is a kind of connection or an app. Each consumer has a **route**, which is an address under the mailbox's address. Rome gives a route's address to the sender that the consumer expects, and a call made to that address goes to that consumer.

**When is a call finished?** The consumer **answers** each call: accepted, refused, or not now. Rome hands a call that got "not now" to the consumer again later. Rome **acknowledges** a call to the mailbox once the call is safe with Rome, and the mailbox then forgets it.

| Word | What it is |
| --- | --- |
| Mailbox | The place in Rome Cloud that receives calls for one Rome and holds them until that Rome takes them. |
| Address | The public URL of a mailbox. Whoever has it can make a call to the mailbox. |
| Sender | Whoever makes a call: a platform such as LINE or GitHub, or the part of Rome Cloud that runs an official app, such as Rome's Slack app. |
| Call | One HTTP request that a sender made to a mailbox: its method, address, headers and body, kept as sent. |
| Hold | The mailbox stores a call and tells the sender so. The call stays until Rome acknowledges it. |
| Drain | Rome takes the held calls from its mailbox, oldest first. |
| Consumer | The part of Rome that a call is for: a kind of connection or an app. |
| Route | An address under the mailbox's address that belongs to one consumer, such as the address Rome gives LINE for a LINE connection. |
| Answer | What a consumer says about a call. Accepted: the consumer has it. Refused: the consumer will never take it. Not now: hand it over again later. |
| Acknowledge | Rome tells the mailbox that a call is safe with Rome. The mailbox forgets the call. |

## Constraints

**A call that the mailbox holds is not lost before its consumer answers accepted or refused.** Case: a consumer that answers "not now" for an hour still gets the call. Not yet true: Rome drops a call after two minutes of "not now", and the sender does not send it again.

**A consumer gets the calls of its route in the order that the mailbox held them.**

**A consumer never delays the calls of another consumer.** Case: Slack calls wait while the guardian approves Rome's Slack app, and mail and Discord calls keep arriving. Not yet true: all calls wait behind the oldest unanswered one, whichever consumer it is for.

**Only the route decides which consumer gets a call.** The headers and the body of a call never decide. Not yet true: the headers decide for Slack, Discord, mail, GitHub and Google.

**A route has one consumer.**

**A consumer can get the same call more than once.** A consumer therefore recognizes a call that it already has.

**The mailbox never reads a call.** Only the consumer can tell whether the sender is who it claims to be. See [the relay does not verify senders](../adrs/provider-agnostic-relay-over-edge-verification.md).

**A sender never waits for Rome.** The sender hears that the mailbox holds the call, and never what the consumer answered. Case: a platform that reads an answer from the response, as Slack does when it checks a URL, calls Rome Cloud and not the mailbox.

## Behavior at the edges

1. **A sender hears "held" only after the mailbox stored the call.** It hears "try later" when the mailbox holds 1,000 calls or the sender calls too fast. It is refused when the call is larger than 1 MiB or Rome Cloud never made that address.
2. **A consumer declares its routes, and Rome answers each route's address.** A kind of connection declares its routes with the kind. An app declares them in its manifest, and they sit under the app's own name. Not yet true: the wiring names Slack, Discord and LINE, and one app gets every other call.
3. **Two consumers that declare the same route fail when Rome starts.** Not yet true.
4. **A consumer gets a call as the sender made it, with one mark that it came through the mailbox.** The mark tells the consumer that the call can be hours old. Rome removes from a call every mark that only Rome sets.
5. **A consumer that takes longer than 30 seconds has answered "not now".** Rome does not stop the consumer, so it can see the same call twice at one time.
6. **A call to a route that no consumer declares is refused and logged.** Case: a platform still calls the route of an app that the guardian removed.
7. **A consumer learns the address of its route from the mailbox.** There is no address while Rome is not linked to Rome Cloud.
8. **The guardian sees whether Rome drains its mailbox, how many calls it holds, and the last call that failed.**

## What it uses

**Rome Cloud.** It makes the mailbox, gives Rome the right to drain it, and holds the calls.

**Instance.** The mailbox proves to Rome Cloud which Rome asks, with the Rome's own sign-in to Rome Cloud.

**Connections.** The mailbox hands a call to the connections of the kind that declared the route.

**Apps.** The mailbox hands a call to the app that declared the route, as a request to the app's API.

## Design decisions

### Chosen

**The route is part of the address, because the address is the one thing every sender carries.** A platform accepts a URL for its webhooks and nothing else. Only a sender inside Rome Cloud can add a header.

**Rome stores a call before it acknowledges it, and then delivers each route's calls on their own.** One route's "not now" then holds only that route, and Rome can keep a call for as long as its consumer needs. The cost is one table and one delivery loop in Rome.

**Rome drains its mailbox whenever it has one.** No consumer has to ask for the drain to start. An idle drain costs Rome Cloud nothing while the mailbox sleeps.

**The mailbox in Rome Cloud answers the sender at once and never checks who it is.** See [the relay does not verify senders](../adrs/provider-agnostic-relay-over-edge-verification.md).

### Decided against

**Asking each consumer in turn whether a call is its own.** The order of the consumers then decides a tie, each consumer reads a call that may belong to another, and nothing fails at start when two consumers would take the same call.

**An app that passes calls on to core.** Mail for Rome's own email address then stops when the guardian removes the Connector app.

**One mailbox for each consumer.** It gives each consumer its own order with no table in Rome. It multiplies the mailboxes and the open drains that Rome Cloud pays for by the number of consumers.

**Holding all calls behind the oldest one, with a limit on "not now".** Each consumer then answers accepted for a call it cannot take, to spare the others, and the call is lost.

### Accepted limits

**An address that a sender already has keeps working.** A call to the mailbox's bare address goes to the Connector app, which is where Composio and GitHub send. A call that Rome Cloud marks as Slack or Discord goes to that kind until Rome Cloud calls the route's address.

**A call is at most 1 MiB, and a mailbox holds at most 1,000 calls.** A Rome that stays away longer than that loses what senders do not send again.

**One Rome drains one mailbox.** A second drain with the same right ends the first one.

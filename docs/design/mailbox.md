# Mailbox

*Not yet agreed.*

## Purpose

The mailbox gets each request that a service outside this Rome posts for it to the one part of Rome the request was posted for, also when the Rome cannot be reached from the internet or is stopped.

## Concepts

**Where does an outside service post when it cannot reach the Rome?** Each Rome has one **mailbox**. Its public side is at Rome Cloud, which the internet can reach. An outside service, such as LINE, GitHub or one of Rome Cloud's own gateways, posts a **request** there. The mailbox tells the service at once that it has the request, and holds it. The Rome connects out to Rome Cloud and fetches what the mailbox holds.

**Which part of Rome is a request for?** The mailbox has many **endpoints**. An endpoint is the mailbox's URL followed by a name. One part of Rome **opens** it and is its **receiver**. An outside service is set up with the endpoint of the part it posts for, for example as LINE's webhook URL. So the URL that a request was posted to says whom it is for, and nothing else in the request does.

**What if the receiver cannot take a request now?** The receiver answers each request with **taken** or **not yet**. A request answered "not yet" **waits**, and the mailbox hands it over again later. A request also waits while its receiver is not running, as while an app loads. Only the requests posted to the same URL wait behind it. All others go on.

**Can a receiver believe a request?** Anyone who knows an endpoint can post to it. The receiver checks the outside service's signature itself, and it expects a request to come twice.

| Word | What it is |
| --- | --- |
| Mailbox | The place where services outside this Rome post requests for it: the public side at Rome Cloud that takes them, with the side in Rome that hands them over. It holds HTTP requests, and it is not an email inbox. |
| Request | One HTTP request that an outside service posted to an endpoint: the path below the endpoint, the query, the headers and the body as they were sent, and the time the mailbox got it. |
| Endpoint | A URL of the mailbox that one part of Rome opened: the mailbox's URL followed by a name. Unlike a route of Rome's own API, nobody outside gets an answer from it. A request posted to a longer URL that starts with the endpoint belongs to that endpoint. |
| Open, close | A part of Rome opens an endpoint by name to become its receiver. The endpoint stays open across restarts until it is closed. |
| Receiver | The part of Rome that opened an endpoint and takes its requests, such as a [kind](connections.md) of connection or an installed app. |
| Taken | The receiver's answer that the mailbox never hands this request over again. The receiver also gives it for a request it throws away, such as one with a wrong signature. |
| Not yet | The receiver's answer that it cannot take the request now and wants it again later. It is a state the receiver expects, such as a connection that is starting, and not a failure. |
| Waits | A request waits from the moment the Rome fetched it until it leaves the mailbox. |

## Constraints

- **An endpoint has one receiver at a time.** Case: a second part of Rome that asks to open a name that has a receiver is refused.
- **The endpoint alone decides who gets a request.** The mailbox reads no header and no body to choose. Case: a request posted to LINE's endpoint that carries the header of Rome's Slack app goes to LINE's receiver, which throws it away.
- **A receiver gets the requests of one path in the order the mailbox got them.** A request is never handed over before an older request with the same endpoint and path has left the mailbox. Requests with different paths wait for nothing of each other. Case: a receiver that gives each of two Slack workspaces its own path below its endpoint keeps getting one workspace's requests while the other's wait.
- **A receiver that does not take its requests delays no other endpoint.** Case: Rome's Discord bot connection restarts and its requests wait. A request that GitHub posts in that time is handed over at once.
- **A request leaves the mailbox in four ways only.** Its receiver takes it. Its endpoint is not open. Its receiver failed on it five times. Or it waited too long: 24 hours since the Rome fetched it, or 1,000 newer requests wait at its endpoint. Case: a message that Discord delivers while the Discord bot connection restarts waits, and the connection gets it when it runs again.
- **Everything in a request is the outside service's, and the mailbox adds only the time.** The mailbox checks no signature. A request that reaches a receiver proves only that someone posted it to that endpoint.

## Behavior at the edges

1. **It opens an endpoint by name for the part of Rome that asks, and closes it when asked.** The name is one path segment. An endpoint that was open before a restart holds its requests until a part opens it again. Closing drops what waits there. Not yet true: no part opens an endpoint. The wiring picks the receiver from a request's headers, and one installed app gets every request that the wiring does not pick.
2. **It answers the URL of an endpoint, or that this Rome has no mailbox.** The URL stays the same for as long as the Rome keeps its mailbox. A Rome has no mailbox when it is not signed up with Rome Cloud and the guardian pasted none. Not yet true: it answers the mailbox's URL with no name, and Rome Cloud's gateways accept no other URL.
3. **It hands each request to the receiver of its endpoint.** While the receiver is not running, the request waits as if the receiver had answered "not yet".
4. **The receiver answers "taken" or "not yet", and anything else is a failure.** A receiver that throws, or does not answer in time, failed. The mailbox hands the request over again after a pause, and the fifth failure drops it. Not yet true: "not yet" and a failure are one thing, and a request that is not taken within 2 minutes is dropped. Until then it holds the requests of every other receiver.
5. **It drops a request posted to a name that is not open, and it writes that down.** The mailbox's URL with no name is not open. Case: a request for an app that the guardian uninstalled is dropped. Not yet true: Rome Cloud's gateways, Rome Cloud's mail and webhooks set up earlier post to the mailbox's URL with no name.
6. **It tells the outside service only whether the mailbox has the request.** The service never learns the receiver's answer. The mailbox refuses a request that is larger than 1 MiB, requests that come faster than the mailbox allows, and every request while it holds 1,000 that the Rome has not fetched. Case: LINE's Verify button gets a success from a Rome that has no LINE connection.
7. **It keeps what waits, and each open endpoint, across a restart of Rome.** Requests posted while the Rome is stopped or cannot connect are handed over when it connects again. Not yet true: Rome keeps nothing itself, and a request's 2 minutes start again after a restart.
8. **It answers how the mailbox stands.** It says whether this Rome is connected to Rome Cloud, and for each endpoint how many requests wait and which request it dropped last and why. Not yet true: it answers one count and one failure for the whole mailbox.

## What it uses

- **Instance.** The mailbox uses this Rome's identity toward Rome Cloud to get its mailbox and to renew its right to fetch from it.

## Design decisions

### Chosen

- **The name is in the URL's path.** A URL is the only thing that every outside service lets Rome set. LINE and GitHub take a webhook URL and nothing else, so a name in a header could not serve them.
- **Rome stores a request itself before it tells Rome Cloud that it has it, and hands requests over from its own store.** Rome Cloud gives the requests in one order and frees them only up to one point. A request left at Rome Cloud while its receiver is not ready would hold every newer request of every endpoint.
- **The path below the endpoint is the unit of order.** A receiver that serves several accounts then keeps them apart with a path, and opens nothing when an account comes or goes.
- **Rome Cloud checks no signature and knows no outside service.** [The decision record](../adrs/provider-agnostic-relay-over-edge-verification.md) holds the reasons.
- **Rome connects out to Rome Cloud, over one connection for all endpoints.** A Rome behind a home router can be reached in no other way, and Rome Cloud pays for each open connection.

### Decided against

- **Each part of Rome saying whether a request is its own.** Two parts can then claim one request, and the order they are asked in decides between them. A request that nobody claims needs one part that gets the rest, and only one part can be that.
- **The mailbox knowing each outside service's mark, such as a header.** Every new service then changes the mailbox.
- **One installed app that gets every request no part of core picks.** Rome's mail then stops when that app is uninstalled, and a second app cannot get requests.
- **One mailbox at Rome Cloud for each receiver.** Each receiver then needs its own connection out, and Rome Cloud makes a mailbox for every new receiver.
- **One order across all endpoints.** No receiver needs it, and it makes one receiver's trouble every receiver's delay.
- **Dropping a request at once when its receiver is not ready, to keep the others moving.** A message is then lost whenever a connection restarts.
- **Telling the outside service what the receiver answered.** The Rome may be stopped for hours, and the service would time out and post again.

### Accepted limits

- **Rome pays for a forged request.** It travels the whole way and is thrown away only by the receiver.
- **All endpoints of a Rome share what Rome Cloud allows one mailbox.** A flood to one endpoint makes Rome Cloud refuse requests for the others, by its limit on how fast requests come and, while the Rome is away, by the 1,000 requests it holds.
- **A request can reach its receiver twice.** The mailbox does not mark the repeat.
- **A request can be old when its receiver takes it.** The receiver decides from the request's time whether to still act on it.
- **A new mailbox means new endpoints.** After the guardian replaces the mailbox, an outside service posts to the old endpoint until it is given the new one.
- **Only one Rome fetches from a mailbox.** A second Rome that connects with the same right, as after a restored backup, ends the first one's connection.

---
status: draft
---

# Mailbox

## Purpose

The mailbox gets each request that a service outside this Rome posts for it to the one part of Rome the request was posted for, also while the Rome cannot be reached from the internet or is stopped.

## Terms

| Word | What it is |
| --- | --- |
| Mailbox | The place on the internet where outside services post requests for one Rome. It answers the outside service at once, holds the request, and the Rome fetches it from there. It holds HTTP requests, and it is not an email inbox. Each Rome has at most one. Below, `…/h/abc` stands for its URL. |
| Endpoint | The mailbox's URL followed by one name, such as `…/h/abc/line`. One part of Rome opens it, and only that part gets what is posted to it. A request posted to a longer URL, such as `…/h/abc/slack/T111`, belongs to the endpoint `…/h/abc/slack`. |
| Receiver | The part of Rome that opened an endpoint. |
| Request | One HTTP request that an outside service posted to an endpoint: the path below the endpoint, the query, the headers and the body as they were sent, and the time the mailbox got it. |

Example endpoints of one Rome:

| Endpoint | Who posts to it |
| --- | --- |
| `…/h/abc/line` | LINE, for each message a LINE user sends the connected LINE account |
| `…/h/abc/slack` | Slack, through the service that relays the events of Rome's Slack app. Each Slack workspace has its own path below the endpoint: `…/h/abc/slack/T111`, `…/h/abc/slack/T222`. |
| `…/h/abc/discord` | Discord, through the service that relays the events of Rome's Discord bot |
| `…/h/abc/connector` | Composio, for each event of a toolkit the guardian connected |

## Contract

1. `open` **Open an endpoint by name, and make the part of Rome that asks its receiver.** Not yet true: no part opens an endpoint. Today the mailbox picks the part from a request's headers, and one receiver gets every request that no header picks.
   - The name is one path segment, such as `line`.
   - An endpoint has one receiver. Case: while `line` is open, a second part of Rome that opens `line` is refused.
   - An endpoint stays open across a restart of Rome. Until its receiver opens it again after the restart, its requests wait.
   - Requires: the receiver opens its endpoint each time Rome starts.

2. `close` **Close an endpoint.** Not yet true.
   - The requests that wait at the endpoint are dropped. Case: a receiver that leaves Rome for good closes `…/h/abc/connector`, and the requests that wait there are dropped.

3. `endpoint_url` **Answer the URL of an endpoint, or that this Rome has no mailbox.** Not yet true: it answers the mailbox's URL with no name.
   - The URL stays the same for as long as the Rome keeps its mailbox.
   - A Rome has no mailbox while `mailbox` in the required interface answers none.

4. `post` **Take a request that an outside service posts to an endpoint's URL.** No check yet, except for the size limit, which rome-cloud's `webhook-relay/test/relay.test.ts` checks.
   - It tells the outside service only whether the mailbox has the request, and never what the receiver did with it. Case: LINE's Verify button gets a success from a Rome where nobody opened `line`.
   - It refuses a request larger than 1 MiB, requests that come faster than the mailbox allows, and every request while 1,000 wait that the Rome has not fetched.
   - It checks no signature and reads no header or body. A request keeps everything the outside service sent, and the mailbox adds only the time.

5. `request` **Hand each request to the receiver of its endpoint, and get its answer.** Not yet true, as each guarantee says.
   - Only the URL decides the receiver. Case: a request posted to `…/h/abc/line` that carries the header that marks Slack events goes to the receiver of `line`, which drops it because LINE's signature does not match. Not yet true: today that header sends it to Slack.
   - The receiver answers **taken** or **not yet**. Taken means: never hand this request over again. Not yet means: hand it over again later. Anything else, such as an error or no answer in time, is a failure. Not yet true: "not yet" and a failure are the same today.
   - A request that the receiver did not take is handed over again after a pause. While the receiver is not open in this run of Rome, its requests wait as if it answered "not yet".
   - A request with the same endpoint and path as an older one is handed over only after the older one has left the mailbox. Requests with different paths wait for nothing of each other. Case: the Slack workspace `T111` waits for the guardian's approval and its requests answer "not yet". The requests of `…/h/abc/slack/T222` keep arriving. Not yet true: today one order holds across the whole mailbox.
   - One receiver never delays another. Case: the receiver of `…/h/abc/discord` restarts, so its requests wait. A request that LINE posts in that time is handed over at once. Not yet true: today a request that is not taken holds every other request for up to 2 minutes.
   - A request can be handed over twice, also after "taken", and the mailbox does not mark the repeat.
   - A request leaves the mailbox in only four ways: its receiver answers "taken", its endpoint is not open, its receiver failed on it five times, or it waited too long. Too long is 24 hours since the Rome fetched it, or 1,000 newer requests waiting at its endpoint. Case: a message that Discord delivers while the receiver of `…/h/abc/discord` restarts waits, and the receiver gets it when it runs again. Not yet true: today a request that is not taken within 2 minutes is dropped.
   - A request posted to a name that is not open is dropped. The mailbox's URL with no name is not open. Not yet true: today every outside service posts to the URL with no name.
   - Requires: the receiver answers each request with "taken" or "not yet". It answers "taken" also for a request it throws away, such as one with a wrong signature.

6. `kept_across_restarts` **A request the mailbox has is not lost when Rome restarts or is stopped.** Not yet true: Rome keeps nothing itself, and a request's 2 minutes start again after a restart.
   - A request posted while the Rome is stopped, or cannot reach the internet, is handed over when the Rome runs again.

7. `status` **Answer how the mailbox stands.** Not yet true: it answers one count and one failure for the whole mailbox.
   - It says whether the Rome is fetching from its mailbox now.
   - For each endpoint, it says how many requests wait, and which request it dropped last and why.

## Required interface

- query `mailbox` **This Rome's mailbox URL and the right to fetch from it, or none.** Assumes: the right is renewed before it runs out, and only this Rome holds it. A Rome that fetches with the same right ends the other one's fetching.

## Decisions

### Chosen

- **The name is in the URL's path.** A URL is the only thing that every outside service lets Rome set. LINE and GitHub take a webhook URL and nothing else.
- **Rome stores a request before it tells the public side that it has it, and hands requests over from its own store.** The public side gives requests in one order and frees them only up to one point. A request left there while its receiver is not ready would hold every newer request of every endpoint.
- **The path below the endpoint is the unit of order.** A receiver that serves several accounts keeps them apart with a path, and opens nothing when an account comes or goes.
- **The mailbox checks no signature and knows no outside service.** [The decision record](../adrs/provider-agnostic-relay-over-edge-verification.md) holds the reasons.
- **Rome fetches from the mailbox over one outgoing socket for all endpoints.** A Rome behind a home router can be reached in no other way, and the public side pays for each open socket.

### Decided against

- **Each receiver saying whether a request is its own.** Two receivers can then claim one request, and the order they are asked in decides. A request nobody claims needs one receiver that gets the rest, and only one can be that.
- **The mailbox knowing each outside service's mark, such as a header.** Every new outside service then changes the mailbox.
- **One receiver that gets every request no other receiver picks.** Everything it passes on stops when it stops, and a second receiver of the same kind cannot get requests.
- **One mailbox for each receiver.** Each receiver then needs its own outgoing socket, and the public side makes a mailbox for every new receiver.
- **One order across all endpoints.** No receiver needs it, and it turns one receiver's trouble into every receiver's delay.
- **Dropping a request at once when its receiver is not ready.** A message is then lost whenever its receiver restarts.
- **Telling the outside service what the receiver answered.** The Rome may be stopped for hours, and the outside service would time out and post again.

### Accepted limits

- **Rome pays for a forged request.** It travels the whole way, and only the receiver throws it away.
- **All endpoints of a Rome share what the mailbox allows.** A flood to one endpoint makes the mailbox refuse requests for the others, by its limit on how fast requests come and, while the Rome is away, by the 1,000 requests it holds.
- **A request can be old when its receiver takes it.** The receiver decides from the request's time whether to still act on it.
- **A new mailbox means new endpoints.** After the guardian replaces the mailbox, an outside service posts to the old endpoint until it is given the new one.

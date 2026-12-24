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
| Owner | A part of Rome that outside services post to: a kind of connection, such as LINE, or an installed app. |
| Endpoint | The mailbox's URL followed by the owner's name: `…/h/abc/<kind>` for a kind of connection, `…/h/abc/apps/<app>` for an app. Nobody picks the name, so no two owners share one. |
| Path | The segments after the endpoint, such as `T111` in `…/h/abc/slack_app/T111`. The owner chooses them when it gives out a URL. Requests on one path keep their order. |
| Receiver | What an owner gives the mailbox to get its requests: one call that takes a request and gives an answer. |
| Request | One HTTP request that an outside service posted: its path, query, headers and body as they were sent, an id that is the same each time it is handed over, and the time the mailbox got it. |
| Answer | What a receiver says about a request. **Taken**: it has the request. **Rejected**: it will never take it, as for a wrong signature or an account that is not connected. **Not yet**: it cannot take it now and will later, as while its connection starts. |

Example endpoints of one Rome:

| URL | Owner | Who posts to it |
| --- | --- | --- |
| `…/h/abc/line/U1` | LINE | LINE, for each message to the LINE account whose bot user id is `U1` |
| `…/h/abc/slack_app/T111` | Rome's Slack app | Rome Cloud's Slack gateway, for each event of workspace `T111` |
| `…/h/abc/discord_app/G1` | Rome's Discord bot | Rome Cloud's Discord gateway |
| `…/h/abc/email` | Rome's own email address | Rome Cloud's mail service |
| `…/h/abc/github` | GitHub | Rome Cloud's GitHub gateway, for each event of a repository that Rome follows through its GitHub App |
| `…/h/abc/github/5a1c` | GitHub | GitHub, for each event of a repository where the connection `5a1c` made a webhook |
| `…/h/abc/gmail`, `…/h/abc/outlook` | Gmail, Outlook | Rome Cloud's Google and Microsoft gateways, when a connected mailbox changed |
| `…/h/abc/apps/connector/composio` | The Connector app | Rome Cloud's Composio gateway |

## Contract

The mailbox hands each request over at least once. A request comes again with the same id after Rome stops between a receiver's answer and the mailbox's record of it.

1. `url` **Answer the URL of an owner's endpoint, with a path below it, or that this Rome has no mailbox.** Not yet true for Rome's own email and the Connector app: they get the mailbox's URL with no name. Not yet true for LINE: every LINE connection gets `…/h/abc/line`, with no path below it.
   - The URL stays the same for as long as the Rome keeps its mailbox. Case: setup of the LINE account `U1` sets its webhook to `…/h/abc/line/U1` once, before its connection exists. A request LINE posts there before setup ends waits until it ends, and holds no other account. Not yet true: Connections rejects it, because LINE's setups hold nothing.

2. `post` **Take a request that an outside service posts.** No check yet, except for the size limit, which rome-cloud's `webhook-relay/test/relay.test.ts` checks.
   - It tells the outside service only whether the mailbox has the request, never what the receiver answered. Case: LINE's Verify button gets a success from a Rome that is stopped.
   - It refuses a request larger than 1 MiB, and requests that come faster than the mailbox allows.
   - It checks no signature. A request keeps what the outside service sent, less any header whose name starts with `x-rome-internal-`.

3. `request` **Hand each request to the receiver of its endpoint, and act on the answer.** Not yet true for a request to the URL with no name, as the lines below say.
   - Only the URL decides the receiver. Case: a request to `…/h/abc/line/U1` that carries the header Rome Cloud puts on Slack events goes to LINE's receiver, which rejects it on LINE's signature.
   - A URL that names no owner, or a name that is not plain, such as an encoded `/`, `..` or an empty segment, is dropped and never holds another request.
   - A request with the same endpoint and path as an older one is handed over only after the older one has left. Requests on different paths wait for nothing of each other. Case: workspace `T222` waits for the guardian's approval and its receiver answers not yet. Events of `T111` keep arriving.
   - A receiver that is slow, or never answers, holds only its own path. Case: Rome's Discord bot restarts and its requests wait. A message LINE posts meanwhile is handed over at once. Not yet true on the URL with no name: every request posted there shares one path, so a slow one holds the others for up to 30 seconds a try.
   - After "not yet" the mailbox hands the request over again, sooner at first and then every 30 seconds.
   - A request leaves in five ways only: taken, rejected, its endpoint has no owner, its receiver failed on it five times, or 24 hours passed since the internet side first handed it to Rome. Nothing is deleted while Rome is offline. A failure is a call that throws, or one that has not answered after 5 minutes. Case: a message LINE posts to `…/h/abc/line/U1` while the connection of account `U1` waits for the guardian to reconnect is handed over once the guardian reconnects that day, and messages to other LINE accounts keep arriving meanwhile. An account that has not moved yet keeps today's rule on `…/h/abc/line`: a message for a connection that waits to reconnect is rejected, so it never holds the other accounts for the day. Not yet true for LINE: its messages share `…/h/abc/line`, and Connections rejects a message for a connection that is not running. Not yet true on the URL with no name: there a request not taken within 2 minutes of first reaching Rome is rejected.
   - A path holds at most 1,000 requests, and the mailbox at most 10,000. A request that comes when either is full is refused, so the outside service tries it again later, and the requests already there stay.
   - Requires: the receiver answers "not yet" only for a request whose signature it checked, or while Rome loads the app or starts the connection that will check it. Anyone who knows a URL can post to it, so a forged request waits only until that check can run, and keeps real ones off only its own path.
   - Requires: the receiver treats a request it already took as taken.

4. `kept_across_restarts` **A request the mailbox has is not lost when Rome restarts or is stopped.** Not yet true on the URL with no name: its 2 minutes start again after a restart.
   - A request posted while the Rome is stopped, or cannot reach the internet, is handed over when the Rome runs again.
   - What waits, and how often its receiver failed on it, is the same after a restart. The internet side keeps both, and Rome stores nothing.
   - A request whose answer never came, as when Rome stops mid-call, counts as a failure and is handed over again.

5. `status` **Answer how the mailbox stands.**
   - It says whether Rome is fetching from its mailbox now.
   - For each endpoint, it says which request its receiver last rejected or failed on, and why. What the internet side deletes after five failures or 24 hours, or refuses when full, does not show.

## Required interface

- query `mailbox` **This Rome's mailbox URL and the right to fetch from it, or none.** Assumes: the right is renewed before it runs out, and only this Rome holds it. A Rome that fetches with the same right ends the other one's fetching.
- query `receiver` **The receiver of an owner, or that the owner is gone.** Assumes: it answers for every kind of connection that outside services post to, and for every installed app that declares where it takes requests. While Rome is still loading its apps, an app's receiver answers "not yet".

## Decisions

### Chosen

- **The endpoint's name is the owner's own name.** No owner picks a name, so two owners never share one, and nothing has to be opened or closed. The cost is that a kind of connection keeps its name for good, since outside services hold URLs with it.
- **A receiver is called; it does not read.** The order, the retries and the drops live in the mailbox once, and a receiver only answers one request at a time. A receiver that reads in a loop would repeat them in every kind and every app.
- **Three answers.** "Rejected" is apart from "taken" so that a forged or misaddressed request shows in the status.
- **The path is in the URL.** A URL is the only thing that every outside service lets Rome set. The owner chooses the path when it gives out the URL, so it decides what keeps its order: one LINE account, one Slack workspace.
- **A LINE account's path is its bot user id: `…/h/abc/line/U1`.** The path names the account, and LINE gives Rome the bot user id before setup sets the webhook, so a new account never moves, and one LINE account waiting on its own path never holds another. A request still posted with no path goes to each LINE connection in turn. There Connections answers not yet for a request no LINE connection has taken only while a connection starts, and rejects a message for a connection that waits to reconnect, as today. A request a connection has taken still waits while Chats cannot record its messages, as on any path. The cost falls only on an account set up before this. It moves once, when its connection starts, and only that once its messages may come out of order: a message still waiting on `…/h/abc/line` may be handed over after newer ones on its own path. Until it moves, a message for it is lost while its connection waits for the guardian to reconnect, as today.
- **Connections gives every kind of connection its receiver.** A kind says only whether one of its accounts signed a request and which messages it holds. Finding the connection, waiting while it starts, and answering taken once the messages are recorded then live in one place instead of in every kind.
- **Several accounts of one kind may share one endpoint with no path, and each says whether a request is its own.** Rome Cloud's gateways for Gmail, Outlook and GitHub keep one URL and one secret for each Rome. Connections shows each connection the request, which it knows by its content: the mailbox or the repository it names. A connection that is busy says at once that a request is not its own. One request may be for two accounts, as when both follow one repository. It is sent again when one of them could not take it, and the other drops the repeat. Accepted: a request that waits holds the other accounts' behind it on that path, as while the connection it is for starts, or after a boot any that followed something (two minutes at most), or while the service cannot be told that the account wants nothing more.
- **An app takes its requests as calls to its own API.** The app names the route in its manifest, and an answer in HTTP becomes one of the three answers. Apps then need nothing new to take webhooks from services such as GitHub and Composio.
- **The internet side is the only queue, and Rome answers each request by its id.** It keeps order per path, sends a request again after "not yet" or a failure, and deletes it after five failures or 24 hours, with the rules of SQS FIFO message groups and the path as the group. It is built on the storage and timers of the Durable Object the mailbox already is: Cloudflare Queues keeps no order and holds at most 128 KB a message. A queue in Rome as well would repeat the same rules in two places.
- **The mailbox checks no signature and knows no outside service.** [The decision record](../adrs/provider-agnostic-relay-over-edge-verification.md) holds the reasons.
- **Many owners share one mailbox, routed by URL.** This replaces that record's rules that a new sender arrives behind the one app declaring `api.relayWebhook`, and that a second consuming app needs its own decision.

### Decided against

- **Each owner saying whether a request is its own.** Two receivers can then claim one request, and the order they are asked in decides.
- **The mailbox knowing each outside service's mark, such as a header.** Every new outside service then changes the mailbox.
- **One receiver that gets every request no other receiver picks.** Everything it passes on stops when it stops. Case: Rome's own email stops when the Connector app is removed.
- **Owners opening and closing names while Rome runs.** It needs a record of which names were open across a restart, and a rule for two owners on one name. A name derived from the owner needs neither.
- **One mailbox for each receiver.** Each receiver then needs its own outgoing socket, and the internet side makes a mailbox for every new receiver.
- **Every LINE connection sharing `…/h/abc/line`.** One LINE account that answers not yet, as while its connection starts, then holds the messages of every other LINE account.
- **A LINE path named by the connection's id.** The id exists only after setup has set the webhook, so every new account would move once and could lose the order of its first messages.
- **One order across all endpoints.** No receiver needs it, and it turns one receiver's trouble into every receiver's delay.
- **Dropping a request at once when its receiver is not ready.** A message is then lost whenever its connection restarts.
- **Telling the outside service what the receiver answered.** The Rome may be stopped for hours, and the outside service would time out and post again.

### Accepted limits

- **Rome pays for a forged request.** It travels the whole way, and only the receiver rejects it.
- **A flood on one path loses that path's newest requests.** What already waits there stays, and other paths are not touched.
- **A flood across many made-up paths, while Rome is stopped, fills the whole mailbox.** Every path then refuses new requests until Rome runs again and rejects the made-up ones. The outside services try what was refused again later. It needs the mailbox's URL, and it costs nothing once Rome runs.
- **Rome does not see what the internet side deletes or refuses.** Only rejections and failures that Rome itself answered show in `status`, and the guardian gets no notice.
- **The internet side pays to hold waiting requests for up to 24 hours after Rome first gets each, and for as long as Rome stays stopped,** within the mailbox's 10,000 requests.
- **A request can be old when its receiver takes it.** The receiver decides from the request's time whether to still act on it.
- **A new mailbox means new URLs.** After the guardian replaces the mailbox, an outside service posts to the old URL until it is given the new one.
- **During the move, a request to the mailbox's URL with no name is routed by the headers outside services send today.** Rome Cloud keeps those headers while it moves to named URLs. The rule goes once no outside service posts to the URL with no name.

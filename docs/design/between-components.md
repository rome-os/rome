---
status: draft
---

# Between components

What only several components together can do. An item written as `<component>.<item>` is the contract item of that name in that component's doc. These sections cover deliveries, access, and remote MCP tools.

## 1. Whenever: an outside service posts for one part of Rome

Why: a Rome behind a home router, or one that is stopped, still gets every message and event that LINE, Slack, Discord, email, GitHub or Composio sends it.

| Owner | Its receiver | Path it gives out | Posted to by |
| --- | --- | --- | --- |
| LINE kind of connection | Connections' receiver | The account's bot user id, set during setup | LINE |
| Kind of connection of Rome's Slack app | Connections' receiver | The workspace, added by Rome Cloud's Slack gateway | Rome Cloud's Slack gateway |
| Kind of connection of Rome's Discord bot | Connections' receiver | The server, added by Rome Cloud's Discord gateway | Rome Cloud's Discord gateway |
| Email kind of connection | Connections' receiver | None | Rome Cloud's mail service |
| Connector app | `api.relayWebhook: webhook` in its manifest | The outside service: `github`, `composio`, `google` | GitHub, Composio, Rome Cloud's Google gateway |

Not yet true: Rome's own email and the Connector app still post to the mailbox's URL with no name, which reaches the Connector app.

A LINE account set up before LINE had paths moves once, when its connection starts, from `…/h/abc/line` to `…/h/abc/line/U1`. A request still posted to `…/h/abc/line` goes to each LINE connection in turn. On that path Connections answers not yet for a request no LINE connection has taken only while a connection starts, and rejects a message for a connection that waits for the guardian to reconnect. A request a connection has taken still waits while Chats cannot record its messages, as on any path. So an account that has not moved holds the others only while a connection starts or Chats cannot record. Not yet true: the code gives every LINE connection `…/h/abc/line` with no path, and moves none.

1. When an account connects, or an app subscribes, the owner asks for its URL `mailbox.url` and gives it to the outside service, for example as LINE's webhook URL or a GitHub hook.
2. The outside service posts a request to that URL `mailbox.post`.
3. The mailbox hands the request to the owner's receiver `mailbox.request`.
4. The receiver checks the outside service's signature, finds the connection from the path, and answers. For every kind of connection, Connections gives the one receiver: the kind says only whether one of its accounts signed the request and which messages it holds, and Connections answers not yet while the connection starts or a setup waits for approval, and taken only after Chats has recorded the messages. Not yet true: email still hands requests to its connection in its own code, and LINE's requests carry no path, so Connections asks each LINE connection in turn. An app answers in HTTP, and the app host turns 2xx into taken, 408, 409, 425, 429 and 503 into not yet, 404, 405, 3xx and 5xx into a failure, and any other 4xx into rejected. Not in those parts' docs yet.

True only of the whole:

- A message sent while Rome is stopped reaches its connection once Rome runs again.
- A request posted to one owner's URL never reaches another owner. Case: a request to `…/h/abc/line/U1` that carries the header of Rome's Slack app reaches the LINE kind of connection, which rejects it on LINE's signature.
- A LINE account on its own path that waits, as while its connection starts, delays no other LINE account. On `…/h/abc/line`, an account whose connection starts holds the others until it has started. This is a rule of routing, not of how many accounts a guardian connects: LINE offers one account per Rome today, and the rule holds once it offers several. Not yet true: every LINE account shares one path.
- A Slack workspace that waits for the guardian's approval delays no other workspace. Not yet true: one hold covers every workspace.
- Rome's own email reaches the email kind of connection whether or not the Connector app is installed. Not yet true.

## 2. Always: a request acts in Rome only after its receiver checked the outside service's signature

Why: anyone who knows a URL can post to it ([decision record](../adrs/provider-agnostic-relay-over-edge-verification.md)).

- Entry: the mailbox. A posted request reaches Rome only through `mailbox.request`, which hands it over as the outside service sent it, less any `x-rome-internal-` header.
- The mailbox checks no signature `mailbox.post`.
- Each receiver checks the signature before it acts, and before it answers "not yet", except while Rome loads the app or starts the connection that will check it. Not yet true: Slack's setup and an app that answers 503 ask for the request again unchecked.
- An app is called as an anonymous caller, whatever headers the outside service sent: Rome adds no credential of its own.
- Check: No check yet.

## 3. Always: a disabled app takes no requests

Why: a disabled app may stay disabled for long, and nothing can check a signature for it while it is off.

- Entry: the app host's receiver for the app answers rejected while the app is disabled, and not yet while it loads. Not yet true: a disabled app's requests are dropped as having no receiver.
- Check: No check yet.

## 4. Always: an account that belongs to nobody counts with a role only through an installation that someone trusted

Why: the people of a community use Rome there without being let in one by one, and nobody else does ([requirement 6](../product/access/between-concepts.md)).

- Entry: `access.2`. A message, a command or a press starts work only after that answer, and [Participation](../domains/participation.md#entry) asks for it when the turn runs.
- Connections reports the installation that the sender belongs to `connections.9`. It never says whether the installation is trusted.
- Participation hands that report to Access as Connections made it. It never puts the installation of the chat in the place of the sender's.
- Identity answers nobody for the account `identity.1`.
- Access answers community account only when Identity answered nobody and the reported installation is trusted `access.2`, `access.11`.
- Check: `packages/core/src/test/community-entry.test.ts`, through the Slack app connection.

True only of the whole:

- An account stops counting with a role from the next message after someone stops trusting its community.
- A community that Rome left is not trusted when Rome comes back: the place is bound again as another installation, and nobody trusted that one.
- A guest and an account of another workspace on Slack, a direct message on Discord, and a bot never count with a role this way.

## 5. Remote MCP

[Product requirements P1–P4](../product/remote-mcp/between-concepts.md) govern these handoffs. Each identifier names one owner and its decision.

| ID | Owner | Decision |
| --- | --- | --- |
| C1 | [Connections, item 11](connections.md#behavior-at-the-edges) | Which endpoint, response, schema, and catalog revision are safe to use? |
| C2 | [Connections, item 12](connections.md#behavior-at-the-edges) | Which authorization mode and grant apply to a request? |
| C3 | [Connections, item 13](connections.md#behavior-at-the-edges) | Which connection survives restart, renewal, or disconnect? |
| C4 | [Connections, item 14](connections.md#behavior-at-the-edges) | May a call run once, and how is its outcome classified? |
| T1 | [Agent turns](agent-mcp.md#behavior-at-the-edges) | How does the model list, inspect, and call remote tools? |
| S1 | [Settings](settings-mcp.md#behavior-at-the-edges) | Which server is being connected, and what warning shows first? |
| S2 | [Settings](settings-mcp.md#behavior-at-the-edges) | Which submission owns a pending call or outcome? |

### From a message to a result

1. **Settings explains shared access before connecting.** Connections enforces C1–C3. A ready connection exposes all advertised tools at once. Not yet true.
2. **The agent harness exposes two core actions.** The model lists tools with non-secret server labels, inspects one input schema, and calls a tool. T1 makes both available to every general agent user. Not yet true.
3. **Connections enforces C4 before dispatch.** The general agent can call any listed tool. A manual call sends once per submission id, bound to its frozen arguments and selection revision. Not yet true.
4. **Delivery requires a live connection.** A catalog update invalidates an old form without erasing completed results. Disconnect blocks late replies and marks sent calls unknown. Not yet true.

### Failure during a call

**An interrupted call never triggers an automatic retry.** If the remote service may have acted, C4 reports an unknown outcome and S2 shows it. After restart, C3 restores eligible connections and never replays interrupted calls. Not yet true.

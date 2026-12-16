---
status: draft
---

# Between components

What only several components together can do. An item written as `<component>.<item>` is the contract item of that name in that component's doc. This file holds only what involves the [mailbox](mailbox.md) so far.

## 1. Whenever: an outside service posts for one part of Rome

Why: a Rome behind a home router, or one that is stopped, still gets every message and event that LINE, Slack, Discord, email, GitHub or Composio sends it.

| Owner | Its receiver | Path it gives out | Posted to by |
| --- | --- | --- | --- |
| LINE kind of connection | Connections' receiver | The connection | LINE |
| Kind of connection of Rome's Slack app | Connections' receiver | The workspace, added by Rome Cloud's Slack gateway | Rome Cloud's Slack gateway |
| Kind of connection of Rome's Discord bot | Connections' receiver | The server, added by Rome Cloud's Discord gateway | Rome Cloud's Discord gateway |
| Email kind of connection | Connections' receiver | None | Rome Cloud's mail service |
| Connector app | `api.relayWebhook: webhook` in its manifest | The outside service: `github`, `composio`, `google` | GitHub, Composio, Rome Cloud's Google gateway |

Not yet true: Rome's own email and the Connector app still post to the mailbox's URL with no name, which reaches the Connector app.

1. When an account connects, or an app subscribes, the owner asks for its URL `mailbox.url` and gives it to the outside service, for example as LINE's webhook URL or a GitHub hook.
2. The outside service posts a request to that URL `mailbox.post`.
3. The mailbox hands the request to the owner's receiver `mailbox.request`.
4. The receiver checks the outside service's signature, finds the connection from the path, and answers. For every kind of connection, Connections gives the one receiver: the kind says only whether one of its accounts signed the request and which messages it holds, and Connections answers not yet while the connection starts or a setup waits for approval, and taken only after Chats has recorded the messages. Not yet true: email still hands requests to its connection in its own code, and LINE's requests carry no path, so Connections asks each LINE connection in turn. An app answers in HTTP, and the app host turns 2xx into taken, 408, 409, 425, 429 and 503 into not yet, 404, 405, 3xx and 5xx into a failure, and any other 4xx into rejected. Not in those parts' docs yet.

True only of the whole:

- A message sent while Rome is stopped reaches its connection once Rome runs again.
- A request posted to one owner's URL never reaches another owner. Case: a request to `…/h/abc/line/c1` that carries the header of Rome's Slack app reaches the LINE kind of connection, which rejects it on LINE's signature.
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

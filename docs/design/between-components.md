---
status: draft
---

# Between components

What only several components together can do. An item written as `<component>.<item>` is the contract item of that name in that component's doc. This file holds only what involves the [mailbox](mailbox.md) so far.

## 1. Whenever: an outside service posts for one part of Rome

Why: a Rome behind a home router, or one that is stopped, still gets every message and event that LINE, Slack, Discord, GitHub or Composio sends it.

Each part of Rome that outside services post to has an endpoint of its own:

| Endpoint | Opened by | Posted to by |
| --- | --- | --- |
| `…/h/abc/line` | The LINE kind of connection | LINE |
| `…/h/abc/slack` | The kind of connection of Rome's Slack app | Rome Cloud's Slack gateway, at `…/slack/<workspace id>` |
| `…/h/abc/discord` | The kind of connection of Rome's Discord bot | Rome Cloud's Discord gateway |
| `…/h/abc/mail` | The part of core that takes Rome's mail | Rome Cloud's mail service |
| `…/h/abc/connector` | The Connector app | Composio, GitHub, and Rome Cloud's Google gateway |

1. When Rome starts, each of these parts opens its endpoint `mailbox.open`.
2. When an account connects, the part gets its endpoint's URL `mailbox.endpoint_url` and gives it to the outside service, for example as LINE's webhook URL, or in its sign-up with a Rome Cloud gateway. Not yet true: Rome Cloud's gateways accept only the mailbox's URL with no name.
3. The outside service posts a request to that URL `mailbox.post`.
4. The mailbox hands the request to the part `mailbox.request`.
5. The part checks the outside service's signature, works out which connection or which of its accounts the request is for, and answers "taken" or "not yet". Not in that part's doc yet.

True only of the whole:

- A message sent while Rome is stopped reaches its connection once Rome runs again.
- A request posted to one part's URL never reaches another part. Case: a request to `…/h/abc/line` that carries the header of Rome's Slack app reaches the LINE kind of connection, which drops it on LINE's signature.
- A Slack workspace that waits for the guardian's approval delays no other workspace. Its requests answer "not yet" at `…/slack/T111` while those of `…/slack/T222` keep arriving.

## 2. Always: a request acts in Rome only after its receiver checked the outside service's signature

Why: anyone who knows an endpoint's URL can post to it ([decision record](../adrs/provider-agnostic-relay-over-edge-verification.md)).

- Entry: the mailbox. A posted request reaches Rome only through `mailbox.request`, which hands it over exactly as the outside service sent it.
- The mailbox checks no signature `mailbox.post`.
- Each receiver checks the signature of its own outside service before it acts, and answers "taken" for a request whose signature does not match.
- Each receiver expects a request twice, because the mailbox may hand one over again `mailbox.request`.
- Check: No check yet.

## 3. Always: a name is opened by one part of Rome

Why: only the URL decides who gets a request, so two parts on one name would each get the other's requests.

- Entry: the mailbox. `mailbox.open` refuses a name that another part has open.
- Each part opens one fixed name. A part that serves several accounts keeps them apart with the path below its endpoint, not with more names.
- Check: No check yet.

## Undecided

- Whether a URL that an outside service already holds keeps working forever, also after the part that opened it is removed and another part could take the same name.
- Whether the guardian is told when the mailbox drops a request, and where.

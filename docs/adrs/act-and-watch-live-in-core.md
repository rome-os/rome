# A connection's Act and Watch live in core, with its Talk

- **Status**: Accepted
- **Date**: 2026-12-17
- **Amends**: [What a service can watch, and what its events mean, belongs to its connection](watch-specifics-in-the-connection.md), for where the connection lives

## Context

Each [connection](../design/connections.md) reaches one external account and offers up to three capabilities: Talk, Act and Watch ([one connection](channels-and-connectors-are-one-connection.md)). Talk lives in core's Connections. Act for every Rome-managed service (GitHub, Slack, Gmail, Outlook, Notion, Shopify) and for the services through Composio, and Watch for GitHub, Gmail, Outlook and Composio's triggers, live in the Connector app, because the watch decision named that app as "the connection".

So one connection has two owners. For GitHub, core signs in and asks Rome Cloud for a repository's events, while the app makes, keeps and checks the secret those events are signed with, receives them and puts them in the common shape. Gmail and Outlook split the same way: core subscribes and holds the token, the app keeps the secret and the read position and reads what changed. Act splits too: core holds the grants, while the app holds each service's call rules and reads the GitHub and Shopify tokens that grant custody projects for it. A change to one connection touches both, and neither side can test the whole.

## Decision

Everything a connection does, Talk, Act and Watch, lives in core's Connections. No app holds a connection's credential, signing secret, read position or call rules.

Each service's differences stay inside its kind, followers read one common event shape, and the event bus keeps the raw event, as the watch decision says. This decision replaces three parts of it:

- No app declares a watch provider, and no app made outside Rome adds something to follow. Following asks core's own mailbox watches, and `defer` asks Connections, for what a connection can watch. The manifest has no `watchProvider` field, and an app that declares it is refused. Letting an app add something to follow gets a design of its own once it is needed. The manifest field `eventSources` stays in the SDK, deprecated and counted, so an app made outside Rome that delivers events keeps working, and no app shipped with Rome declares it. Connections answers for connection events beside it, and `apps.md` marks it deprecated.
- The rule "a watch provider names only its own app's actions" goes with the provider: Following runs no app action.
- Core lists the services whose follows ended, and tells each person which of theirs did. No follow waits for an app to provide its source.
- The watch decision rejected a per-service adapter in core because adding a service would change core. Adding a service now changes core by design, inside the service's kind and nowhere else.

## Alternatives

- **Keep the split, and move only the secret into core.** Rejected because the receipt, the read position and the normalizer would still sit in the app, so a change to one service would still touch both sides.
- **Make the Connector app the whole owner, credentials included.** Rejected because core needs each grant for the connection's state, for `gh` and `git`, and for sends that ask the guardian first, such as `core:gmail_send`.

## Consequences

Core takes the Connector app's two tables: its event outbox, because core's event bus keeps nothing, and the watch secrets and read positions, kept in a table of their own rather than in `settings`, which every app can write. The Connector app stops reading tokens through grant custody, so of the readers outside core's process, custody serves only the `gh` and `git` shell wrappers. Core's own link previews and git sync keep reading the grant inside core.

Event names `provider:event:*` stay. The `connector:*` actions that other apps call keep working as forwarders, marked deprecated and counted. Core serves the app's old mailbox paths `…/apps/connector/*` itself before the app is removed, and keeps serving each one until that service's hook or subscription moves to its connection's own path at its next subscribe or renewal. The Connector app is deleted once nothing calls its actions.

Future diffs must respect:

- No app holds a connection's credential, signing secret, read position or call rules.
- No branch on a service name outside its kind, in following, triage, delivery or a client.

The work is tracked in rome-os/rome#3552.

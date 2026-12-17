# A connection's Act and Watch live in core, with its Talk

- **Status**: Accepted
- **Date**: 2026-12-17
- **Amends**: [What a service can watch, and what its events mean, belongs to its connection](watch-specifics-in-the-connection.md), for where the connection lives

## Context

Every external service is one [connection](../design/connections.md), with up to three capabilities: Talk, Act and Watch ([one connection](channels-and-connectors-are-one-connection.md)). Talk lives in core's Connections. Act and Watch for GitHub, Gmail, Outlook and the services through Composio live in the Connector app, because the watch decision named that app as "the connection".

So one connection has two owners. For GitHub, core signs in and asks Rome Cloud for a repository's events, while the app makes, keeps and checks the secret those events are signed with, receives them and puts them in the common shape. Gmail and Outlook split the same way: core subscribes and holds the token, the app keeps the secret and the read position and reads what changed. Act splits too: core holds every token, and the app holds each service's call rules. A change to one connection touches both, and neither side can test the whole.

## Decision

Everything a connection does, Talk, Act and Watch, lives in core's Connections. No app holds a connection's credential, signing secret, read position or call rules.

The rest of the watch decision stands: each service's differences stay inside its kind, followers read one common event shape, and the event bus keeps the raw event. What changes is who the provider is. Following and `defer` ask Connections, not an app that declares `watchProvider` or `eventSources`.

## Alternatives

- **Keep the split, and move only the secret into core.** Rejected because the receipt, the read position and the normalizer would still sit in the app, so a change to one service would still touch both sides.
- **Move Talk out to apps instead.** Rejected because Talk needs core's chats, access checks and mailbox receiver, which apps cannot reach.

## Consequences

Core takes the Connector app's two tables: its event outbox, because core's event bus keeps nothing, and the watch secrets and read positions, kept in a table of their own rather than in `settings`, which every app can write.

Event names `provider:event:*` stay. The `connector:*` actions that other apps call keep working as forwarders, marked deprecated and counted, and the Connector app is deleted once nothing calls them. Hooks and subscriptions move to their connection's mailbox path when they are next renewed; the app's old paths keep delivering until then.

Future diffs must respect:

- No app holds a connection's credential, secret, read position or call rules.
- No branch on a service name outside its kind, in following, triage, delivery or a client.

The work is tracked in rome-os/rome#3552.

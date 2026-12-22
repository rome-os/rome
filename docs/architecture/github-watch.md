# GitHub watch

How Rome hears of a push, a review or a finished CI run on GitHub, and how a consumer asks for it. The code is in [`github/watch.ts`](../../packages/core/src/connections/github/watch.ts), [`github/webhooks.ts`](../../packages/core/src/connections/github/webhooks.ts) and [`github-app/watch.ts`](../../packages/core/src/connections/github-app/watch.ts).

```mermaid
flowchart LR
    GitHub["GitHub"] -- "webhook on a repository<br/>or an organization" --> Relay["Relay mailbox"]
    GitHub -- "Rome's GitHub App" --> Gateway["Rome Cloud's<br/>GitHub gateway"]
    Gateway --> Relay
    Relay --> Watch["GitHub watch"]
    Watch -- "one event per delivery" --> Events["Events"]
    Events --> Consumers["Code Review, routines<br/>and event waits"]
    Consumers -. "subscribe" .-> Watch
```

## Two ways in

| GitHub is connected | A repository's events come through | An organization's |
| --- | --- | --- |
| for the whole account | a webhook that Rome makes on the repository, which needs admin access | a webhook that Rome makes on the organization |
| by repository | Rome's GitHub App, which the gateway follows for this Rome (rome-cloud `docs/github-gateway.md`) | the same |

Rome never uses a repository webhook while GitHub is connected by repository, even when that connection is broken: the answer then says to reconnect or to install the app.

## A delivery becomes one event

GitHub and the gateway sign each delivery with this Rome's one secret, `x-hub-signature-256` over the exact body. The watch checks it, then publishes the body as GitHub sent it.

| Part of the event | Value |
| --- | --- |
| Topic | `provider:event:github.<event>`, with `x-github-event` in lower case |
| Id | `x-github-delivery`. GitHub sends the same one again, and [Events](../design/events.md) drops an id that it saw in the last eight days |
| Publisher | `connector`. A routine can match on it, so it is part of the contract |

The relay is told `taken` once Events has the event, and for GitHub's test of a new webhook. It is told `rejected` for a wrong signature or a delivery with no event name or id, and `not_yet` while routines do not listen yet.

## Subscribing

`core:github_subscribe` and `core:github_unsubscribe` take a repository or an organization. The Connector app's `connector_github_subscribe` and `connector_github_unsubscribe` pass on to them, for agents and for apps that call them. A `defer` on a GitHub event subscribes through the same code.

- **One webhook for each target.** Rome's webhook is told by its exact URL. A subscribe adds its events to those the webhook has, and several of Rome's webhooks on one target become one that delivers what each did. Rome touches no other webhook.
- **A webhook changes before another is deleted.** When GitHub refuses the change, nothing is deleted. Rome makes a new webhook only when GitHub says that the one it changes is gone.
- **Changes to one target take turns,** because each reads the webhook, adds to its events and writes it back.
- **An unsubscribe ends the target's events for every consumer.** Rome does not count consumers ([#1658](https://github.com/rome-os/rome/issues/1658)).
- **A follow through the GitHub App is kept and sent again.** The gateway keeps one for a day. Rome sends each again a minute after start and every six hours, until an unsubscribe.

## Where GitHub posts

A new webhook posts to `…/h/abc/github`, and the gateway to `…/h/abc/github_app`. One that an older version made keeps its URL until a subscribe for its target, or for the gateway until the next renewal. Until then these reach the watch too:

| URL | Given out |
| --- | --- |
| `…/h/abc`, told by the `x-github-event` header | with the relay mailbox, for webhooks and the gateway |
| `…/h/abc/apps/connector/github` | for no webhook today, kept as the app's named path |
| `/api/app-api/connector/webhook` on this Rome's own address | before Rome had a relay mailbox |

## Upgrade and downgrade

`watch_state` holds the secret under the kind `github`, and each followed repository under `github_app`. The secret is the Connector app's `githubWebhookSecret`, copied at its first read, so webhooks made before keep verifying. The app's row stays for an older version.

At start the watch publishes the GitHub events that the app had stored and not published yet, under their own ids. The app may still publish the same ones, and Events drops the repeat.

An older version does not know `…/h/abc/github` and rejects what is posted there. After a downgrade, subscribe again for each webhook that moved, or change its URL back to `…/h/abc`. Follows through the GitHub App move back on their own at the first renewal.

When the first secret was made by this version, the older one has none, and rejects every delivery. Subscribe again there for each repository and organization, those followed through the GitHub App too: the first subscribe makes a secret. Before the next upgrade, delete the `github` row of `watch_state`, so that core copies that secret.

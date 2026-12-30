# GitHub watch

How Rome hears of a push, a review or a finished CI run on GitHub, and how a consumer gets it. The code is in [`connections/github/`](../../packages/core/src/connections/github/), and the gateway's client in [`github-app/gateway.ts`](../../packages/core/src/connections/github-app/gateway.ts).

```mermaid
flowchart LR
    GitHub["GitHub"] -- "webhook on a repository<br/>or an organization" --> Relay["Relay mailbox"]
    GitHub -- "Rome's GitHub App" --> Gateway["Rome Cloud's<br/>GitHub gateway"]
    Gateway --> Relay
    Relay --> Client["GitHub connection"]
    Client -- "one event per delivery" --> Connections["Connections"]
    Connections --> Events["Events"]
    Events --> Consumers["Code Review, routines<br/>and event waits"]
    Consumers -. "listen to a source" .-> Connections
    Connections -. "what is wanted" .-> Client
```

## Two ways in

| GitHub is connected | A repository's events come through | An organization's |
| --- | --- | --- |
| for the whole account | a webhook that Rome makes on the repository, which needs admin access | a webhook that Rome makes on the organization |
| by repository | Rome's GitHub App, which the gateway follows for this Rome (rome-cloud `docs/github-gateway.md`) | the same |

An account connected by repository never uses a repository webhook, even when its connection is broken: the answer then says to reconnect or to install the app.

Both are the one service `github` of `Connections`. A consumer names an event and a repository or an organization, and does not see which way it comes.

## A delivery becomes one event

Each delivery is signed in `x-hub-signature-256` over the exact body. GitHub signs a webhook's with the secret of the connection that made it, and the gateway signs the GitHub App's with [this Rome's one secret for Rome Cloud](#where-github-posts). Every GitHub connection is shown each delivery and says from its content whether it is its own:

- **From a webhook:** it is signed with the connection's own secret.
- **From the GitHub App:** the connection follows its repository through the app, by GitHub's id or by name. Several connections may follow one repository, and each takes the delivery. The gateway keeps one follow for all of them, which ends with the last.

`Connections` publishes the body as GitHub sent it, with the connected account added.

| Part of the event | Value |
| --- | --- |
| Topic | `provider:event:github.<event>`, with `x-github-event` in lower case |
| Id | `github:<account>:<x-github-delivery>`. GitHub sends the same one again, and [Events](../design/events.md) drops an id that it saw in the last eight days |
| Data | GitHub's body, and `account` |
| Publisher | `connector`. A routine can match on it, so it is part of the contract |

The relay is told `taken` once Events has the event, and for GitHub's test of a new webhook. It is told `rejected` for a wrong signature, a delivery with no event name or id, or one that no connection follows, and `not_yet` while GitHub was not told of the current subscriptions, and for up to two minutes while a connection starts. The relay keeps a delivery for a day. While the sign-in is broken, deliveries are still taken and published, as a delivery is its own proof and the stored `syncState` is enough to read it.

Rome publishes the events that someone is subscribed to now. While the account is subscribed to anything, the rest is `taken` without being published: the GitHub App sends every event of a repository, and a webhook goes on after its last subscription while the sign-in is broken. The events that a webhook had before Rome recorded them are published too, for as long as someone is subscribed on its target.

## Subscribing

A consumer names a source, which is the event and a repository or an organization, and listens. Agents do so with `system:create_routine`, `propose_routine` and `defer`, and are shown no action for subscribing. `core:github_subscribe` is for apps installed from outside Rome.

| Who | Subscription ids | Ends |
| --- | --- | --- |
| `core:github_subscribe`, also reached through the Connector app's `connector_github_subscribe` | `github_subscribe:<account>:<target>:<event>` | with `core:github_unsubscribe`, which ends no one else's |
| a routine or a `defer` that names the event's repository or organization | none, as it only listens through `connections.listen` | when the routine is turned off or deleted, or the wait is over |

A subscription from before the ids named the account keeps its id, and `core:github_unsubscribe` ends it too.

- **The account may be left out while GitHub has one.** With several, a subscribe or an unsubscribe that names none is refused with their names. An unsubscribe ends only what that account subscribed to. With no account connected, it ends what all that are gone left.
- **One webhook for each target and account.** It delivers all that the account is subscribed to there. Rome tells its webhooks by their URLs. It touches no other, and none of another connected account. Those an older version made belong to the account connected first, of those there are.
- **A webhook changes before another is deleted.** When GitHub refuses the change, nothing is deleted, and what was subscribed to before goes on.
- **A target GitHub refuses holds back no other.** Its subscription is refused with GitHub's reason, and a webhook of an older version there stays as it is.
- **Each target is compared with GitHub every six hours**, and one that GitHub refused every five minutes, as nobody tells Rome that the person has put it right there. A webhook is written only when it is not as it should be. A follow is sent again, as the gateway keeps one for a day.
- **A lost answer is settled in a minute.** Rome notes that GitHub may have taken the call, and compares again.

`syncState` of the connection holds the secret of its webhooks, the URL and what GitHub was told of each target. A restart asks GitHub nothing until the next comparison.

## Where GitHub posts

The gateway posts to `…/h/abc/github`, as it keeps one URL and one secret for each Rome. The secret is the row `rome_cloud` of `watch_state`, and the gateways for mail use it too. A webhook posts to `…/h/abc/github/<connection id>`. Rome does not tell from it whose delivery it is. It tells whose webhook it is, so that no account deletes another's.

An older version gave the gateway `…/h/abc/github/<connection id>` and the connection's own secret. The first start after the upgrade gives it the new ones, and what was signed with the older secret is taken for as long as the connection stays. A webhook that an older version made keeps its URL and its secret until someone subscribes or listens on its target. It then moves, and Rome subscribes to the events it had as `core:github_subscribe` does, because someone may still want them. `core:github_unsubscribe` ends them, and a routine or a wait that ends does not. Connecting again brings them back like the rest. Until then `github/former-urls.ts` takes what comes to these:

| URL | Given out |
| --- | --- |
| `…/h/abc`, told by the `x-github-event` header | with the relay mailbox, for webhooks and the gateway |
| `…/h/abc/github` and `…/h/abc/github_app` | for webhooks and the gateway, with the older secret |
| `…/h/abc/apps/connector/github` | for no webhook today, kept as the app's named path |
| `/api/app-api/connector/webhook` on this Rome's own address | before Rome had a relay mailbox |

What comes to `…/h/abc/github` and is not signed with the older secret goes to the connections. These events carry the same id as from the new URL, so one that comes both ways is published once.

## Upgrade and downgrade

`watch_state` holds the older secret under the kind `github`. An older Rome also followed repositories through the GitHub App, under `github_app`. At the first start with that connection, each becomes a subscription to `*`, every event of its repository, and its older record goes in the same transaction. `core:github_unsubscribe` ends it.

At start Rome publishes the GitHub events that the Connector app had stored and not published yet, under their own ids. The app may still publish the same ones, and Events drops the repeat.

The first round after the upgrade records GitHub's id of each repository followed through the GitHub App. One that was renamed in the day before has none, as the gateway knows no older names. When another repository is followed too, its events are rejected until the gateway stops posting them within the day. Name the new one in whatever listens there, as after any rename.

An older version does not know the new URL and rejects what is posted there. Its `core:github_unsubscribe` finds no subscription made since, as the ids then had no account. After a downgrade, subscribe again for each repository and organization, those followed through the GitHub App too. The next upgrade joins the webhooks into one when someone subscribes on their target.

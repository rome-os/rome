# The contract between the connection layer and a service

Status: proposal of 2026-12-25, read at rome 3619bca, events and accounts again at 5278de8. Not agreed. No product code changed.

## Problem

`ConnectionDescriptor` has 29 fields. Anyone may add one for a single service or for a layer above, so shared code knows about single services. The connection layer should declare what it asks of every service, and each service implements exactly that.

Out of scope: which chat rules an app offers, the pages, Composio.

## Ends that stay

- Above: `Connections` (`connection-layer/connections.ts`), `GET /connections`, connect, reconnect and disconnect.
- Below: each service's own API, Rome Cloud's sign-ins and gateways, the relay mailbox (`posted-events.ts`).

## Jobs

1. When I want Rome to use my Gmail, I find Gmail, see what it does for me and connect it.
2. When I have a second mailbox, I connect it too, so that Rome acts in the one I name.
3. When a sign-in expires at night, Rome renews it, so my task goes on. If it cannot, it says which account to sign in to again.
4. When I ask for something, the agent calls the service's tool as the account I mean.
5. When mail arrives or a repository changes, my routine starts, also while the sign-in is broken where the service tells of it by itself.
6. When I disconnect, Rome's access ends at the service.
7. When I write to Rome in Slack or LINE, it answers there. (The messaging layer's contract.)
8. When my tool is not built in, I add its address, and it works like the others.

## Layers

- A service promises: sign in, renew, end access, call a tool, tell of events, for one account at a time.
- The connection layer promises: which accounts there are, how each stands, and a call or an event with the right account.
- The messaging layer promises: messages in and out for an account, and declares its own contract for that.

## Interface

`service.ts` in this folder. `fill.ts` fills it in for Gmail, Slack and LINE with today's real tools and mail events, and type checks. `skeleton.ts` is a small connection layer over it, and `jobs.test.ts` walks jobs 2 to 6 and 8 (11 tests pass). `notion-id.ts` shows how a service knows an older account again.

What a sign-in gives is one value, `Access`. The connection layer keeps it and hands it back whole, with the connection's id and whether it is broken (`Held`), so a service gets all it knew of the account each time.

One client serves an account's calls and events. Gmail's reads in the background hold off by the use of the whole account, so its calls, events and reading share one mailbox inside Gmail's own code. A client keeps the list of tools it reads.

Signing in to Rome with GitHub also gives access, without a page of a sign-in. Its provider turns that handoff into an `Access`, and the connection layer saves it through the same function that ends each `signIn`.

The messaging layer's contract is today's `MessagingAdapter` (`messaging/adapter.ts`) with two facts added that the layer needs of every app: `platform(access)`, and `whose: "rome" | "person"`, whether the account is Rome's own bot or the person's. Its client's `status` says two things more: the name a mention of the account shows, and for LINE the settings to check and the chat link, not shown while its sign-in is broken. Reading mail is a third contract, `MailReader`, declared by its readers (`mail-reader.ts`): the Concierge's brief, the mail search and Dream. Registration is `register(service, { savedAs?, messaging?, mailReader? })`. A service with a `mailReader` has accounts that can be read, also one whose sign-in is broken.

## Rule

A member belongs in `Service` when it means something for any service and nothing already declared says it. Moving a member to another interface that the service still fills is no reduction, so it is not done. A member leaves only in one of these ways:

- It goes for good, because the job is done without it.
- It follows from something already declared.
- It is a contract of its own with its own reader and its own behavior, as messaging and `MailReader`.
- It is Rome's decision and not the service's fact: a table in the part that decides.

## Where each field of today goes

| Today | Then |
|---|---|
| connectionKind, serviceId | `id`. The name a connection is saved under goes to the registration (`savedAs`), where it is not `id`. No saved data is renamed. GitHub's two ways stay two entries with one `id` |
| label | `name` |
| romesOwnAccount, added.open | `Access.noSignIn`: both say that nobody signs in to the account, so there is one. The migration sets it on the stored accounts of Email, Agents and Rome's Discord app |
| needsRomeCloud | goes for good: a sign-in that needs Rome Cloud fails by itself with the reason. Users notice, on a Rome that is not linked to Rome Cloud: the reason shows after the click, not before |
| finishesOn, agentSummary | stay: 11 and 16 of the 17 kinds fill them |
| deprecated, unlisted, the SHOW_* settings, LINE's trial gate | what this Rome offers: Rome's decision, in `offered-kinds.ts` |
| adapter or auth, onDisconnect | `signIn`, `renew`, `revoke`, `tools`, `events`, `open` |
| address | `Held.address`, only for an address the person gave. Shopify's is its account's id |
| reviveProfile, accountIdOf, accountText, profile | `Access.account`, read once at the sign-in and stored. It keeps handle and email apart, as pages and apps read them |
| profile.scopes | `Credential.scopes`. A renewal that says none leaves them |
| knowsAgain | Notion's own sign-in, which sees `held` and gives the id Rome has. The migration must copy the lasting id from the stored profile, else two workspaces of one name could become one |
| added.host, added.lets, SetupGrant.added | the host is read from `Held.address`; the connection layer reads the tools with `listTools` before it saves a sign-in, and keeps them in `Held.tools`; the record of added services keeps the name |
| followEvents, followWhileBroken | the client's `followEvents`; a broken account gets one that tells what arrives by itself |
| connectedBy, link | `whose` in the messaging contract. Which app's chats take no agent, as WhatsApp's and LinkedIn's, is in the table of the layer that picks the agent |
| mentionedBy, settingsToCheck, chatLinkOf | the messaging client's `status` |
| chatRules | beside the app's messaging adapter |
| startsWithConcierge | Rome's decision: a table in the Concierge |
| custody | the gh and git part listens to a changed credential, and tells agents how to use the copies |
| autoFollow, intro | no table: the Concierge follows new mail for a service that has a `MailReader`; the GitHub sentence goes, as `about` says it |
| oldCalls | the saved routines are rewritten once, by the migration |
| grant | goes, with the App path that names it |
| `ServiceAdapter.isOf` (rome #4361) | `EventType.isOf`, beside the arguments it judges |
| `ServiceAdapter.pulls`, `ServiceClient.pull` | `MailReader.open`, which answers null when the person did not allow it |
| capabilities | `messaging` of the registration. The old Discord bot's `actor` goes with the bot (#3988), before this |
| The words of `about`, agentSummary | stay in a table, which the page and the agents' header ask. The connection layer asks nothing of them |

## Reviews

Three rounds by agents that had not seen the design, the last on the version before this one. After zhangfan asked why `Access` held `tools`, each member was checked again for one fault: a fact kept where it is not known first, or in two places (2026-12-31, against main at 5278de8). Nothing here was tried with a real account.

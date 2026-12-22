# Connections

## Purpose

Connections holds the access that the guardian gave Rome to external accounts and to their own devices, and it translates between each platform and Rome.

## Concepts

The guardian **connects** an **account** by picking a **kind** of connection and giving Rome access. The **connection** then reaches that one account, and it ends when the guardian **disconnects**.

**Can Rome use the connection, and if not, what does the guardian do?** A connection is in one **state**, and each state names the one step that fixes it. It is **working** when Rome can do everything its kind offers. It **needs setup** when the platform accepts the access but a **setting** on the platform stops some or all of what the connection does, as when LINE's Use webhook is off: the guardian changes the setting there, and the connection is working again with no reconnect. It is **broken** when only **reconnecting** fixes it, as when the platform stops accepting the access, or Rome cannot tell which account the access reaches. An error that passes by itself is not a state: Rome tries again and the connection stays working.

**Can the guardian stop Rome using a connection without ending it?** The guardian **disables** a connection and **enables** it again. Today only a device connection can be disabled, through Live access. A disabled connection keeps its access and is not used, and its state does not matter until it is enabled.

For a new Gmail or Outlook connection, Rome automatically turns on mail alerts for the person who started setup. The **intro** says whether that worked. Refreshing access keeps the person's choice. After an explicit disconnect, connecting again starts a [new connection](../architecture/concierge-briefs.md#connection-lifecycle).

For other kinds, Rome sends the **intro** if the kind has one, once per person and account. Most kinds have none, since the connection's page says what they do.

Rome posts in the Concierge chat where the person pressed Connect, or in their main chat otherwise. If Rome does not know where the connect started, it posts in the guardian's main chat.

Through a working connection Rome hears each **message** that the platform delivers and each **command** that someone runs. Rome sends as the account, and it can send a **private message** to one person. Where the kind allows, Rome also acts on the external system, or **watches** it: the connection reports each **event** at a **source** to the **followers** of that source.

A **device connection** is the same idea for one **capability** of one of the guardian's devices. The guardian turns on **Live access** on the device, which enables the device connection, and an agent can ask the device while it is online. Turning Live access off disables it. It needs setup when the device's own permission is denied.

| Word | What it is |
| --- | --- |
| Connection | Rome's access to one external account, which the guardian gave so that Rome can chat or act as that account. A Telegram bot is one connection, and the guardian's GitHub sign-in is another. |
| Account | The external account that a connection reaches, named by its platform and the platform's own id for it. |
| Platform | The outside service where an account lives, such as Telegram, Slack or Feishu. |
| Official app | An app that Rome itself publishes on a platform, such as Rome's Slack app or Discord bot. Rome Cloud holds its platform credential. |
| Installation | One install of an official app into one place on its platform, such as a Slack workspace or a Discord server. Rome Cloud binds it to one Rome, and that Rome's connection reaches the app's account in that place. Each binding is another installation, with an id of its own: the same place bound again, after a disconnect or after the app was removed there, is not the installation it was. |
| Kind | What the guardian picks when they connect, such as "Telegram bot" or "signed-in Telegram". It fixes the setup, what the guardian has to give, such as a bot token or a sign-in, and what the connection can do: chat as the account, act on the external system, or watch it. |
| Service through Composio | An outside service that Rome reaches through Composio, such as Linear: the guardian signs in on Composio's page for that service, and Composio keeps the access in Rome's own Composio account, under this Rome. Rome lists it beside its own connections and keeps one account per service, and the guardian connects and disconnects it there. The guardian never signs in to Composio itself. |
| Deprecated kind | A kind Rome does not offer for new accounts, such as the guardian's own Discord bot, whose place Rome's Discord app takes. The guardian cannot connect a new account of it, and a connection already made keeps working until it is disconnected. |
| Unlisted kind | A kind the Connections list leaves out, with any account of it, such as Agents for now. A connection already made keeps working, but the guardian does not see it in the list, and cannot open its page or disconnect it there. |
| Finished on the web | A kind that only the dashboard connects, because its setup asks for a form or shows Rome's browser, or because the account is of use only after a step on the dashboard's page, such as a Telegram bot's token or adding Rome's Discord bot to a server. The iOS app says On the web, tells the guardian to open Settings → Connections in a browser, and starts no setup. |
| Finished on a computer | A kind that only the dashboard on a device apart from the phone connects, because the phone cannot finish it from its own screen, such as WhatsApp's QR code that WhatsApp on that phone scans, or Shopify's install, which comes back to a browser signed in to the dashboard. The iOS app shows it as finished on the web, and says to connect it in a browser on a computer. |
| State | How a connection stands: working, needs setup or broken. Each state has one step that fixes it, and the guardian sees the state with that step. |
| Working | Rome can do everything the connection's kind offers, such as hear, speak, act and watch. |
| Needs setup | The platform accepts the access, but a setting on the platform stops some or all of what the connection does. The connection names each setting and where it is changed. Changing it there makes the connection working again. |
| Setting | One choice on the platform or the device that a connection needs, such as LINE's Use webhook, the repositories a GitHub App is installed on, or the iOS permission for Health. |
| Setting to check | A setting the connection needs that Rome cannot read on the platform, such as LINE's greeting message. The connection names it and where it is changed, for the guardian to make sure of, and it never changes the state. |
| Community | One place an official app's account is in, such as a Discord server Rome's bot was added to, named as the platform names it now. The connection's account is told apart by its communities, since the app's own account is the same on every Rome. |
| Chat link | A link that opens a chat with the account on its platform, with its QR code, such as a LINE account's add-friend link. |
| Broken | Only reconnecting fixes the connection, as when the platform stops accepting the access after someone changes a Feishu app's secret, or Rome cannot tell which account the access reaches. Rome can neither hear nor speak. |
| Enable, disable | The guardian's choice whether Rome uses a connection. A disabled connection keeps its access. Only device connections can be disabled, through Live access. |
| Connect, reconnect, disconnect | To connect, the guardian picks a kind and gives Rome access to one account. Reconnecting the same account keeps the same connection. Disconnecting ends it. |
| Connect attempt | One try to connect an account of a kind, from pressing Connect until the account is connected, the try fails or it is cancelled. It has its own id and stands at one step, such as waiting for a code. For a new account it exists before the connection does. A newer attempt for the same account replaces it. |
| Setup request | What a client sends to move a connect attempt on: an answer to its form, the return from a sign-in page, or a cancel. It names the attempt and the step it answers. It is not a command, which someone runs on the platform. |
| Message | What a platform delivered through a connection: where it was said, who said it, what it says, whom it mentions and what it replies to, all in the platform's own ids. |
| Command | What someone ran from a platform's own command menu, such as a Discord slash command: who ran it, in which chat, the command and its options. It comes with one way to answer. |
| Private message | What a connection delivers to one account in a chat so that no other account can read it, such as Slack's "Only visible to you" message. |
| Watch | What a connection lets Rome hear from an external system without asking, such as a new mail from a person. |
| Source | One place that can be watched through a connection, such as a mailbox. |
| Pull | Asking a connection what its account holds in a stretch of time, and for the content of each thing by id, such as the mail of the last two days. Rome asks, where a watch tells Rome. |
| Intro | One sentence that Rome sends once an account of a kind is connected, with at most one thing the guardian can say, which Rome can do today. For Gmail and Outlook it says that mail alerts are on and how to stop them, or that Rome could not turn them on just now and how to try again. Core holds the words, those for a device's capabilities included. |
| About | What a kind lets the agent do, one line each, as the kind's page shows it, with a note on how the access is given and taken back where the kind has one, such as Gmail's "Rome never changes, labels or deletes your mail". A bot's lines name its account once the account is known. Core writes it in the reader's language: the one the request's `Accept-Language` names, else the guardian's language, else English. |
| Event | One thing that happened at a source, in the same shape for every service: who, what, a link, a short excerpt, whether the guardian did it, and how it is addressed to the guardian. |
| Follower | Whoever in Rome follows a source and gets its events. |
| Device connection | What one of the guardian's devices lets an agent reach on it live: one capability of one device, such as Apple Health on the guardian's iPhone. |
| Capability | One thing that a device can do for an agent, such as reading Apple Health. The device declares it. |
| Live access | The switch on a device that enables or disables the device connection for one capability. |
| Connection required | What a tool answers when the service it needs is not connected, needs reconnecting or lacks a permission: `connection_required` with the service's kind, its name, that state, and how to connect it (`connect_service`, `connector:connector_connect`, or `settings`, the guardian's step in Settings → Connections). It follows the tool's own error code, such as `gmail_not_connected`, and is the same for every service. |
| Connections header | The `<connections>` block a Concierge or main-agent turn opens with: each service Rome holds a connection to, working or broken, with its account, and the connector's toolkits as last read. A thread reads it again only when it changes. |

## Constraints

- **One connection, one account.** A connection never moves to another account, and an account never has two connections. Case: connecting a Telegram bot that Rome already reaches is refused, and so is reconnecting Gmail with another Google account; the guardian disconnects the old one first.
- **Connecting makes a new connection; fixing names the one it fixes.** A connect never fills a connection Rome holds, and a fix carries the connection's id. A kind that holds one account takes a new connection only while it holds none, one being disconnected included: it keeps its stores under one channel, and Slack's and Discord's apps give the whole of Rome back to Rome Cloud when one is disconnected. Case: connecting Slack while Rome holds a Slack connection is refused ("Fix it, or disconnect it first"), and moving to another workspace is a disconnect, then a connect.
- **A connection does what was asked, or it refuses and says why.** It never does something else instead. Case: a private message that the platform cannot show to that one person is refused, and it is not posted where others can read it.
- **An installation of a Rome official app answers one Rome, the one that a person who may connect it chose.** An installation is one install of an [official app](official-app-installations.md), such as Rome's Slack app, into one place on its platform, such as a Slack workspace, and Rome Cloud holds which Rome each installation answers. Case: connecting a Slack workspace that another Rome holds is refused, and that Rome keeps it until it disconnects.

## Behavior at the edges

1. **It offers only what `index.ts` exports:** connect, reconnect and disconnect with state changes, a message arrived, a command arrived and a way to answer it, send as the account, each kind's tools, what can be watched with each watched event, and what an account holds, by [pull](../architecture/pull.md). Not yet true.
2. **This line moved to "What it uses".** It says what Connections takes from Apps, and the number stays so that no other line changes its number.
3. **Only the kind that made a message's `raw` reads its shape.** A platform fact a kind exposes gets a named field. Not yet true.
4. **It delivers a chat's messages in order and at least once, and a repeat has the same id.** Partly checked: `adapter-conformance.ts` checks order where a kind has groups and lookups.
5. **It reports what the platform said and decides nothing from it, when an account connects as when a message arrives.** The text is what the sender wrote, with nothing added. It reports every message the platform delivered and leaves none out. Not yet true for Feishu messages with only media and no text, and for Discord system notices. It names an account by the platform's id, and who the account belongs to is for Rome to work out. A message that is only mentions and a command, such as `/stop`, reports the bare command as its text, with the mentions kept in `mentions`: that is reporting, not deciding. Partly checked: `reports-facts.test.ts` bans the addressing and bot fields. The rest is checked by review.
6. **It answers each connection's state, with the settings it needs or the reconnect it needs.** Whoever shows a connection shows that answer and works out no state of its own. Not yet true for a device connection, which is still working, off or broken.
7. **It lists one entry per kind, with that kind's accounts, and a client draws one tile from each.** An entry says how the account that most needs the guardian stands, whether another account can be added and how to start it, and how to reconnect each broken account. A kind that reaches the same account as another is listed under that one as another way, as GitHub for the whole account is under GitHub by repository while neither is connected. Services through Composio are entries too. A client offers the kinds the list offers, and keeps no list of its own for that.
8. **It says how each kind connects: through a sign-in on the platform's own page, or through Rome's setup.** A client picks the page it shows from that answer. Not yet true for services through Composio, which connect through a sign-in on Composio's page while the list does not say so.
9. **With each message, command and press it reports the installation that the sender belongs to, or none.** It reports what the platform says, and nothing about who may use Rome. On Slack the sender belongs when Slack says that the account is an account of that workspace and not a guest. An account of another workspace that writes in a shared chat does not belong, and a direct message from an account of the workspace does. On Discord the sender belongs when the message was written in a chat of that server, and a direct message belongs to no server. A bot belongs to none. A kind that is not an official app reports none. When the platform has not answered, or its answer failed, the report is none, and never the app's own place.
10. **Of Rome's parts, only it holds a connection's credential, signing secret, read position and call rules, for Talk, Act and Watch alike.** No app holds any of them, and a follower asks Connections what can be watched. For a service through Composio, Composio keeps the access, and only Rome's Composio part knows which Composio account is behind it: an app, an agent and a client see only the service. Not yet true: Act for Slack, Gmail, Outlook, Notion and the services through Composio, and Watch for GitHub and Composio's triggers, still live in the Connector app (rome-os/rome#3552).
11. **It handles one change at a time for each kind, in the order the changes arrive.** Connecting, reconnecting, renewing, disconnecting and each setup request never overlap across the accounts of one kind, including connect attempts for an account that has no connection yet, nor across kinds that exclude each other. So no caller takes a lock or checks that what it holds is still current. A setup's start, answers and cancel are each one of these changes; the setup runs on between them.
12. **It refuses a setup request that is out of date, and answers with how the connect attempt stands now.** A request for an attempt that another has replaced, or for a step already past, changes nothing. Case: a cancel from an old tab, sent after a new attempt started in another tab, leaves the new attempt running. A cancel or a disconnect ends the attempt at once, and what it was still doing, such as a sign-in link it was making, comes to nothing. An answer names the step it answers, so one sent before its step changed that arrives after is refused too.
13. **It tells whoever follows a kind each time one of its connections changes state, or one of its connect attempts starts, moves to another step or ends.** A client shows what it was last told and works out no progress of its own. Not yet true: clients poll, and the dashboard keeps its own copy of a setup's progress.

## What it uses

What Connections takes from other parts of Rome. It uses no other part that is not listed here. The common layer that every part uses, such as storage, is not listed. Not yet true: the code still uses parts that are not listed.

- **Apps.** Connections uses its action contract to offer each kind's tools to agents, so every tool is offered and approved in the same way. It uses nothing else of Apps. Not yet true.
- **Instance.** Connections uses this Rome's identity toward Rome Cloud to ask for the grants that Rome Cloud holds, such as the Google sign-in. *Not yet agreed.*
- **Desktops.** Connections uses it to ask a device, when an agent reaches the device through a device connection. *Not yet decided.*

## Design decisions

### Chosen

- **A connection has one grant.** The grant is the credential that the connection relies on, such as a bot token, a Feishu app's id and secret, or an OAuth sign-in. Reconnecting replaces that one grant.
- **Needs setup is fixed on the platform, and broken by a reconnect.** The two never hold together: a setting is read through the grant, so while only a reconnect helps, Rome cannot read the settings. Each kind reads its settings from the platform when the connection starts and again from time to time, and reports them as the platform says.
- **A state names one step.** Working needs none, needs setup needs the named settings changed, and broken needs a reconnect. A disabled connection needs enabling, if the guardian wants it.
- **A reconnect makes a new grant, and a renewal keeps it.** What the guardian allowed under one grant ends with that grant, so giving access again never inherits what was allowed before. A renewal by the platform is not the guardian giving access again.
- **Core answers what a connection is, and the dashboard and the iOS app only show it.** Which kinds Rome offers, what each kind is called, how a connection stands and whether another account can be added come from core. A rule the iOS app would otherwise repeat belongs in core. So does every rule that filters or hides part of the Connections list, such as an unlisted kind: the `kinds` of core's `GET /api/connections` hold only what the list shows, and the dashboard and the iOS app draw it as given and filter nothing, so an iOS build already installed follows the change. A frontend keeps only display choices, such as layout and wording. What a kind lets the agent do is the one exception to the wording: core writes each kind's about, so the dashboard, the iOS app and the Android app say the same lines, and a change to them reaches every client without a release of the app.
- **Two kinds that reach one account show as one, named after the account.** GitHub for the whole account and GitHub by repository are listed as GitHub, whichever of the two is connected, because only one can be.
- **Core says when it is still checking how a connection stands.** Right after Rome's GitHub App connects, GitHub has not yet said which repositories it reaches, so core marks the account as being checked. A check is not a state: the account shows its state, and a client that shows it reads the list again soon.
- **Core says which kinds only the dashboard finishes, and a client is connected all the way or not at all.** The kind's descriptor declares it, and `GET /api/connections` marks the kind with `finishesOn: "web"` or `"computer"`. The iOS app then says to open Settings → Connections in a browser, on a computer for `"computer"`, in place of a setup it would leave half done, and opens no page itself. What a client cannot connect it does not disconnect either: the iOS app offers no Reconnect or Disconnect for such a kind's accounts, and says to manage them in a browser. An iOS build that predates the mark starts the setup and says to finish it on the web, as before.
- **An official app that is in no place needs setup.** Rome's Discord bot hears nothing while Rome Cloud binds it to no server and no person's direct messages, so the connection then needs adding to a server, and the dashboard's page makes the link that adds it.
- **Each kind reads its own platform's proof that a sender belongs to a place.** Only the kind knows the platform's fields, so one named field carries the answer and no other part reads the proof. Slack does not say in a message whether its sender is a guest, so the Slack kind asks Slack about the account.
- **Rome Cloud binds an official app installation to a Rome only as [Binding an official app installation to a Rome](official-app-installations.md) says.**
- **A Rome reaches Composio only through Rome Cloud's Composio gateway, as this Rome.** Rome holds one Composio account for every Rome, and its key lives only in Rome Cloud. Each Rome is its own user there, by its instance id, and the gateway checks that every account and trigger a Rome names is its own. A self-hosted Rome takes the same path. So a guardian connects a service with one sign-in, to the service on Composio's page, and a Rome never holds a Composio key.

- **An agent knows what is connected from a header, and what a call answers decides.** Rome's tools stay the same whatever is connected, so an agent cannot read the state from its tool list. The `<connections>` header gives it in a few lines, read from Rome's own records without asking any provider, and comes again only when it changes, so the system prompt stays cached. It is a hint from the start of the turn: a call that finds a service not connected answers `connection_required`, the same for every service, and that answer is what counts.
- **One tool asks the guardian to connect.** `connect_service` shows the card for a kind Rome connects itself, a device's capability, and, for the Concierge, a connector toolkit. It takes the kind or the name Settings shows, and answers at once, with no card, when the kind already works. A task chat's connect card goes to the guardian as the task's other cards do, forwarded to the Concierge chat, and the task goes on once the guardian connects.

### Decided against

- **A state for an error that passes by itself, such as a poll that keeps failing.** It asks nothing of the guardian, so the connection stays working while Rome tries again. Once a person has to act, it needs setup or is broken.
- **A state for a kind that this Rome cannot offer.** That is about whether a kind can be connected here, and no connection exists yet.
- **Disabled as a state.** It is the guardian's choice, not a fault, so a disabled connection never shows as one that needs fixing.
- **The dashboard chat as a connection.** It reaches no external account and no access was given for it, so there is nothing to reconnect or disconnect.
- **The guardian's own Composio account.** Signing in to Composio before connecting a service was one more account to create and one more step that could expire, and a Rome then held the guardian's Composio key.
- **A sign-in to Rome as a connection.** A guardian who disconnects an account expects to keep signing in, and a sign-in gives Rome no access that the guardian asked it to hold.
- **A connection working out whom a message addresses.** Each connection did it its own way, and one message heard by two of Rome's accounts carried one answer for both.
- **The device id as the identity of an app install.** A device id changes at every sign-in, so everything kept for an install would start again at each sign-in.
- **A member binding an installation because Rome Cloud finds them on its copy of the Rome's member list.** The copy lags the Rome while a sync is in flight, and for as long as a failed sync stays unfixed, so a removed member could keep connecting. No sign-in path trusts that copy. The Rome itself names the person when they press Connect.

### Accepted limits

- **The Slack kind keeps Slack's answer about an account for a few minutes.** Asking Slack for every message of every sender would run into Slack's limits. An account that was made a guest still belongs to the workspace for those minutes.
- **A message may arrive twice.** A platform can send the same event again, and the repeat has the same id.
- **A write to a device is lost when the device cannot be reached.** It is not kept for later. The agent says so, and the guardian asks again.
- **Rome learns that a device is offline only when an agent asks it.**
- **A Discord bot cannot show a private message inside a chat, except in answer to a command.** It sends a direct message to the account. A press on a card in that direct message belongs to no server.
- **A person who presses Connect on Rome Cloud's screen without reading it can give a place to a stranger's Rome.** The stranger's Rome can name anyone as the person who pressed Connect, and only the screen stops it.
- **A mail sent through Outlook is always a new message, never a reply in a thread.** This is the cost of the approval of the exact recipients.
- **Only one GitHub connection at a time.** GitHub for the whole account and GitHub by repository give `gh` and `git` the same token, so a grant to one is refused while the other is connected, and a sign-in through one then grants nothing. A member who shows their GitHub account in Settings → Team, so that commits name them, makes no connection: Rome gets no access through it, and it never goes through `/api/oauth/*` ([ADR](../adrs/commit-author-follows-who-asked.md)).
- **A Rome that is not linked to Rome Cloud reaches no service through Composio.** The gateway knows a Rome only by its link. A Rome linked again gets a new instance id, so it is a new Composio user, and its services are connected again.
- **A service through Composio reaches one account at a time.** With two working accounts of one service, a call to it is refused until the guardian disconnects the service and connects it once.
- **Rome's own Notion connection reaches one workspace at a time.** With two workspaces connected, a Notion call is refused until the guardian keeps one.
- **An approval to trash or comment in Notion names a page by its title, or a block by its text.** Rome checks that the title or text still matches before it changes anything, but not the rest of the page.
- **An approval to change Notion database columns names the database by its title and each column by its name and type.** It is needed only where values can be lost: removing a column or its options, changing its type, or changing a relation. Rome checks that these still match, but not the values in the column.


**Rome reads the new mail of a connected Gmail or Outlook mailbox only while someone follows it, and stores no copy.** Mail lookups and Dream read the mailbox itself, followed or not ([Pull](../architecture/pull.md), [Mail collection](../architecture/mail-collection.md)).

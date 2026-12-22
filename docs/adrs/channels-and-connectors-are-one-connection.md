# Channels and connectors are one Connection, gated by named grants

- **Status**: Accepted
- **Date**: 2026-08-11
- **Architecture**: [Channels](../architecture/channels.md)

## Context

Two vocabularies cover the same ground. A channel is a conversational surface with an adapter, an inbound message hook, and a reply path. A connector is a credentialed operation surface that actions invoke, with webhook ingestion bolted on beside it to trigger routines. The line between the two follows which subsystem a service was built in rather than what the service affords.

Real services cross that line. Slack is one service carrying a conversation surface, an operation surface, and an event stream, and a single OAuth dance authorizes all three. GitHub has operations and webhooks and no conversation, so the channel vocabulary excludes it, even though its inbound webhook is the same "the service pushes to Rome" affordance a channel's inbound stream is. Discord offers a bot token that drives conversation and a separate user OAuth that drives operations.

Authority does not arrive as one credential per service. The unit is the conferral — one act in which the guardian hands Rome authority the service thereafter accepts. Slack's one dance mints a bot token and a user token, which is one conferral holding two tokens. A service that confers bot authority and user authority in separate acts needs two grants. Webchat needs none at all. One conferral can serve several capabilities, and one capability can depend on several conferrals.

Partial availability is an ordinary state rather than a fault. A dead grant has to relock the capabilities that need it while the rest of the connection keeps running. Callers also need the reason a capability is unavailable before any credential exists: whether to confer a named grant, to create a subscription, or that the service can never do that at all. A boolean cannot carry any of those three answers.

The industry default keeps the two stacks apart and authorizes each on its own, and it gives an integration one credential plus a runtime `isConnected()` or an auth check at the call site. Rome shipped that default, with channel credentials in the settings table and connector credentials in provider accounts. One service is two records under it, wired through two subsystems, authorized twice, with two health stories. Connection setup pulls the other way: every channel connects through [one server-owned setup protocol](../architecture/channels.md#connection-setup), which needs one thing to address a setup at.

## Decision

Every external service Rome wires to is reached through one kind of thing, a Connection: a set of named grants, where one grant is one conferral, plus up to three capabilities — Talk, Act, and Watch — each declaring which grants it needs. A capability handle is non-null exactly when the integration implements that capability and every grant it needs is live. A Watch the service feeds only under a resource subscription also needs one active subscription.

A service carries at most one Connection. The original design chose the opposite — connections minted per connect, so two Slack workspaces would be two Connections — and that half was not carried into the implementation. The shipped registry refuses a second connect for a service it already holds, and a unique index on the service column enforces it in the database. This record covers the unification of channels and connectors, which shipped. The per-connect cardinality is a design that did not.

## Alternatives

- **Keep channels and connectors as separate subsystems, as the industry default does.** Rejected because the split is drawn on Rome's build history rather than on what a service affords, and services do not respect it. One service ends up authorized twice into two credential records that drift. Slack cannot spend its single OAuth dance on both its conversation and its operation surfaces, and GitHub sits outside the conversational vocabulary while needing the same inbound delivery a channel needs.
- **Unify the credential store and leave the two runtimes in place.** Rejected because the mismatch is in which affordances a service has, not only in where its token sits. Webhook ingest still hangs off the connector runtime as a separate thing, and a shared inbound stream that carries both chat messages and non-message events has to be received twice, once per subsystem.
- **Give a connection one credential, the way an integration usually carries one.** Rejected because authority arrives per conferral, not per service. One credential forces a service with two independent conferrals into an all-or-nothing connect, and it makes partial availability unrepresentable, so a dead operations credential would take conversation down with it.
- **Fix each capability to a designated credential — conversation on the channel credential, operations on the connector credential.** Rejected because real services break the pairing in both directions. Telegram's single bot token serves conversation and events together, GitHub's event delivery needs no grant at all because its verification material is Rome-minted, and every such service becomes a special case in framework code.
- **Keep one capability object per integration and answer availability with a runtime check, either `isConnected()` or a 401 from the attempt.** Rejected because the check becomes a discipline every call site has to remember, and the object outlives the authority it was built on. A revoked credential leaves a live handle that still looks callable, and the failure surfaces as a provider error deep inside an action instead of a locked capability at the edge.
- **Let a capability read its credential from the store at call time instead of receiving it at build time.** Rejected because a long-lived instance then runs against stale authority after a rotation or a revoke, and every integration has to re-implement its own reload. Rebuilding the capability per grant epoch puts that behavior in one place and makes the non-null invariant structural.
- **Expose availability as one connected boolean per connection.** Rejected because degradation is per grant and the guardian-facing answer has to name what to do. A boolean cannot say which grant is missing, cannot distinguish an unconfigured subscription from a missing conferral, and cannot express a connection whose conversation runs while its operations are locked.
- **Keep webhook ingestion as its own subsystem outside connections.** Rejected because unsolicited inbound delivery is the same affordance a conversational inbound stream is, and a separate subsystem re-authorizes and re-verifies a service the connection already holds authority for. Origin verification and delivery dedupe would then exist twice, with two chances to fail open.
- **Design connecting a service and using one as a single problem, so conferral flows and capability wiring share a contract.** Rejected because the two change on different clocks and would drag each other along. They agree on the grant ledger and two crossing signals, which is enough for either side to move, and widening that agreement puts guardian-facing interaction back inside the code that invokes operations.

## Consequences

One service reads as one thing. It carries at most one connection, with one connect surface, one credential ledger, one health story, and one set of capabilities the guardian can reason about. Adding an integration means naming its grants and declaring which of the three capabilities it implements and what each needs, with no subsystem to choose between. Partial availability becomes ordinary discovery rather than a special state, and a locked capability is unreachable because there is nothing to call.

The costs land on builders and on callers. The degenerate case — one credential, one capability — still pays the grant vocabulary. Capability instances are rebuilt whenever a grant they need changes state or credential, so an integration holds no state across epochs. A long-lived stream reports its faults through a fault channel, while a credential a service refuses mid-call reaches the caller and grant state at once. A caller wires per unlock epoch through the registry rather than holding a handle for the process lifetime. A conferral or a renewal rebuilds the capability, and only material the transport rotates on its own updates in place.

The one-connection-per-service rule is the other cost. A guardian who wants two accounts of one service cannot have them, and a second connect attempt is refused with the duplicates named for an operator to resolve. Person resolution keys on the service rather than on the connection.

Future diffs must respect:

- Every external service Rome wires to is reached through a Connection. A new conversational surface or a new credentialed API does not earn its own subsystem, and neither does webhook ingestion.
- A service holds at most one Connection, and the uniqueness sits in the database rather than in caller discipline. Widening that to several accounts of one service is its own decision, taken against the registry and the index, not an application of this record.
- A grant is one conferral, not one token. One dance minting several tokens stays one grant, and two independent conferrals stay two grants.
- Capabilities declare the grants they need, and the relation stays many-to-many. Discovery answers before any credential exists, which is what the declaration is for.
- A capability handle is non-null if and only if the capability is implemented, all the grants it needs are live, and a subscription-gated Watch has an active subscription. Nothing gates the handle on a runtime connectivity check, and no handle survives its grant epoch. Transport health rides beside an unlocked capability as a reported degradation, and it never removes the handle or moves grant state.
- Degradation stays per grant. A dead grant relocks only the capabilities that need it, and the rest of the connection stays live.
- Availability answers with a reason: the exact missing grants, a missing subscription, or an unsupported capability. A boolean is not an answer.
- Origin-verification material is not a grant product and stays out of the credential, so deliveries remain verifiable while a grant is degraded.
- Connecting and using stay joined only at the grant ledger and the two crossing signals. A conferral flow does not reach into capability wiring, and a capability does not drive guardian interaction.

## Amendment (2026-09-28): a channel is not a Connection

The decision above unified credentials, capabilities and webhook ingestion under Connections, and it stands for those. It also read a conversational surface as a Connection's Talk, and that half is withdrawn. A channel is a separate concept: a name plus the ports `send`, `inbound`, `accounts` and `messages`, each of which may be null ([Channel ports](../architecture/channels.md#channel-ports)).

A Connection's Talk may back a channel's `send` and `inbound`. The correspondence is incidental. WhatsApp's `accounts` and `messages` are answered by Rome's synced tables, the WeChat personal account's by its Connection's client reader, and webchat's turns start from its own route rather than from its Connection. The `messages` of a Telegram user account, Discord, email and webchat are answered by their Connection's history read, since no store of Rome's holds them for the channel. A channel whose ports have several backers is still one channel.

App actions reach channels by name through one service, not through Connections. It picks the Connection a send or a history read goes to, and it answers the same way in the main process and in a worker ([Channels for app actions](../architecture/channels.md#channels-for-app-actions)). A Connection's Talk is internal to core, and the app SDK does not export it.

This amends one "future diffs must respect" rule: a new conversational surface does not have to be a Connection. A new credentialed API or webhook stream still does.

## Amendment (2026-10-08): a channel is one presence on a platform

A channel is one of Rome's presences on a platform: one bot, one signed-in user, one mailbox. Its name is its service's. Telegram carries two channels, the `telegram` bot and the `telegram_user` signed-in account, and WeChat carries `wechat` and `wechat_user` the same way. Nothing above the channels of one platform merges them, and the platform is not a name Rome stores.

Links and stored rows name the channel. A person Rome reaches through both Telegram channels is two accounts, and their links join them into one person.

A service holds at most one Connection, so a channel's live ports have one Connection behind them. Widening that is still its own decision. When it is taken, a second presence of one service is a second channel with its own name, never a second Connection merged into the first.

This narrows the amendment above without withdrawing it. A channel's ports may still have several backers, such as synced tables and a Connection's Talk. "One presence" says whose channel it is, not how many things answer for it.

## Amendment (2026-10-15): several Connections per service

A service may hold several Connections, and the store does not limit it: the unique index on the service column, `connections_service_unique`, is dropped. The registry still guards every existing path. `ConnectionRegistry.connect` refuses a service that already holds a Connection, so the code that reads a service's one Connection keeps working. Only a caller that asks for another account of a service mints a second. `POST /connections` does so through `connectUnusedOrAnother`, which first hands back a Connection of the service that no conferral has ever filled, so an abandoned add-account attempt is reused rather than piling up, and mints through `connectAnother` only when there is none. The service's descriptor opts in with `severalAccounts`. A second Connection is a second presence, so it backs a second channel with its own name, as the amendment above requires.

The first channel of a service carries the service's name, because data stored before channels were recorded spells it. Every later channel gets an opaque id, and a screen that shows a channel labels it from the account behind it, never from the name. When a Connection is removed, its channel keeps its name and its conversations, and the service's next Connection takes that channel back, the service-named one first, before a new one is made. People, pairing and channel policies key an account by its service, so an address reached through a later Telegram channel is the same account as on `telegram`.

This narrows two earlier sentences. The decision above says "A service carries at most one Connection", and the 2026-10-08 amendment says "A service holds at most one Connection". Both now hold per channel: a channel's live ports have one Connection behind them, and a service may hold several.

### Alternatives

- **Hold several bots' grants on one Connection.** Rejected because several channels would then share one talker and one health state, so one revoked bot would take down every channel of that service.
- **Merge a second backer into the service's existing channel.** Rejected because each bot is a separate member wherever it is added. A merged channel cannot tell the bots' conversations apart or link each bot to its own agent.

### Consequences

Uniqueness rests on the registry, not the database. Within the one Rome process, the per-service mint lock holds it, and `connect` refuses a second Connection under that lock. The "future diffs must respect" rule on Connection uniqueness becomes: a Connection backs exactly one channel, and a channel's live ports are backed by one Connection.

## Amendment (2026-10-16): an agent linked to a channel

A channel can be linked to an agent, which answers in that channel's conversations ([An account's agent](../architecture/channels.md#an-accounts-agent)). A channel with no linked agent is silent and does not fall back to main. Main is linked like any other agent. On one platform an agent other than main is linked to at most one channel. Main is exempt because it answers a platform's bot and its signed-in user at once, as it does on Telegram. Every backed channel of a linkable service is linked to main on upgrade, and a linkable service's first channel is linked to main when it is made, so existing and first bots keep answering.

Rome stores each channel's platform as a fixed value mapped from its service ([`platform.ts`](../../packages/api-types/src/platform.ts)). Feishu and Lark are one platform, `telegram` and `telegram_user` are one, and `wechat` and `wechat_user` are one. Every other service is its own platform. The one-agent-per-platform rule counts by it. The 2026-10-08 amendment's "the platform is not a name Rome stores" is withdrawn. Its rule that nothing above the channels of one platform merges them stands.

### Alternatives

- **Let main answer wherever no agent is linked.** Rejected because a guardian who moves an agent to another account would leave the old one answering as main, which is not what moving it means. Linking main makes who answers explicit on every account.
- **Parse the platform out of a channel id.** Rejected because a later channel's id is opaque, and `telegram_user` would need a parsing rule of its own. A fixed mapping from the service answers the question once.

## Amendment (2026-10-20): an account exists only while it is connected

Adding another account of a service mints its Connection at the end of the setup, not ahead of it. The setup starts addressed to a new account of the service, and its terminal conferral mints the Connection and its channel, as it already does for a service's first Connection. `POST /connections` and `connectUnusedOrAnother` from the 2026-10-15 amendment are withdrawn.

An account here is a Connection of a service with a Talk that names its accounts by its own id for them: a Telegram or Discord bot, a Feishu app, the signed-in Telegram user. Revoking the last grant an account holds removes it, and boot removes any account it finds with no grant held. Every other Connection, email's included, stays after its last grant goes.

A linkable service's next Connection never takes back a released channel, the same account's included, so every account that connects starts fresh and none inherits another's conversations, settings or agent sessions (#1073). Its channel gets the service's name if no channel holds it and an opaque id otherwise, and it is linked to main when it is the service's only connected account. A released channel and its history stay stored, reached by nothing. Services that take no agent keep taking their released channel back, since apps address their one channel by the service's name.

### Alternatives

- **Keep minting ahead of setup, and hide accounts that hold no grant.** Rejected because the hidden rows still back channels, take names and count against the one-agent-per-platform rule.
- **Give a released channel back to the same account when it connects again.** Rejected to keep one rule for every account that connects: it starts empty.

## Amendment (2026-10-20): an agent linked to any number of channels

An agent can be linked to any number of channels, several on one platform included. The one-agent-per-platform rule from the 2026-10-16 amendment is withdrawn, and so is its partial unique index `channels_platform_agent_unique`. A link changes only the channel it names: linking agent X to channel B leaves X linked to channel A. Main's exemption goes with the rule, so main is linked like any other agent in every respect.

Each channel keeps its stored platform, mapped from its service as the 2026-10-16 amendment sets out, and `GET /api/channels/accounts` reports it. No rule counts links by it.

### Alternatives

- **Keep the rule and let a guardian lift it per agent.** Rejected because the rule protects nothing: each channel answers only its own conversations, so an agent on two channels of one platform answers two separate sets of conversations, as main already does.

## Amendment (2026-10-21): Feishu and Lark are two platforms

Feishu and Lark are two platforms, because one account cannot sign in to both. A channel of the `feishu` service is on `lark` when its app's domain is `lark`, and on `feishu` otherwise ([`platform.ts`](../../packages/api-types/src/platform.ts)). The domain comes from the app grant's profile when the channel is made. `telegram` and `telegram_user` stay one platform, and so do `wechat` and `wechat_user`. The 2026-10-16 amendment's "Feishu and Lark are one platform" is withdrawn. A channel's id and its conversations do not depend on its platform, so only the stored platform and the name the dashboard shows for it change. `GET /api/connections` reports each account's platform beside its channel, which is how the dashboard tells a Lark account from a Feishu one. On upgrade, each channel whose Connection holds a Lark app moves to `lark`.

### Alternatives

- **Add a `lark` service.** Rejected because Feishu and Lark share one SDK, one setup and one adapter, and differ only in the host the app talks to. The domain already tells them apart.

## Amendment (2026-10-21): Rome never picks an account's agent

Narrowed by the 2026-11-20 amendment: a newly connected account of a kind that declares it, today only Rome's Slack app, starts with the Concierge. For every other kind this rule stands.

A newly connected account of a linkable service has no agent, so it is silent until the guardian links one. Connecting an account and linking its agent are two operations, and no step can make them one, so an account always passes through a state with no agent. The 2026-10-16 amendment's "a linkable service's first channel is linked to main when it is made" is withdrawn, and so is the same rule in the 2026-10-20 amendment. An account already connected keeps the agent it has. The boot pass that records a channel for a Connection from before channels were recorded links main, since that account answered as main before accounts took agents, as migration `0081` kept main for the channels recorded then. Where the dashboard asks for an agent is the dashboard's choice.

### Alternatives

- **Link main to a service's first account.** Rejected by the guardian: Rome choosing an agent nobody asked for is confusing.

## Amendment (2026-10-21): a newly connected account gets an opaque id

A linkable service's account that connects through setup gets an opaque id, even when no channel holds the service's name. So an account's id is one no earlier account had, whatever happens to the earlier account's row. Only the boot pass that records a channel for a Connection from before channels were recorded gives a linkable service's channel the service's name, since that data spells it. A service that takes no agent keeps naming its first channel after itself, since apps address that channel by the service's name.

### Alternatives

- **Name a service's first channel after the service, as before.** Rejected because the name then depends on whether an earlier account's row is still stored, which ties every later account to that row.

## Amendment (2026-10-25): the dashboard chat is not a connection

A connection is Rome's access to one external account ([connections.md](../design/connections.md)). The dashboard chat reaches no external account and holds no grant, so it is not one. Rome serves the webchat channel itself: it sends by storing the reply in its chat and reads what was said from the same records. Migration `0090` removes its Connection and that Connection's channel record. The Connections page does not list it. A visitor who signs in to the dashboard chat proves who they are, which gives Rome no access to act as anyone, so visitor chat would not make it a connection either.

### Alternatives

- **Keep webchat as the one connection with no grant.** Rejected because the rule that a connection holds exactly one grant would need an exception, and the guardian could neither fix nor disconnect it.

## Amendment (2026-11-20): a newly connected Slack app account starts with the Concierge

A connection kind can declare that a newly connected own account of it starts with the Concierge as its agent, so it answers from its first message with no step to link one. Only Rome's own Slack app declares it. Every other kind starts with no agent until the guardian links one, as before. The 2026-10-21 amendment's "Rome never picks an account's agent" stands for every other kind. The account answers as the guardian's Concierge: connections are the instance's, the guardian makes them, and a visitor's Concierge lives only on the dashboard. Someone else who writes to the account reaches that same Concierge, under the bond level and outgoing-message checks every agent on an account already has, and in a shared turn. An account Rome already has a connected account for keeps its agent, unlinked included, so connecting it again or fixing its connection changes nothing. The guardian can still switch or unlink the agent. Connecting and linking stay two operations on two records, and connecting a kind that declares it links the Concierge in the same transaction.

On a connection the Concierge answers in plain text, whether a kind linked it at connect or the guardian linked it by hand. Its tools and actions that need a Concierge chat on the dashboard, to speak, react, start and read task chats, follow things and manage a task's checks, are not given to it there, since there they would act for the guardian whoever wrote. Nor is `defer`, since a reply a wake-up sends skips the outgoing-message check. A renewed session there starts with no handoff, since the handoff's replay names every sender the guardian. Its text is the reply, and it gets its own instructions there in place of the dashboard ones, which tell it to speak through `say` and close each turn with a private `done`. Making a chat on a connection one of the guardian's Concierge chats, with tasks and follows, is later work.

### Alternatives

- **Start every newly connected bot account with the Concierge.** Withdrawn: the guardian closed that change. Only a kind that declares it does.
- **Keep a newly connected Slack app account silent until the guardian links an agent.** An account that says nothing after setup reads as broken.
- **Link main.** Rejected because the Concierge is the agent the guardian talks to.
- **Answer as the Concierge of whoever writes.** Rejected because only a dashboard user has a Concierge, and an account on a platform does not say which dashboard user, if any, a sender is.

## Amendment (2026-11-20): the personal WeChat connection is removed

`wechat`, the official bot service, is WeChat's only connection. Rome does not offer `wechat_user`, the guardian's own account read through a WeChat client in Rome's container. Channel records stored for `wechat_user` stay and still map to the `wechat` platform. Rome skips their Connections at boot, as it skips any Connection whose kind is not registered.

## Amendment (2026-11-26): the WeChat bot connection is removed

Rome has no WeChat connection. Rome does not offer `wechat`, the official WeChat bot that the guardian connected by scanning a QR code. A stored `wechat` Connection stays in the store, as a stored `slack_bot` one does: its Connection, its grant, which holds the bot token, its channel records, chats, messages, connected accounts and chat rules are all kept. Boot skips it with a warning, as it skips any Connection whose kind is not registered, so nothing lists it, starts it or sends through it. The `wechat_user → wechat` platform mapping stays for the channel records that name the personal connection.

## Amendment (2026-11-21): the kind of connection decides an account's agent

Nobody picks an account's agent, and the dashboard has no page for it. An account of a kind that takes an agent is answered by main, the agent that answered every account before accounts took agents, or by the Concierge when its kind declares it, today only Rome's Slack app. Every such account answers from its first message, and Rome listens to every account. The 2026-10-21 amendment ("Rome never picks an account's agent") is withdrawn, and so are the guardian's link, switch and unlink operations from the 2026-10-16, 2026-10-20 and 2026-11-20 amendments. Own account and delegate still follow from the kind of connection. The connected account keeps the agent column it stored, and nothing reads it to answer, until a later change drops it.

### Alternatives

- **Keep the stored link, start every bot on main, and only remove the page.** Rejected because it keeps a choice nobody can make, and an account Rome left silent stays silent with nothing to fix it.
- **The Concierge on every account.** Rejected by the guardian: return to what Rome did before accounts took agents.

## Amendment (2026-11-21): the Slack bot connection is removed

Rome's Slack app is Slack's only chat connection. Rome does not offer `slack_bot`, a Slack app the guardian made from a manifest link and connected by pasting its bot token and app-level token. A stored `slack_bot` Connection stays in the store, as the personal WeChat connection's did: its Connection, its grant, which holds its tokens, its channel records, chats, messages, connected accounts and chat rules are all kept. Boot skips it with a warning, as it skips any Connection whose kind is not registered, and every other surface reads Connections through the registry, so nothing lists it, starts or renews it, sends through it, or counts it as Slack being connected. Its tokens are not revoked at Slack: the guardian revokes them there.

## Amendment (2026-11-21): the Slack sign-in connection is removed

Rome's Slack app is Rome's only connection to Slack. Rome does not offer `slack`, the Rome Cloud OAuth connection that acted in a workspace with the guardian's own Slack tokens. An agent acts on Slack through the app, which keeps its token to itself. A stored `slack` Connection stays in the store, as a stored `slack_bot` one does in the amendment above: its Connection and its grant, which holds the guardian's tokens, are kept, boot skips it with a warning, and nothing lists it, starts or renews it, or counts it as Slack being connected. The token file an older build wrote for the sign-in, `/run/rome/slack-oauth-token` or the path `ROME_SLACK_TOKEN_FILE` names, stays too, and nothing reads it. The tokens are not revoked at Slack: the guardian revokes them there.

## Amendment (2026-11-30): the Concierge on a connection is the same Concierge

The Concierge on a connection has the same instructions, tools and actions as on the dashboard. It speaks through `say`, follows things, sets checks with `defer` and renews with a handoff. Only where a message goes differs: `say` sends it to the platform, a follow, a check and a task started there report to that chat, and a tool that needs a card answers that this chat shows none, so the Concierge says it in words. A renewal's replay names each sender there as the Concierge reads them on that platform, not as the guardian. This replaces the 2026-11-20 amendment's second paragraph.

### Alternatives

- **Keep instructions of its own on a connection.** Rejected by the guardian: two prompts drift apart, and one agent should have one setup.

## Amendment (2026-12-22): the guardian's own Discord bot is removed

Rome's Discord bot is Rome's only connection to Discord. Rome does not offer `discord`, a Discord bot the guardian made in Discord's developer portal and connected by pasting its token. A stored `discord` Connection stays in the store, as a stored `slack_bot` one does in the 2026-11-21 amendment: its Connection, its grant, which holds the bot token, its channel records, chats, messages, connected accounts and chat rules are all kept. Boot skips it with a warning, and nothing lists it, starts it, sends through it, or counts it as Discord being connected. The token is not revoked at Discord: the guardian resets it there.

Three things go with it. An agent hears a server's message only when it mentions Rome's bot, no chat rule can be set on a Discord chat, and Discord offers none of Rome's slash commands.

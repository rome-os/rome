# docs/domains/

The language Rome's code, docs and dashboard share for chats, accounts, agents, connections and persons, written with the guardian as the domain expert. It follows Domain-Driven Design: the language is split into contexts, each answering one question, and inside a context every word has one meaning. The code carries the same words, so a reader of the code reads the model.

This folder, with the docs in [`../design/`](../design/template.md) that the table below names, is the source of truth for what these words mean. Other docs link here instead of defining them again, and [`concepts/`](../concepts/index.md) holds the terms that lie outside these contexts.

## Contexts

| Context | Its question | File |
|---|---|---|
| **Chats** | Who said what, where, and as whom | [chats.md](chats.md) |
| **Connections** | What access Rome has to which external account | [../design/connections.md](../design/connections.md) |
| **Participation** | When an agent takes part in a chat, what wakes it, what it reads, and where it speaks | [participation.md](participation.md) |
| **Agents** | What an agent is and how it runs | [agents.md](agents.md) |
| **Identity** | Which person an account belongs to, and which accounts are a person's | [../design/identity.md](../design/identity.md) |
| **Access** | Who has a role in this Rome, and which | [../design/access.md](../design/access.md) |

```mermaid
flowchart LR
    Connections["Connections<br/><i>what access Rome has to which external account</i>"]
    Chats["Chats<br/><i>who said what, where, and as whom</i>"]
    Participation["Participation<br/><i>what wakes an agent, what it reads, and where it speaks</i>"]
    Agents["Agents<br/><i>what an agent is and how it runs</i>"]
    Connections -- carries messages --> Chats
    Participation -- reads --> Chats
    Participation -- speaks --> Chats
    Participation -- starts a turn --> Agents
    Chats -. which agent speaks through this account .-> Agents
```

Connections carry messages between chats and Rome. Participation sits between Chats and Agents: it reads the chat's record, speaks back into it, and starts an agent's turn. The dashed line is the link the guardian sets on a [connected account](chats.md#connected-account) after connecting it, as a separate step: which agent speaks through it. An account may have none. Chats follows the definitions of Connections and Agents and changes neither, and Connections never names an agent. Connections and Agents do not depend on each other.

Who is behind an account is [Identity](../design/identity.md)'s answer, and which role that person has is [Access](../design/access.md)'s. Neither decides what happens to a message. Connections and Identity do not depend on each other, so a disconnect takes no account from anyone.

The code in `@rome/core` is split into more contexts than these, one folder each under `packages/core/src`. Each folder's `README.md` says what it owns, such as [`chats/README.md`](../../packages/core/src/chats/README.md).

## How to read a context file

Each word has a heading, its meaning in one or two sentences, and the rules that go with it: identity, lifetime, operations, and what must stay true. A context file ends with the alternatives decided against, each with the force that killed it, so a settled question is not argued again.

## How to change the language

- A new word enters its context file before it enters code, UI copy or a doc. If it fits no context, it is not one of these words and belongs in [`concepts/`](../concepts/index.md).
- A change to a rule lands in the same PR as the code that follows it.
- One meaning per word within a context. A word that needs two meanings is two words.
- The rules for writing here are in [`authoring/domains.md`](../authoring/domains.md).

## Where the code stands

The language is the model. The code holds most of it and owes the rest. A reader of `main` can rely on:

- An account that takes an agent keeps its agent across a disconnect, and connecting the same account again finds it. A different account is a different connected account and inherits nothing.
- Rome listens to an account that takes an agent only while one is linked. An account that takes no agent is always listened to.
- A newly connected account starts with no agent, and the guardian links one afterwards. Only a kind that declares it, today Rome's Slack app, starts a new own account with the Concierge.
- An agent can be linked to any number of accounts, several on one platform included, and an account has one agent in storage.
- Feishu and Lark are two platforms.
- The dashboard and docs say account, agent, connect and disconnect.
- An account belongs to at most one person, and Rome never decides whose it is from what a sender says about itself.
- Whose an account is is keyed by platform, not by kind of connection.
- Rome never asks a sender to pair. A sender whose account belongs to nobody is admitted.
- The Assistants page sends to a place, the direct message that reaches the account. Rome does not store a message's delivery yet: a message is recorded once the platform took it, and a refused one is not recorded.
- An assistant's chat is on one Assistants page that switches between assistants, each marked with its kind, from the moment Rome knows the assistant, and the guardian can add the page to the sidebar. Other Romes are left out.
- What the guardian writes in an assistant's chat goes to the assistant and wakes no agent.
- An [account code](../design/identity.md), sent in a direct message to one of Rome's accounts, adds the account it came from to the person the code belongs to. A person connects a Discord account in Settings → Team, or on the page of Rome's Discord bot connection, with no code, and their direct messages to Rome's Discord bot go to the Rome where they connected it last. A person connects a Slack account in a workspace of Rome's Slack app in Settings → Team too, with no code.
- Disconnecting the last of Rome's accounts on a platform takes no account from anyone.
- The guardian can start topic chats beside the Concierge's main chat. Each follow and each task reports to one Concierge chat. Immediate mail alerts use the follow's chat; cross-source briefs use the owner's main chat.
- The dashboard's chat list has two modes, or only Concierge mode on a Rome whose layout is Agent only, the default for a new Rome. Chat mode lists the common chats and fork chats under Projects, and Concierge mode lists the main chat, its topic chats and the task chats. The home page opens the main chat. In Concierge mode the rail's Chat entry opens the Concierge chat last opened on the device, else the main chat. Only a common chat or a fork chat can be forked.
- The guardian and every dashboard admin each have their own Concierge, with their own follows, tasks, brief schedules, quiet hours and time zone. Memory is shared.
- Each Concierge chat's task list, labelled Tasks, lists its tasks, checks, follows and the routines that send into it, for every member. The owner's main chat also lists their daily briefs, for the owner alone. The dashboard has no checks strip.
- Rome's own routines, which watch a follow's events or run someone's daily briefs, are routines no one pauses, renames or deletes as a routine. Core decides which routines they are. The Routines page shows a person their own daily briefs read-only and leaves a follow's routines out. A follow and the daily briefs show in Tasks. Mail is collected by core, not by a routine, for as long as its connection lasts.
- For account connections, the grant names the account by platform and the platform's own id. Remote MCP connections identify servers without accounts, including when they use tokens or OAuth (planned).
- At most one connection reaches an account across every kind of connection on its platform.
- A fix that reaches another account ends the connection and starts a new one to that account, in one step, for every account connection, email, WhatsApp and the sign-ins such as GitHub included. The dashboard says so when the setup finishes.
- Connecting through a setup flow is one step: the connection exists only once setup succeeds.
- What a connection lets Rome do is fixed by its kind.
- Connections answers working, needs setup or broken for each connection, and the dashboard shows it as given.
- The dashboard chat is Rome's own channel, not a connection.
- Rome's account record knows its platform and the platform's own id.
- An account's connection is found by its platform and the platform's own id: the connection whose live grant reaches them.
- Each authenticated connection declares one grant, and everything it lets Rome do needs that grant. An explicitly anonymous MCP server works without a grant across restart (planned). Missing credentials never imply anonymous access.
- Rome saves each authenticated connection whole, with its one grant.
- Renewing replaces the credential and preserves grant identity. Giving access again creates a new grant.
- Connecting through a sign-in such as GitHub is one step, and a sign-in Rome rejects leaves no connection behind.
- Disconnecting ends every connection, whatever its kind, and connecting again makes a new one.
- Chats keeps a connected account by its account, the platform and the platform's own id. It is made when a connection first reaches the account, and it outlives the connection.
- A disconnected account's record stays, as disconnected, and every chat keeps its whole history. Connecting the same account again finds it.
- The kind of connection alone says whether an account takes an agent, which agent, and whether it speaks as its own account or as a delegate. The dashboard shows them.
- The code says chat, act and watch for what a connection lets Rome do.

Diffs still owed to the model, each a change of its own:

- Only [Access's steps on members](../design/access.md) read or write [Identity](../design/identity.md) yet. The parts that work with a person move onto it one at a time.
- Every check of who may use the dashboard still recognizes the guardian by the guardian's seat, not by the guardian's role among the [members](../design/access.md).
- A fix that reaches another account ends the connection and starts a new one to that account, in one step, and the dashboard says so. Today it is refused.
- Chat replaces conversation in the dashboard, the docs and the code.
- The per-chat agent override is removed, with a migration.
- The connected account still stores an agent, written from its kind of connection and read by nothing that answers. It is dropped, with Rome's listening check that reads it.
- One group is one chat across all of Rome's accounts in it.
- A Feishu person is one account across all of Rome's Feishu accounts, by the tenant-wide id.
- The participants of a chat are the platform's member list.
- Adapters deliver every message, and the reply rule is applied after delivery.
- A thread's messages are the parent chat's, marked by thread.
- Messages are stored as text, attachments and widgets from one catalog, each readable as plain text, and a press on a widget is a message of its own. Each platform draws the widget kinds it can.
- The reply rule takes the value "when it is needed", backed by the lightweight check.
- A woken agent gets the recent messages of its place as its default view, and a tool to read more of the chat.
- A message to a chat other than the one the agent was woken in waits on an approval card.
- A sign-in to Rome makes no connection and changes none. Today a sign-in with GitHub or Google still connects that provider when Rome holds no connection to it, and renews the grant of a connection that reaches the same account (#1667).
- Code, docs and the dashboard say platform for where an account lives and kind of connection for how Rome got in. Neither says service.
- The channel record goes.
- Email and WhatsApp accounts lose Rome's reach at disconnect like every other, and connecting again reaches the same connected account.
- Messages, participants and apps name an account by platform and the platform's own id, never by a channel name.
- A device connection is working, needs setup or broken, and enabled or disabled. Today it is working, off or broken.

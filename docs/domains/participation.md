# Participation

When an agent takes part in a chat: what wakes it, what it reads, and where it speaks. Participation reads the record [Chats](chats.md) keeps and speaks back into it, and starts a turn of an [agent](agents.md). The pattern both ways is the same: Chats keeps the record and offers it, the agent judges what to read and where to speak, and a guardrail bounds the speaking.

## Speaker

A speaker is one of Rome's accounts in a place, with the agent that speaks for it there. It is read off the agent's session, not stored.

- A session is in a chat when it has a speaker there. The session keeps its own id. No table holds speakers and nothing names one by an id of its own.

## Entry

Whether what someone says or presses on a connection may start anything. [Access](../design/access.md) answers it, once, for the account the connection names and the installation the connection says the sender belongs to, when the connection hands it in. A message, a command and a press all pass the one place that asks, before any agent or app sees them.

- The guardian and a member are let in by any account of theirs, as they are at that moment. The account of an agent in the guardian's own Rome Cloud account is one of the guardian's ([Access](../design/access.md)).
- An account nobody holds is let in as a **community account** when the installation the connection reported for it is trusted. Entry hands Access that report as the connection made it, and never the installation of the chat in place of the sender's.
- Anyone else nobody in Rome holds is **unknown**. Anyone else is refused: a person with no role, a member whose sign-in Rome cannot find, a sender whose address the connection could not verify, and everyone when no answer can be had.
- The answer is asked before anything hears the message, and stays with it. The message of someone not let in is recorded in its chat and wakes no agent, and no app hears it. An agent woken later may read it.
- What a message starts is the work of who said it, so a turn acts for the guardian, the member or the community account it was let in for, and nothing inside asks again who that is. There are two exceptions. The actions on the guardian's personal data refuse any turn that is not for the guardian, and the actions on devices refuse a turn for a person outside the team ([Access](../design/access.md)).
- What a message starts also has a **tier**, which decides the turn's tools ([Access](../design/access.md)): team for the guardian or a member, community for a community account. A community turn has limited tools, and a team member's message waits for its own turn rather than join a community turn, as a community account's message waits for its own.
- A [command](../design/connections.md) and `/stop` pass the same entry. Anyone let in uses every command, and stops any turn. Anyone else's does nothing, and a refusal shows only to them. A press on a card passes the same entry, and a Feishu group's settings card is sent only when someone let in asks for it. A press by anyone else gets no answer at all, and their ask for a card is recorded as any message of theirs is.
- Whom the wake gate would wake for, and what Rome starts itself, are other questions: entry comes before the one and never asks about the other.
- A message from an unknown sender that addresses one of Rome's [own accounts](chats.md#own-account) can be told of once it is on record, at most once, and nothing waits for that. What a bot or an app posted, and what one of Rome's accounts said, is never told of.
- Rome answers such a sender with a link to the dashboard's connect page, where a person gets a code to send back. An account on Rome's own Discord bot or Slack app gets a link to Settings → Team instead, where a person connects it with no code. A guardian's own Discord bot keeps the code. The link is the same for everyone, so Rome answers in the chat itself, to the sender alone where the connection offers that, at most once a day for an account. An answer the whole chat sees goes to a chat at most once in ten minutes, and an account it holds back is answered later.

## Wake

The moment a message is judged to need the agent and the agent starts a turn. The chat's [reply rule](chats.md#reply-rule) decides it.

- The wake is decided on a message already recorded in its chat. A message that wakes no agent stays in the record, and the agent reads it when it next catches up. Until its wake is decided, no turn catches up on it, since it may yet start a turn of its own.
- Not every message wakes the agent. Under "when it is needed" a lightweight check decides whether the message needs the agent, and a mention always does.
- What the guardian writes in an [assistant's](chats.md#assistant) chat wakes no agent. It goes to the assistant, and main wakes on the assistant's answer.
- A woken agent first catches up on what it has not seen, then acts.
- Waking and speaking are two decisions. A woken agent may read, remember and act with its tools, and end its turn without saying anything in the chat.

## Wake gate

The check that decides whether a message from someone [let in](#entry) wakes the agent. It looks at where the message was said and how it addressed the agent, never at the text, and answers *wake*, *quiet* or *block*.

- A chat switched off wakes nobody, and a policy that blocks the chat wakes nobody. Any other message wakes the agent, unless a rule of the chat below keeps it quiet. Who sent it changes nothing, since only someone let in reaches the gate, with one exception.
- On an account a person signed in to Rome with, such as their WhatsApp, a message from another such account of theirs wakes nobody while both are connected. Rome speaks on both, so the two would answer each other without end. What the person writes there by hand wakes nobody either, since the platform does not tell the two apart.
- A chat that wakes the agent only on a mention stays quiet on a message addressed to nobody. Another bot's message stays quiet unless the chat takes bots' messages, or takes them when they mention the account and this one does. A message that mentions only others stays quiet unless the chat answers those. A rule a kind of connection does not offer runs at the value the kind fixes, else at its default ([Chat rule](chats.md#chat-rule)).
- Another bot's message never stops a turn.
- A message that wakes nobody shows no typing, and stays in the record: a message the reply rule, the bot rule or a mention of others keeps quiet is recorded like any other. A chat switched off is not heard at all, and none of its messages are recorded. Every chat of a space where Rome does not listen counts as switched off.
- An agent whose own app runs its turns has no wake gate. On an account linked to it, every message reaches the app, and the app decides what wakes the agent. Only first-party apps may run their agents' turns.
- When two of Rome's accounts hear a message, the wake is decided once for each of them, on that account's settings and on how the message addressed it. A message addressed to neither can wake both agents, if both chats wake on every message.
- The wake gate calls no model, sends nothing and stores nothing, so the same message always gets the same answer. It reads the guardian's settings as they are when the message arrives.

## Addressed

Whom a message addresses, as one of Rome's accounts reads it: Rome's account, others, or nobody. It is worked out from the [message](../design/connections.md) a connection delivered, for each of Rome's accounts that received it, and it is never stored on the message.

- A message addresses Rome's account when it is a direct message, mentions the account, replies to a message the account said, or is said in a thread the account started.
- Otherwise a message that mentions or replies to someone else addresses others, and any other message addresses nobody.
- A reply to Rome's account that also mentions someone else addresses Rome's account (Ouou, 2026-11-20). So does a message in a thread the account started that mentions someone else, by the same rule.
- Two of Rome's accounts in one chat can read one message differently: it can address one and not the other.
- Until the wake is decided for each account from the connection's message (ZHA-229), the wake gate reads addressing from the fields apps pass on. Those carry no reply to someone else, so the gate reads such a reply as addressing nobody.

## Projection

The agent's working memory of a chat: a view built from the chat's messages, not the record itself. [Chats](chats.md) keeps the record and offers it. What the agent keeps of it is its own business ([Agents](agents.md)).

- There is one default view and no setting. When the agent wakes, it reads the recent messages of the place the waking message was said in: the chat itself, or the thread, which starts with the message it was opened from when there is one. A message alone rarely carries the whole context, in a group or in a direct message.
- In the open chat the view is the open chat's messages, where each thread shows as the message it was opened from. Messages said in threads are not mixed in, and a thread opened from no message of the chat is not in this view. The agent reaches it by reading the chat's other threads.
- Whoever writes chooses the place. Mentioning the agent in a thread hands it a task with the thread as its context. Asking in the open chat gives it the chat around the question.
- How far back "recent" reaches is the agent's own bound.
- A session that opens in a direct message on a connection first reads the chat's latest messages from where the chat lives, so its first turn knows what was said before it opened, whether or not Rome holds a copy. A group reads none, because the platform also holds what was said there before Rome joined, and neither does a personal account's chat, such as WhatsApp's, for the same reason: the read is only from a platform that answers it live, such as Rome's own Slack app. A chat whose channel hands the agent every message, such as the dashboard's, needs none. A read that fails or takes too long opens the session without them, and the agent reads further back on its own.
- Every message a wake hands the agent names who said it: the message that woke it, the messages it catches up on, and the message it answers. Each carries the name the message showed and, apart from it, who holds the account it came from: the person [Identity](../design/identity.md) says it belongs to, with their [role](../design/access.md), or nobody when it belongs to nobody with a role. A message from the account of an agent in the guardian's own Rome Cloud account names the guardian, as any account of theirs does. A message typed on the dashboard names who typed it the same way, and one an agent, app or routine sent names that sender instead of a person. A message that showed no name reads its account's own id. Every message reads in one shape wherever it came from: its id, when it was said, the name it showed and who holds the account. The platform belongs to the chat, so a session is told it once, where it opens, and no message repeats it.
- A message a person writes in a [Concierge chat](chats.md#concierge-chat) carries the name of who wrote it the same way: the guardian's name, or the email a dashboard admin signed in with. It names no person, since the dashboard account it comes from belongs to nobody in Identity.
- Participation asks when the turn runs and never keeps the answer on the message, so an account added to a person or a member removed shows from the next turn. It never takes a person from the name a message showed, and no name a sender picks can pass for that answer.
- A message's text is what a person sees on the platform, whichever of Rome's accounts heard it. On Discord every mention shows as `@name`, the agent's own account included. Whether the message addressed the agent's account is a fact the connection reports beside the text, not something read from it.
- A woken agent is told the name of the account it speaks as in the chat, so it can tell its own mention from another of Rome's accounts.
- The messages the agent reads further back on its own, and those a renewed session carries over, show only the name each message showed.
- Beyond the default view, the agent can read more of the chat on its own judgement: further back, the chat around a thread, other threads in the chat.

## Reply

What the agent says back after a wake, through the account it was woken on.

- The agent decides where in the chat a reply goes: the thread the message was said in, the chat itself, or another of its threads.
- A reply stays in the chat the agent was woken in. A message to any other chat pauses on an approval card for the guardian and leaves only once they allow it. A message from one of the guardian's dashboard chats into another needs no card: the guardian is the only other participant in both, so nothing leaves their sight. Concierge hands work to its task chats this way.
- A reply is a message like any other, said by the agent as its own account or on the guardian's behalf under theirs, as the kind of link says.

## Decided against

- **A projection setting per agent or per chat.** One default serves every chat: the place the waking message was said in. A setting would move a reading decision that belongs to the agent into chat configuration.
- **A thread as the boundary of the agent's memory.** What the agent remembers is its own decision, in Agents. Participation says only what it is offered at a wake.
- **Refusing every message outside the woken chat.** The guardian sometimes wants the agent to carry something across chats. An approval card keeps that possible and keeps the guardian in the loop.

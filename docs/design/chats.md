# Chats

## Purpose

Chats keeps the record of what Rome heard and said: each message, the chat it was said in, and the account that said it. For a chat on an outside platform, the platform holds the whole conversation, and Chats never claims to.

## Concepts

**What is on record?** A **chat** is one conversation on one platform, such as a Telegram group or a chat in the dashboard. It is a **group** or a **direct message**. A **message** is one thing that an account said in a chat, and Chats records each message once.

**Who said a message?** A message goes **to Rome** when Rome hears it, and **from Rome** when one of Rome's agents says it.

**Where in a chat was a message said?** Some platforms have **threads** inside a chat. The **place** of a message is where it was said: the chat itself, or one thread in it.

| Word | What it is |
| --- | --- |
| Chat | One conversation on one platform. A direct message is one chat for each pair of accounts: a colleague who writes to two of Rome's Slack accounts is in two chats. |
| Group, direct message | The two kinds of chat. A chat keeps its kind for good. |
| Message | One thing that one account said in a chat, with its text and its attachments. A card that an agent shows in a chat is also a message. |
| To Rome, from Rome | The two directions of a message. A message from Rome names the agent that said it, as well as the account. |
| Thread | A side conversation inside a chat, on a platform that has them, such as a thread under a Slack message. A chat in the dashboard has none. |
| Place | Where a message is said and where a reply goes: a chat, or one thread in a chat. |

## Constraints

- **A message is on record once.** When the platform delivers the same message again, the record does not change. Case: Telegram sends one message twice after a lost connection, and the chat still holds it once.
- **A message belongs to one chat, and its account is on that chat's platform.** Case: recording a message in a Telegram chat as said by a Slack account is refused.
- **Chats has every message of a chat that lives in Rome, and it does not promise that for a chat on an outside platform.** Case: Rome's bot joined a Telegram group on Monday, so Chats has nothing from Sunday. Whoever needs the whole conversation asks Telegram.

## Behavior at the edges

Not written yet.

## What it uses

Not written yet.

## Design decisions

Not written yet.

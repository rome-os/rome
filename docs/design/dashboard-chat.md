# Dashboard chat

## Purpose

Dashboard chat lets a person talk with an agent in the dashboard, and it keeps what belongs to each chat beyond its messages: its name, project and owner, whether it is pinned or archived, and the chat it was forked from.

## Concepts

**How does a chat begin?** A person **starts** a chat with an agent in the dashboard, in a **project**. The chat gets its **name** from its first message. A person can also **fork** a chat at one turn: the fork is a new chat that begins with the history up to that turn.

**How does a person find a chat again?** A chat shows in the person's **chat list**. The person can rename the chat, **pin** it, **archive** it when the work is done, or delete it.

**Who sees a chat?** A chat can have an **owner**, and a chat can be **kept out of the list**. Both are for a part that builds on Dashboard chat, such as Concierge.

| Word | What it is |
| --- | --- |
| Project | The folder of work that a chat belongs to, such as `website`. The agent of the chat works on the files in it, and the chat list groups chats by project. |
| Chat list | The chats that the dashboard shows a person, with pinned chats first. An archived chat is not in it. |
| Pin, archive | A pinned chat stays at the top of the chat list. An archived chat leaves the list and keeps its messages, and the person can bring it back. A deleted chat is gone. |
| Fork | A new chat made from one turn of another chat. What is said in the fork later does not reach the chat it came from. |
| Owner | The one person whose chat it is. A chat with an owner shows only in the owner's chat list and search. A chat without an owner shows to everyone who uses the dashboard. |
| Kept out of the list | A chat that no chat list shows. A person opens it from a link to it. Case: a chat that an agent starts for one piece of work. |

## Constraints

Not written yet.

## Behavior at the edges

Not written yet.

## What it uses

Not written yet.

## Design decisions

Not written yet.

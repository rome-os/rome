---
status: agreed
---

# Between concepts

What the product must do when two or more concepts meet. Each requirement is one of three kinds:

- **Always**: this holds at every moment.
- **Never**: this does not happen at any moment.
- **Whenever**: each time the first thing happens, the second thing happens.

A numbered requirement says why the lines under it exist. The lines under it say how the product meets it.

## 1. Never: someone who was not let in uses this Rome

Mei is the guardian, Lin is a member, and Ana has no role.

- Never: Ana sees or does anything in this Rome, except what someone in it opened to people outside on purpose: an app shared with her or with anyone who has its link, chat turns shared by a link, and an address that an app opens to anyone so that outside services can call it.
- Never: a verified email address alone lets someone in. After Ana signs in, Rome still looks for her role or for a share that names her.
- Always: an app shared with a list opens, for someone without a role, only when they are signed in with an address on the list.
- Always: a visitor chats about a shared app only after signing in.
- Always: when Rome cannot tell who is asking, the answer is no.

When this requirement and another one disagree, this one wins.

## 2. Always: the last decision counts at once

Mei removes Lin on Monday at noon.

- Whenever a member is removed, their next request is refused, also when they are still signed in. A live connection that is already open, such as a terminal, stays until it closes.
- Whenever a member is removed, Rome forgets the person, and their accounts belong to nobody.
- Whenever an app stops being shared, the next person without a role who opens its link gets nothing.

## 3. Always: Rome knows a person the same way wherever they show up

Lin signs in at the dashboard in the morning and writes to Rome from Slack in the afternoon.

- Always: the address the guardian or a member signs in with is one of that person's accounts. A visitor who signs in has no person and no account.
- Whenever Lin sends a message, runs a command or presses a button from an account that belongs to him, it counts as his, with his role.
- Always: an account that belongs to nobody has no role.
- Never: what a mail says about its sender signs anyone in.
- Never: an account code adds an address that a person signs in with.

## 4. Whenever someone without a role signs in through a waiting invite link, the address they signed in with becomes a member

Mei sends Lin a link, and Lin signs in through it with lin@example.com.

- Whenever a person joins through a link, the guardian is told who joined.
- Never: inviting tells whether an address already has an account to sign in with.

## 5. Always: a member can do what the guardian can, except four things

Mei invited Lin to share the work of her Rome, so Lin does that work without waiting for Mei.

- Never: a member handles billing, deletes this Rome, changes the guardian's own sign-in, or reaches what belongs to the guardian as a person, such as their personal data and their devices.
- Always: on a hosted Rome, only the person who owns it becomes its guardian. Lin opens a Rome that has no guardian yet, and is refused.

## Undecided

- Whether a person can take any of their accounts off themselves. Today a person can do it for an account they added on the platform's page, and an account added with a code stays until the person is removed.

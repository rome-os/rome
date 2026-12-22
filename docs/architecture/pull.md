# Pull

How Rome reads what a service holds now, such as the mail of the last two days, without keeping a copy. The code is in [`pull.ts`](../../packages/core/src/connections/pull.ts). Gmail and Outlook pull today.

## A connection lists and reads

A connection that can pull has two operations, and every service answers them in one shape.

- `list` answers what the service holds from one time to another: each thing's id, its version and its state.
- `read` answers the content of each id. A deleted thing is left out.

A service whose list carries the content, such as Outlook, puts it on the list as well, and its reader needs no `read`. Gmail lists ids only, so each mail is read by itself.

Announcements of new things are separate. A [watch](../design/connections.md) says which thing arrived, and a connection can pull without one.

## Content never changes, and state is apart

What `read` answers for one id and version is the same each time. A cache could keep it without ever being wrong. Anything that can change is state, and only `list` answers it:

- `not-in-inbox`: the mail was archived, or a filter kept it out of the inbox.
- `not-focused`: Outlook put it under Other.

Gmail's tabs, such as Promotions, are labels that the person can change, so `read` leaves them out.

## Which mail is listed

A mailbox lists received mail, in the inbox or outside it. It leaves out sent mail, drafts, spam and deleted mail. A mail that moves while the pages are read may be listed twice.

Three limits hold for Outlook. Mail in a folder inside Deleted Items, Junk or Sent Items is still listed, because only the folder that holds the mail is checked. A full text names no attachments. A personal account can send and receive as an `outlook_…@outlook.com` address that its profile does not name, and mail from or to that address does not count as from or to the person.

## Background reads leave room for new mail

Gmail allows each person [6,000 units a minute](https://developers.google.com/workspace/gmail/api/reference/quota). A mail's headers cost 20 and its full text costs 60.

- Main makes every Gmail call, so it counts the units of the last minute for each connection, whoever asked.
- `core:pull_read` serves a reader that nobody waits for. It stops when the count would pass 4,000, and answers what is left and how long to wait.
- `Pull.read` itself never waits. A read that somebody waits for, such as a mail that just arrived, calls it or `core:gmail_read` and goes at once.
- The caller waits, not main, so no call between processes stays open for a minute.

A second Rome on the same mailbox shares the limit and is not counted. When Gmail refuses a call because of its limit, the answer says `overLimit`, and the reader waits longer each time.

## Actions

Apps and action workers pull through three actions. Agents are not offered them by default.

| Action | Answers |
| --- | --- |
| `core:pull_sources` | the connections that can pull, and whether each works |
| `core:pull_list` | one page of ids, states, and content where the list has it |
| `core:pull_read` | the content of up to 50 ids, with the full text when asked |

An error means that the service could not be read. It never means that there is nothing.

All content is untrusted. A full text has at most 20,000 characters.

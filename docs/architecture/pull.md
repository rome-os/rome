# Pull

How Rome reads what a service holds now, such as the mail of the last two days or every mail from one sender, without keeping a copy. The shapes are in [`pull.ts`](../../packages/core/src/connections/pull.ts). A service that can be read has a `MailReader` ([`mail-reader.ts`](../../packages/core/src/connections/mail-reader.ts)), registered beside its adapter. Gmail and Outlook have one today, and `mail` on a connection says so, also while the connection is broken.

## A connection lists and reads

A connection that can pull has two main operations, and every service answers them in one shape.

- `list` answers what came in from one time to another, or what a [search](#a-search-covers-kept-mail-of-any-age) finds: each thing's id, its version and its state.
- `read` answers the content of each id, and its state as it is now, in its own field. A thing that is gone for good is left out.

A service whose list carries the content, such as Outlook, puts it on the list as well, and its reader needs no `read`. Gmail lists ids only, so each mail is read by itself. A search answers with the content from both.

Announcements of new things are separate. A watch, such as the [mail watch](mail-watch.md), says which thing arrived, and a connection can pull without one.

A third operation, `address`, answers whose mailbox it is. A watch names its mails by that address, so a reader can match what it pulled with what was announced. [Briefs](concierge-briefs.md#mail-in-a-scheduled-brief) do this.

## Content never changes, and state is apart

The content of one id and version is the same each time. A cache could keep it without ever being wrong. Anything that can change is state, which both operations answer beside the content:

- `not-in-inbox`: the mail was archived, or a filter kept it out of the inbox.
- `not-focused`: Outlook put it under Other.
- `sent`: the person sent it. Only a search lists sent mail.
- `spam` and `deleted`: only `read` answers them, since no list holds such mail.
- `promotions`, `social`, `forums` and `updates`: the Gmail tab the mail is under, which the person can change. A list by time does not say it, because Gmail then gives ids only.

## Which mail is listed

Without a search, a mailbox lists received mail, in the inbox or outside it. It leaves out sent mail, drafts, spam and deleted mail. A mail that moves while the pages are read may be listed twice.

Three limits hold for Outlook. Mail in a folder inside Deleted Items, Junk or Sent Items is still listed, because only the folder that holds the mail is checked. A full text names no attachments. A personal account can send and receive as an `outlook_…@outlook.com` address that its profile does not name, and mail from or to that address does not count as from or to the person.

## A search covers kept mail of any age

`list` takes `find` in place of a stretch of time: words, a sender, or one conversation, each with an optional start and end. It looks through the inbox, sent mail and everything archived, newest first. It leaves out drafts, spam and deleted mail.

Each service searches with its own search, so the two differ a little.

- Every word must match, as a whole word. `invoice` may find `invoices`, and `onboard` does not find `onboarding`.
- Gmail lists ids only, so a search reads each match. The mail's labels tell where it is.
- Graph searches by whole days, so Rome compares the exact time itself. A page can then be empty and still have a next one, and a lookup goes on to a page that is not.
- Graph sorts a word or sender search by when a mail was sent, so one that arrived late can stand lower than its time says.
- Graph gives a personal account's mail another id in a word search than in a list. It reads the mail as well, and it ends when the mail moves to another folder.
- Graph [stops at 1,000 matches](https://learn.microsoft.com/en-us/graph/search-query-parameter) of a word or sender search. Rome counts them and says that older ones may be missing. A shorter stretch of time reaches those.
- A word search in Outlook answers without the headers that name a mailing list.

## Background reads leave room for new mail

Gmail allows each person [6,000 units a minute](https://developers.google.com/workspace/gmail/api/reference/quota). A mail's headers cost 20 and its full text costs 60.

- Main makes every Gmail call, so it counts the units of the last minute for each connection, whoever asked. The count goes on when the sign-in is renewed, as Gmail's limit does.
- `core:pull_read` serves a reader that nobody waits for. It stops when the count would pass 4,000, and answers what is left and how long to wait. The count takes in a group of mails as its read starts, so several such readers at once stop at the same line as one.
- `Pull.read` itself never waits. A read that somebody waits for, such as a mail that just arrived or a lookup, calls it or `gmail:read` and goes at once.
- The caller waits, not main, so no call between processes stays open for a minute.

A second Rome on the same mailbox shares the limit and is not counted. When Gmail refuses a call because of its limit, the answer says `overLimit`, and the reader waits longer each time.

## Lookups

The Concierge and tasks look mail up with two actions, and both read the mailbox at once.

| Action | Answers |
| --- | --- |
| `core:mail_search` | for each connected mailbox, the mails a search finds, with a preview, a key and a place: `inbox`, `sent`, or `other` for archived mail and other folders |
| `core:mail_read` | one mail in full, by its key |

- A mailbox that is broken, over its limit or not answering has an `error` in the answer, beside what the other mailboxes hold. When no mailbox could be searched, the whole search fails. A mailbox holds no match only when its entry has no mails, no `error` and no `next`.
- A mail's key names its connection and its id, so no other mailbox answers for it. The `record_key` of a mail alert is the same key, and it lasts when Outlook moves the mail within the mailbox.
- Rome stores no copy of what a lookup reads, but the tool's output may stay in the trace of the turn.
- A turn that an outside event started may use both ([Access](../design/access.md)).

## Actions

Apps and action workers pull through three actions. Agents are not offered them by default.

| Action | Answers |
| --- | --- |
| `core:pull_sources` | the connections that can pull, and whether each works |
| `core:pull_list` | one page of ids, states, and content where the list has it |
| `core:pull_read` | the content of up to 50 ids, with the full text when asked |

An error means that the service could not be read. It never means that there is nothing.

All content is untrusted. A full text has at most 20,000 characters.

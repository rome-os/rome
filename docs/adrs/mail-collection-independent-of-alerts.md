# Keep mail collection independent of alerts

Status: Accepted
Date: 2026-12-15
Amended by: [Dream reads mail live](dream-reads-mail-live.md), so collection now serves Following and mail lookups

## Context

Following expresses which sources may notify a person.
Dream needs a learning window that includes mail the person did not ask to be alerted about.
Making collection depend on Following would silently omit that mail.

## Decision

Collect every connected Gmail and Outlook mailbox independently of Following.
Keep bounded metadata in a separate source-record store, and read full bodies fresh through the exact connection.

## Alternatives

- Collect only followed mailboxes: this makes alert consent decide learning coverage.
- Store mail in personal data: device data and provider mail have different readers and lifetimes.
- Keep full mail bodies: metadata suffices for selection, and a fresh read avoids a second body cache.
- Expire by time: retain useful low-volume history instead, with a 50,000-record cap per connection.
- Give Dream direct external-service tools: its learning reads use the collected mail window and existing local data readers.

## Consequences

Turning alerts off must explain that collection continues for learning.
Disconnecting deletes that connection's records. There is no time TTL.
Dream keeps only Read among builtin tools and cannot use Bash or gh.
Full detail output may persist in turn traces, even though source records never store full bodies.
The change does not ingest external chats or GitHub events and adds no mention-not-replied alerts.

Dream's mail coverage starts when the inbox watch is armed. It does not import older mail or collect sent mail.
Direct reads of external calendars, Slack, Discord history and GitHub are excluded.
Existing Rome account transcripts and synced personal data remain available.
This narrower learning surface is deliberate, not a claim that Dream lacked direct provider reads.

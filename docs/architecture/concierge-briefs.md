# Proactive briefs

The Concierge has two proactive outputs: immediate mail alerts and cross-source briefs. Private outputs share the validated publisher; existing connected-chat notifications keep their original sender. An alert comes from Following's triage. A scheduled brief reads its mail from the mailbox itself, and Following only says which mail was told or ignored.

```mermaid
flowchart TD
    Mail[Gmail and Outlook events] --> Triage[Single-event triage]
    Triage --> Items[Follow items with triage status]
    Items --> Now[Important-mail batch]
    Mailbox[Gmail and Outlook, read live] --> Collect[Owner-scoped candidates]
    Triage -->|ignored| Collect
    Told -->|told| Collect
    Local[Tasks, routines, connections, calendar, owner messages] --> Collect
    Schedule[09:00 and 18:00 routines] --> Collect
    Collect --> Select[Concierge selects and writes]
    Now --> Select
    Select --> Validate[Validate structured publication]
    Validate --> Message[Idempotent chat message]
    Message --> Told[Shared told ledger]
    Told --> Validate
```

## Output contract

- A new instance has one daily routine with local 09:00 and 18:00 occurrences and a single pause control. Each brief tells only what is important to the owner and stays short. The Concierge judges what that is: the prompt gives no list of what counts. Nothing worth telling means no message, not a notification that nothing happened. An important-mail batch tells only what cannot wait, and the Concierge [reads each mail in full](concierge-following.md#triage-decides-importance-and-the-concierge-decides-what-to-say) before it tells it.
- The guardian's routine exists from boot. Anyone else, a dashboard admin included, has no routine until they turn briefs on with `brief_configure`, which creates it. Following a mailbox creates none. Pausing keeps the routine and its times.
- The evening brief considers facts first observed or changed since local 09:00, and excludes facts already published by either output.
- Important-mail batches retain their forty-item input and twelve-turn hourly cap.
- The Concierge uses its conversation, saved preferences and normal tools to select, rank and write. It is not a new task chat or selector agent.
- `brief_publish` takes the Concierge's whole message as text, in its own words and in the language the owner uses with it, with the candidates it tells. It accepts only supplied ids and fact versions. Code rechecks current owner, permission, source state and the told ledger before publication; an item told or changed meanwhile sends the message back to be written again, since words cannot be cut out of it. The text links words only as `[words](item:N)`, a candidate's ref, which code replaces with the source's canonical link; model text supplies no URLs. Words that tell several items in passing carry all their refs, `[words](item:N,item:M)`, and stay plain, so a grouped mention still counts as told. There is no item cap: the prompt asks for a short digest, and an immediate batch is bounded by its forty-mail input.
- A bound proactive turn cannot use ordinary `say` or cards to bypass publication. A later guardian turn does not inherit this capability or restriction.
- Turning off briefs pauses the actual routines through `brief_configure`, or the Daily briefs row's Pause in the owner's main chat's Tasks, which takes the same path. Memory is not the schedule state. Source-specific immediate and summary preferences remain separate permissions.
- The told ledger counts actual publications. It does not enforce an aggregate daily budget; per-brief limits, quiet hours, consent and deduplication apply immediately.

## Candidate reads

These adapters belong to this feature. Mail comes through [pull](pull.md). The others read existing local stores. Messages from apps and routines are no candidates.

| Candidate | Source and boundary |
| --- | --- |
| Mail, in a scheduled brief | Each mailbox the owner follows with `digest` on, [read live](#mail-in-a-scheduled-brief). |
| A mailbox not covered | A mailbox that could not be read, or that has more new mail than one brief reads. A brief that is sent must say so. |
| Mail, in an alert | `concierge_follow_items`, by owner; `triage_status` records failed, missing and unsure classification. Existing source, kind and delivery preferences still apply. |
| Waiting tasks | The owner's private task rows and current derived wait status. App-main and on-connection chats stay outside these briefs. |
| Tasks ended without a response | The task's expired-wait version. Only a published version clears its unlisted flag. |
| Calendar today | Fresh Apple Calendar entries already in personal-data storage, guardian only. Missing or stale data contributes nothing; no phone wake or external read occurs. |
| Dates the owner mentioned | Recent owner-authored messages from their main chat and private topic chats that name a date or time, in English or Chinese. The check is a loose word match that only keeps messages with no date or time word out, such as "check the progress". These are unconfirmed context, not machine-extracted commitments. Concierge must verify that a date is explicit and still applies. |
| Failed scheduled work | The owner's latest failed scheduled run, plus task outcomes that exhausted reporting or remained unreported for an hour. A task a provider failure stopped says why, until when, and whether Rome continues it by itself, from its unsettled provider card. Pending approvals are not failures. |
| Broken connections | The guardian's safe connection projection, not credentials. Repair followed by another observed break creates a new fact version. An intentional disconnect is not a failure. |
| Postponed questions | Persisted wait version, postponement time and optional due date. Before that date, selection requires a newer allowed source, exact quoted evidence and an absolute deadline. Concierge judges its relation to the task; code validates provenance, not semantic truth. |

A failed source logs its name and contributes no candidates. It does not suppress the other sources. Calendar and connection state are not shared with visitor owners.

### Mail in a scheduled brief

- A brief lists what is in the inbox now of the mail since the last brief that was sent or chose silence. The first brief of a mailbox goes back one day, and none goes back more than 14, or to before the mailbox was followed. Mail that came in while the mailbox was out of the owner's briefs stays out.
- Following marks mail and gives no content. The brief leaves out mail that was already told, and mail that triage ignored. It reads the rest from the mailbox, with a preview and not the full text. The Concierge then reads in full, with `core:mail_read`, only the important mail it tells one by one, and says what that mail asks and by when, or that it could not be read whole. The rest stays unread, as do mails told together in one line.
- Mail that triage has not reached yet has no mark, so the brief shows it. An alert never tells it again.
- Mail that a brief was shown and left out does not come back, except the mail of its last five minutes. The next brief lists that stretch again, for mail that a service listed late. A failed brief moves nothing, so the next one reads the same mail again.
- A mailbox that fails on any page or read contributes no mail. It becomes a `mail_gap` candidate, and the next brief starts from the same point. `brief_publish` refuses a message that leaves the gap out. When Rome cannot look up the mailboxes or the marks, one candidate says that no mail was read, and no mailbox moves.
- One brief reads at most 100 mails of a mailbox, the newest first. The gap candidate then says that older ones are not covered.
- The mailbox is read once per brief. Before publication, only the marks and the owner's settings are read again.

## Connection lifecycle

Rome turns on mail alerts by itself when a new Gmail or Outlook connection is made, and [once for each mailbox connected before that](#mailboxes-connected-before-alerts-started-by-themselves). It waits up to two minutes for the mailbox to be ready, turns the alerts on, and says in one line whether that worked. A failure line does not say that alerts are off, because a follow from an earlier connection of the same mailbox outlives a disconnect. It does not try again by itself. When Rome restarts during the wait, alerts stay off and Rome says nothing.

Retirement keeps an explicit snapshot of queued items' delivery permission; it never revives event subscriptions. An owner's unfollow revokes that snapshot too. Unverifiable historical permissions remain closed.

Turning mail alerts off survives authorization refresh, restart and upgrade, because none of them makes a new connection. Explicit disconnect removes the connection, and connecting again makes a new one and turns alerts on again, even for the same mailbox.

### Mailboxes connected before alerts started by themselves

Such a mailbox, and briefs that an upgrade left paused, get the same defaults as a new one, once. Rome looks after each read of the mailboxes, and `conciergeMailDefaults` keeps what it has settled, so nothing the guardian turns off later comes back on. A mailbox that is broken is settled once it works again.

- **Briefs** start for the guardian once a mailbox works. They stay paused when the guardian paused them, when the digest they replaced was paused, or when a brief ever ran.
- **Mail alerts** start for the guardian, with alerts and briefs both on, for each mailbox connected before `cutoff` in `conciergeBriefs`. That is when this Rome first ran a version that turns alerts on for new connections. They stay off when a record says that someone chose already: a setting for the mailbox, an answer to the card that offered alerts, or alerts asked for once and off now. A record of a member's counts too, because the mailbox may be theirs.
- **Unknown reasons count as no choice.** A pause or a stop that left no record starts again.
- **The guardian is told** in their main chat what is on and how to turn it off. Rome does not go back for mail from before.

## Migration and recovery

Briefs replaced the digest, which ran one routine per time of day. The first boot saves each owner's digest times, zone and pauses, then turns them into one brief routine. The guardian starts with briefs on when there is no schedule history. Custom digest times alone carry over without turning briefs on. A past question about a pause counts as history, not consent to resume.

- **Times that fit stay.** At most one in the morning and one after noon, with a morning, in one zone and every day.
- **Other times move to the nearest that fit.** The first time of the morning and the last after noon stay. A digest with no morning time gets 09:00. A schedule that is not daily becomes daily, and times of different zones are read in the owner's own zone. An earlier build left such an owner on the digest, and moves them the same way at its first boot on this one, from the routines as they stand then.
- **Paused stays paused.** One paused time beside others that are on is dropped. When every time is paused, briefs are off until the owner turns them on.
- **The owner is told once,** in their main chat: their briefs' times, and whether those changed.

The new routine is made paused, the old ones are turned off, and only then does the saved choice take effect. An old routine goes once it has no active run, and so does a digest whose owner Rome cannot find. A restart never turns a paused brief on, except [once for a pause that nobody chose](#mailboxes-connected-before-alerts-started-by-themselves).

Earlier builds made a paused routine at boot for every owner with a chat, and one for each owner who followed a mailbox. The first boot after that removes each such routine of someone other than the guardian when it is paused, has never run, has no digest behind it and keeps the default times, so turning briefs on later makes the same routine again.

A durable run key identifies one owner, local date and slot. A lease fences obsolete workers. The publisher stages a draft and message id, sends under that id, then records its selected facts in `concierge_told`. Recovery checks whether that message already exists. A sent message gets its ledger entry without another model turn; an unsent draft rechecks consent and current facts. Both outputs share the owner publication queue. Source-queue cleanup cannot turn an already published message into a failed resend.

## Security and scope

Outside text remains untrusted in summaries, task titles, calendar notes, error details and quoted dates. Source ids, owners, versions and saved preferences come from code, not that text. A bound brief cannot mutate its schedule through `brief_configure`. Normal action authorization and approval gates still apply.

The publication contract prevents invented source ids, cross-owner publication, duplicate facts, injected output URLs and oversized briefs. It is not a universal prompt-injection defense, and it does not prove semantic claims in a model's text. Model evaluations must check hostile sources against actual tools and publication, not treat a prompt warning as proof of safety.

The [mail collector](mail-collection.md) serves alerts, not briefs. A mailbox is listed only when a scheduled brief runs. An alert reads in full just the mail it tells, and a brief just the important mail. No mail read/replied state is inferred.


## Review hardening

Private publications reconcile owner-wide staged outbox receipts before selection and again before sending. Native text/card forwarding shares the same bound-turn publication guard. This is an output contract, not a claim that Bash or arbitrary external content is globally injection-safe.

Slack/Discord immediate notifications keep their original destination and sender. Their platform message IDs are not compared with private-webchat staged IDs. Third-party receipts, ambiguous crash recovery and external exactly-once delivery are explicitly outside this feature.

A scheduled brief sees every candidate its sources return; the runtime drops none. Stale ordinary or already offered follow items expire after 14 days; unoffered important ones do not. When a question is postponed, mail told since then is read again from the mailbox, as permission-gated supporting evidence only. Terminal run traces expire after 30 days, staged uncertain drafts remain, and the ledger retains current active source keys plus recent history. Calendar observation timestamps live in this feature's small active observation map, not repeated full run snapshots.


Brief configuration requires a morning occurrence; an evening-only request is rejected rather than silently losing overnight items or changing the agreed daytime-only evening policy. Immediate runs never infer that non-mail facts have become inactive; scheduled pruning also skips ledger expiration when a source read fails. Postponement state has its own publication version, and a send attempt fences same-turn retries until owner-wide recovery. Owner-wide receipt reconciliation is the sole recovery policy; the journal stores no candidate-pool snapshot. Spent quiet-hours one-offs are swept on subsequent runs/startup, only when no run remains active.


Brief keys use the shared synced-routine guard, and core counts them among Rome's own routines: the Routines page lists each person's own read-only, and the generic pause, resume, rename and delete refuse them, so another member never changes a person's briefs and the saved plan never drifts from the routine. Pause and resume go through brief_configure or the Tasks row; schedule/action edits go through brief_configure. Turning briefs on can recreate a deleted routine, paused before applying the requested choice; a pause or a time change alone creates none. Evening eligibility starts at the actual morning clock time. Source-independent maintenance expires settled traces and mail ledger entries with no retained source, even when briefs are paused. Only complete scheduled reads can expire inactive non-mail ledger keys.

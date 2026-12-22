# Proactive briefs

The Concierge has two proactive outputs: immediate mail alerts and cross-source briefs. Private outputs share the validated publisher; existing connected-chat notifications keep their original sender. Following supplies mailbox events, not a separate summary product.

```mermaid
flowchart TD
    Mail[Gmail and Outlook events] --> Triage[Single-event triage]
    Triage --> Items[Follow items with triage status]
    Items --> Now[Important-mail batch]
    Items --> Collect[Owner-scoped local candidates]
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

- A new instance has one daily routine with local 09:00 and 18:00 occurrences and a single pause control. Each brief tells only what needs the owner, changes their plans or is about something they clearly follow, most important first. It leaves the rest out without saying so, and leaves out what it is unsure the owner would act on. Nothing worth telling means no message, not a notification that nothing happened. An important-mail batch tells only what cannot wait.
- The guardian's routine exists from boot. Anyone else, a dashboard admin included, has no routine until they turn briefs on with `brief_configure`, which creates it. Following a mailbox creates none. Pausing keeps the routine and its times.
- The evening brief considers facts first observed or changed since local 09:00, and excludes facts already published by either output.
- Important-mail batches retain their forty-item input and twelve-turn hourly cap.
- The Concierge uses its conversation, saved preferences and normal tools to select, rank and write. It is not a new task chat or selector agent.
- `brief_publish` takes the Concierge's whole message as text, in its own words and in the language the owner uses with it, with the candidates it tells. It accepts only supplied ids and fact versions. Code rechecks current owner, permission, source state and the told ledger before publication; an item told or changed meanwhile sends the message back to be written again, since words cannot be cut out of it. The text links words only as `[words](item:N)`, a candidate's ref, which code replaces with the source's canonical link; model text supplies no URLs. Words that tell several items in passing carry all their refs, `[words](item:N,item:M)`, and stay plain, so a grouped mention still counts as told. There is no item cap: the prompt asks for a short digest, and an immediate batch is bounded by its forty-mail input.
- A bound proactive turn cannot use ordinary `say` or cards to bypass publication. A later guardian turn does not inherit this capability or restriction.
- Turning off briefs pauses the actual routines through `brief_configure`, or the Daily briefs row's Pause in the owner's main chat's Tasks, which takes the same path. Memory is not the schedule state. Source-specific immediate and summary preferences remain separate permissions.
- The told ledger counts actual publications. It does not enforce an aggregate daily budget; per-brief limits, quiet hours, consent and deduplication apply immediately.

## Candidate reads

These adapters belong to this feature. They read existing local stores; they neither poll external services nor create a shared data-source framework.

| Candidate | Store and boundary |
| --- | --- |
| Important or unclassified mail | `concierge_follow_items`, by owner; `triage_status` records failed, missing and unsure classification. Existing source, kind and delivery preferences still apply. |
| Waiting tasks | The owner's private task rows and current derived wait status. App-main and on-connection chats stay outside these briefs. |
| Tasks ended without a response | The task's expired-wait version. Only a published version clears its unlisted flag. |
| Calendar today | Fresh Apple Calendar entries already in personal-data storage, guardian only. Missing or stale data contributes nothing; no phone wake or external read occurs. |
| Dates the owner mentioned | Recent owner-authored messages from their main chat and private topic chats that name a date or time, in English or Chinese. The check is a loose word match that only keeps messages with no date or time word out, such as "check the progress". These are unconfirmed context, not machine-extracted commitments. Concierge must verify that a date is explicit and still applies. |
| Failed scheduled work | The owner's latest failed scheduled run, plus task outcomes that exhausted reporting or remained unreported for an hour. A task a provider failure stopped says why, until when, and whether Rome continues it by itself, from its unsettled provider card. Pending approvals are not failures. |
| Broken connections | The guardian's safe connection projection, not credentials. Repair followed by another observed break creates a new fact version. An intentional disconnect is not a failure. |
| Postponed questions | Persisted wait version, postponement time and optional due date. Before that date, selection requires a newer allowed source, exact quoted evidence and an absolute deadline. Concierge judges its relation to the task; code validates provenance, not semantic truth. |

A failed source logs its name and contributes no candidates. It does not suppress the other sources. Calendar and connection state are not shared with visitor owners.

## Connection lifecycle

Gmail and Outlook auto-enable only on a new explicit connection lifecycle. A successful subscription gets a text explanation, not a choice card. A failed setup never claims notifications are on. Health keeps its schedule approval card.

Retirement keeps an explicit snapshot of queued items' delivery permission; it never revives event subscriptions. An owner's unfollow revokes that snapshot too. Unverifiable historical permissions remain closed.

Within one lifecycle, turning mail alerts off survives authorization refresh, restart and upgrade. Explicit disconnect removes the connection; reconnect creates a new id and enables alerts again, even for the same mailbox. A durable admission marker prevents a crash retry from granting fresh consent. A pending success explanation is canceled if alerts were turned off before it was sent.

## Migration and recovery

The migration saves the source preferences, connection offers and routine trigger/enabled state before old digest synchronization runs. It seeds existing mailbox lifecycles conservatively. The guardian starts with briefs on when there is no schedule history. Custom digest times alone carry over without turning briefs on. A past question about a pause counts as history, not consent to resume. Rome keeps paused briefs off without asking, even when the reason is unknown.

A daily legacy cadence maps to one routine containing its explicitly enabled occurrences. Evening-only legacy cadence stays on the legacy path, so its overnight backlog remains reachable. Paused routines stay paused. Custom times, time zones and fixed/floating modes survive. More than two times, two times in one half of the day, or an unsupported recurrence retain the legacy digest path rather than guessing consent.

The migration creates replacements paused, disables old routines, then activates only the choices in its saved plan. It removes an old routine only when it has no active runs. The snapshot remains available for diagnosis and rollback. Restart reconciliation never re-enables an owner-paused brief. The transition explanation reports the actual schedule, not a generic promise of two briefs.

Earlier builds made a paused routine at boot for every owner with a chat, and one for each owner who followed a mailbox. The first boot after that removes each such routine of someone other than the guardian when it is paused, has never run, has no legacy digest behind it and keeps the default times, so turning briefs on later makes the same routine again.

A durable run key identifies one owner, local date and slot. A lease fences obsolete workers. The publisher stages a draft and message id, sends under that id, then records its selected facts in `concierge_told`. Recovery checks whether that message already exists. A sent message gets its ledger entry without another model turn; an unsent draft rechecks consent and current facts. Both outputs share the owner publication queue. Source-queue cleanup cannot turn an already published message into a failed resend.

## Security and scope

Outside text remains untrusted in summaries, task titles, calendar notes, error details and quoted dates. Source ids, owners, versions and saved preferences come from code, not that text. A bound brief cannot mutate its schedule through `brief_configure`. Normal action authorization and approval gates still apply.

The publication contract prevents invented source ids, cross-owner publication, duplicate facts, injected output URLs and oversized briefs. It is not a universal prompt-injection defense, and it does not prove semantic claims in a model's text. Model evaluations must check hostile sources against actual tools and publication, not treat a prompt warning as proof of safety.

Mail collection and Dream reads follow the [source-record contract](source-records.md). Brief candidates still come from owner-scoped follow items. This feature adds no urgent polling and infers no mail read/replied state.


## Review hardening

Private publications reconcile owner-wide staged outbox receipts before selection and again before sending. Native text/card forwarding shares the same bound-turn publication guard. This is an output contract, not a claim that Bash or arbitrary external content is globally injection-safe.

Slack/Discord immediate notifications keep their original destination and legacy sending path. Their platform message IDs are not compared with private-webchat staged IDs. Third-party receipts, ambiguous crash recovery and external exactly-once delivery are explicitly outside this feature.

A scheduled brief sees every candidate its sources return; the runtime drops none. Mail reads are SQL bounded: untold important mail, oldest 100, and all untold mail, newest 100. Ordinary mail never takes the oldest places. Once a morning or evening brief publishes or chooses silence, the ordinary mail it was shown is settled, told or not, and no later brief sees it. Important and unclassified mail it left out stays eligible, as does mail it never saw and mail that changed or left the read before publication. A failed brief settles nothing it left out. Stale ordinary or already offered mail expires after 14 days; unoffered important mail does not. Recently delivered important mail remains permission-gated supporting evidence only. Terminal run traces expire after 30 days, staged uncertain drafts remain, and the ledger retains current active source keys plus recent history. Calendar observation timestamps live in this feature's small active observation map, not repeated full run snapshots. Mail metadata retention follows the separate [source-record contract](source-records.md).


Brief configuration requires a morning occurrence; an evening-only request is rejected rather than silently losing overnight items or changing the agreed daytime-only evening policy. Existing paused evening-only plans cannot be resumed without choosing a morning occurrence. Immediate runs never infer that non-mail facts have become inactive; scheduled pruning also skips ledger expiration when a source read fails. Postponement state has its own publication version, and a send attempt fences same-turn retries until owner-wide recovery. Owner-wide receipt reconciliation is the sole recovery policy; the journal stores no candidate-pool snapshot. Spent quiet-hours one-offs are swept on subsequent runs/startup, only when no run remains active.


Brief keys use the shared synced-routine guard, and core counts them among Rome's own routines: the Routines page lists each person's own read-only, and the generic pause, resume, rename and delete refuse them, so another member never changes a person's briefs and the saved plan never drifts from the routine. An owner kept on the legacy digest path still pauses and resumes those digest routines on the Routines page, since `brief_configure` only turns them off. Pause and resume go through brief_configure or the Tasks row; schedule/action edits go through brief_configure. Turning briefs on can recreate a deleted routine, paused before applying the requested choice; a pause or a time change alone creates none. Evening eligibility starts at the actual morning clock time. Source-independent maintenance expires settled traces and mail ledger entries with no retained source, even when briefs are paused. Only complete scheduled reads can expire inactive non-mail ledger keys.


The 14-day expiry applies only to owners on the brief path. Owners whose custom schedule stays on the legacy digest path keep its pending backlog and delivered-item retention rules.

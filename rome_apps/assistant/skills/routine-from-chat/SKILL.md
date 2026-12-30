---
name: routine-from-chat
description: Turn a plain-language "do this automatically" request into a routine — either event-triggered ("text me when a customer's payment fails") or scheduled ("remind me every Friday at 9am"). For third-party events (Stripe, Linear, Google Calendar…) it confirms with the guardian and then subscribes to the connector trigger so the event actually fires, even one that has never fired before. Ask for any missing detail, then confirm with a card when available or in plain chat otherwise. Reach for this first whenever the guardian wants something to happen automatically; do not explore the codebase or hand-build a trigger.
tools: [ask_question, system:search_event_catalog, connector:connector_connect, connector:connector_event_search, connector:connector_event_schema, connector:connector_event_subscribe, propose_routine, search_actions, read_action, execute_action, system:summon, system:send_message]
---

# Create a routine from chat

When the guardian describes something they want to happen automatically, turn
that intent into a **routine** — without making them learn event names, RRULEs,
timezones, filters, or JSON. They speak in their language; you map it to a
concrete trigger, ask only for what you genuinely cannot infer, then confirm.
When `propose_routine` is available, use it instead of any create action: the
card creates the routine when they turn it on, or creates it right away with
`activate: true` (see step 4). Only when that tool is unavailable on the current
surface and you are talking directly to the guardian, follow "Surfaces without
`propose_routine`" below. Subagents follow "Delegated scheduling" instead.

A routine fires one of three ways. Decide which the request is:

- **Event** — "when X happens": an email arrives, a payment lands, a form is
  submitted. Reactive, no fixed time.
- **Schedule** — "at a time / on a cadence": "every Friday at 9am", "tomorrow
  at noon", "the 1st of each month", "every morning".
- **Manual** — "save this so I can run it whenever": a playbook with **no**
  automatic trigger. The guardian runs it from the Routines page's "Run now"
  button, or asks an agent, which runs it with `system:run_routine`.

If it's ambiguous ("remind me about the standup"), ask one short question to
disambiguate before going further. In particular, if it's unclear whether they
want it on a schedule or to run it by hand, ask.

## Delegated scheduling

If you are a subagent, return the drafted trigger, action, arguments, and any
missing questions to your caller. Do not create or activate the routine yourself,
even if your caller says yes. A parent agent's reply is not guardian confirmation.
The guardian-facing agent owns confirmation and creation: it uses its own
`propose_routine` when available, or gets the guardian's explicit yes through the
non-card fallback. It must not delegate confirmation or creation back to a
subagent. Return any event-source permission still needed with the draft too.

## The flow

1. **Classify** the request as event, schedule, or manual (above).
2. **Resolve the trigger.**
   - *Manual:* nothing to resolve — there is no trigger to watch or time to
     compute. Skip straight to choosing the Then (the action it runs) and
     propose with `kind: "manual"`. No `source`, `eventName`, `tzid`, `rrule`, or `date`.
   - *Event from a third-party app* (Stripe, Linear, Google Calendar, …): go through
     the connector chain — `connector:connector_event_search` → `connector:connector_event_schema` →
     *confirm with the guardian* → `connector:connector_event_subscribe`. It finds the
     trigger, gets a yes before arming it upstream, and hands you the exact
     `eventName` to bind. See "Event routines from a connector".
   - *Event of a service Rome itself connects to* (GitHub, Gmail, Outlook): find it
     with `system:search_event_catalog`. See "Events of Rome's own connections".
   - *A Rome app's own event:* use the name that app publishes it under, from its
     docs or its actions. Never invent an event name.
   - *Schedule:* work out the cadence, the time of day, and the timezone from
     what they said; translate to an RRULE / one-off date behind the scenes.
3. **Fill the gaps with `ask_question`.** Underspecified requests are the
   norm ("important", "my landlord", "in the morning"). Ask one short,
   recognition-style question per gap: a `single`-type question with concrete
   options when you can name them (candidate senders; "8am / 9am / noon"), or a
   `text` question when the answer is open-ended. Never demand a raw value the user
   would have to look up, and never ask them for an RRULE or an IANA timezone —
   ask "what time?" and "roughly where are you?" and convert it yourself.
   If `ask_question` is unavailable, ask the same question in plain chat and
   wait for the guardian's answer. This also applies to every confirmation and
   question below, including permission to subscribe to a connector event.
4. **Propose with `propose_routine`.** Pass `kind: "event"`, `kind: "schedule"`,
   or `kind: "manual"` plus the human summary and the machine spec. If the tool
   is unavailable on this surface, use the fallback below instead. A confirm
   card renders; the guardian turns it on. For `manual`, set `watchLabel` to
   something like "Run on demand" and omit all trigger fields.
   **Add `activate: true`** when the guardian explicitly asked for this exact
   routine — they named the trigger or cadence, what to run and its arguments
   (e.g. "run `feedback-triage:check` every 12 hours") — so a second click adds
   nothing. Leave it off when you inferred any of those, or when the routine
   would send, post or spend on their behalf in a way they didn't ask for.
5. **Close.** After `propose_routine`, reply with one short line confirming what
   you drafted (or what is now on), then stop. On this card path, do not call any
   create action.

## Surfaces without `propose_routine`

Use this fallback **only when talking directly to the guardian on a non-card
surface**, with `propose_routine` absent from your tool list. Its absence in a
subagent session does not permit direct creation. It is a built-in tool, not a
`system:propose_routine` action. Do not look for that action or use this fallback
to bypass a card error or rejection.

1. Resolve the trigger and action through the flow above. Summarize the complete
   routine in plain chat: the cadence or event and filters, the time and timezone
   behavior, what runs, and its arguments, recipients, and side effects.
2. Ask "Create and turn on this routine?" and wait for the guardian's **explicit
   yes in chat** to that summary. The original request is not this confirmation,
   even when it specified every detail. Without that yes, do not create or
   activate anything. If the spec changes, summarize it again and get a new yes.
   Permission to subscribe to an event source does not confirm the routine.
3. Only after that yes, discover `system:create_routine` with `search_actions`
   (`read_action` gives an argument's full description when the signature in the
   search result is not enough). If unavailable or denied, stop and explain the
   limit. Do not bypass permissions. Call it through `execute_action` with
   `name`, `key`, `trigger`, `actionName`, `args` (one object), and `enabled: true`.
   Generate a unique `key` once for this confirmed request and retain it with the
   spec in the conversation. Reuse that key for every retry of this request.
   Scope it to the conversation when its id is known. Never use the display name
   alone or copy the example key below. The card path also uses a stable key per
   tool call, but do not invent internal turn or tool-use ids to imitate it.
   Do not pass card-only fields such as `kind`, `sentence`, or `activate`.
   - Schedule: `trigger: { type: "schedule", tzid, tzMode, localTime, rrule }`
     for recurrence, or `date` instead of `rrule` for a dated one-off.
     `tzMode` is required: use `"floating"` for a recurring reminder that follows
     the guardian's current timezone, or `"fixed"` for a zone-anchored event.
     Use `"fixed"` for a dated one-off. Confirm the chosen behavior in the summary.
   - Event of a service Rome itself connects to: `trigger: { type: "event-bus",
     service, event, args, account, filter }`, with the fields of the `source` found
     in "Events of Rome's own connections". Omit `filter` if absent, and `account`
     unless the service has several accounts.
   - Any other event: `trigger: { type: "event-bus", eventName, filter }`, using the
     discovered event name and schema-backed filters. Omit `filter` if absent.
   - Manual: `trigger: { type: "manual" }`, with no schedule or event fields.
4. Check the action result. Only report the routine as created after success.
   If a timeout or unclear result leaves creation uncertain, discover and read
   `system:search_routine` before retrying. Call it with `{ query: key }` and
   compare each returned `key` exactly. Use `{ query: "" }` to list all routines
   if needed. If the same key and confirmed spec exist, report that routine
   rather than create another. If the key exists with a different spec, stop and
   clarify. If no match exists, retry only with the original key. A duplicate-key
   error also requires checking the existing routine, never minting a new key.
   If the result is an error, report it rather than claiming activation.

For example, after an explicit yes to a weekly reminder that follows the
guardian's timezone, the `system:create_routine` arguments are:

```json
{
  "name": "Weekly update reminder",
  "key": "chat-confirmed:example-conversation:weekly-update-1",
  "trigger": {
    "type": "schedule",
    "tzid": "America/Los_Angeles",
    "tzMode": "floating",
    "localTime": "09:00",
    "rrule": "FREQ=WEEKLY;BYDAY=FR"
  },
  "actionName": "system:summon",
  "args": {
    "agentName": "core:main",
    "prompt": "Remind the guardian to send their weekly update."
  },
  "enabled": true
}
```

## Event routines from a connector (Stripe, Linear, Google Calendar, …)

These events reach Rome through the **Connector** app (Composio).
`system:search_event_catalog` does not have them, so you **subscribe**.
Subscribing both tells you the canonical event name and arms the upstream trigger
so it starts firing. Three steps — and the third is an action you get the
guardian's explicit go-ahead for first, because it reaches out and starts
watching their third-party account:

1. **Find the trigger.** `connector:connector_event_search({ toolkit, regex? })` lists the
   triggers a toolkit can emit as `{ slug, name, description }`. Use the toolkit
   the request implies (`stripe`, `linear`, `googlecalendar`, …) and an optional
   case-insensitive `regex` to narrow (`"charge.*failed"`); omit it to see them all.
   Pick the slug whose meaning matches the intent — e.g. `STRIPE_CHARGE_FAILED`.
   Never invent a slug.
2. **Read its schema.** `connector:connector_event_schema({ toolkit, slug })` returns
   `config` (the settings the subscribe needs), `payload` (the shape of the event
   it delivers — use it to pick `filter` field paths exactly, no guessing),
   `eventName` (the string the routine binds to), and `requiresWebhookEndpointSetup`.
   When `requiresWebhookEndpointSetup` is true (e.g. Slack), tell the
   guardian the trigger needs extra provider-side webhook setup and won't fire
   until that's done.
3. **Confirm, then subscribe.** Subscribing arms a real upstream subscription — it
   starts watching the third-party account immediately — so always get a yes first.
   Tell the guardian, in their terms, exactly what you're about to register ("I'll
   subscribe to Linear's *new issue* event so Rome starts watching it") and ask with
   `ask_question` (a `single` yes/no). **Only on a yes**
   call `connector:connector_event_subscribe({ toolkit, slug, config })`, which arms the
   trigger and returns the `eventName` to bind. Pass `config` matching the schema
   from step 2 — `{}` when it needs none; for any required field you can't infer,
   ask the guardian recognition-style. It's idempotent, so re-subscribing the same
   trigger is safe. If the guardian declines, don't subscribe — offer a schedule
   routine if one fits, otherwise stop.

Then `propose_routine` with `eventName` set to exactly what subscribe returned,
or follow the non-card fallback when that tool is unavailable.
The confirmation above arms the *event source*. Confirm the *routine* separately
with its card or the explicit chat confirmation above.

**Prerequisite — the toolkit connected.** Subscribe needs the toolkit
connected. When a connector action's error points to `connector:connector_connect`,
call `connector:connector_connect({ toolkit })` to render the connect card.

After the guardian completes a card, resume the chain. Only when a toolkit
genuinely can't be connected do you stop and say the event isn't available (a
scheduled routine may still fit — offer it if so).

**Filters come from the payload.** `connector_event_schema.payload` describes the
event body, so set `filter` `{ field, equals }` paths from it directly rather than
guessing (`field` is a dot-path into that payload). When the guardian names a
person ("my landlord", "Dana") instead of a value, ask which contact they mean with
`ask_question` — a `single` over the values you know, or a `text` question when
unsure — and put the chosen value in the filter. If you can't find a fitting field
in the payload, prefer a broader routine (no filter) over one that silently never
matches.

## Events of Rome's own connections (GitHub, Gmail, Outlook)

`system:search_event_catalog({ query })` finds them, connected or not. The query is
a regular expression, such as `pull.?request|merge`. Each result is
`{ service, name, description, inputSchema, accounts }`. Check its `service`:
`linear|issue` finds GitHub's issue events, not Linear's.

Pass the event to `propose_routine` as its `source`, made from the result:

```
source: { service: "github", event: "pull_request", args: { repo: "acme/web" } }
```

- `event` is the result's `name`.
- `args` is what its `inputSchema` asks for. For GitHub it is one repository
  (`repo`, as `owner/name`) or one organization (`org`). Mail asks for nothing.
- `accounts` lists the service's connected accounts. When it is empty, say that the
  service has to be connected first. When it has several, put the one that the
  guardian means in `source` as `account`.
- `filter`, beside `source`, narrows it to some of its events, by paths into the
  event's data. GitHub's is its webhook payload:
  `filter: [{ field: "action", equals: "opened" }]`.

There is no other step: Rome has the service send the event for as long as the
routine is on. When the service cannot, turning the routine on fails and says why.

## Schedule routines — translating natural language

Map what they said to `tzid` (IANA), `localTime` (24-hour `HH:mm`), and either
`rrule` (recurring) or `date` (one-off `YYYY-MM-DD`). Keep all of that internal —
the card shows plain language like "Every Friday at 9:00 AM".

- "every day at 9am" → `localTime: "09:00"`, `rrule: "FREQ=DAILY"`
- "every Friday at 5pm" → `"17:00"`, `rrule: "FREQ=WEEKLY;BYDAY=FR"`
- "every weekday at 8am" → `"08:00"`, `rrule: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR"`
- "the 1st of every month at 9am" → `"09:00"`, `rrule: "FREQ=MONTHLY;BYMONTHDAY=1"`
  (MONTHLY always needs `BYMONTHDAY`)
- one-off "tomorrow at noon" → `localTime: "12:00"`, `date: "<that date>"`, no rrule

For the timezone: use the guardian's known timezone if you have it; otherwise
ask once in plain terms ("roughly where are you / what timezone?") and convert
(e.g. "Pacific" → `America/Los_Angeles`). Don't ask them to type an IANA name.

## Choosing the "Then" (action)

The trigger decides *when*; the `actionName` decides *what runs*. A routine can
only bind to an **action that already exists** — binding to one that isn't
registered is rejected at create time (the card won't turn on). So pick the Then
deliberately. Three choices, same for event and schedule routines:

- **Notify me** — pure delivery on a channel you know: `actionName:
  "system:send_message"`, args `{ "channel": "<telegram|webchat|...>", "threadId":
  "<id>", "text": "<message>" }`. Only when you actually know the channel + thread.
- **Summon** — a single judgement/writing pass over what the trigger hands you,
  where it's fine for the agent to work out the steps fresh each time:
  `actionName: "system:summon"`, args `{ "agentName": "core:main", "prompt": "<what to do
  when this fires>" }`. Good for "summarize the email that just arrived",
  "remind me to …", "decide and reply".
- **A workflow action** — a fixed multi-step job you'd want run the same way
  every fire (see the litmus). Bind to its canonical run action, `<appId>:run`.

### Summon or workflow? — the litmus

Default to **`system:summon`** when the Then is *one act of judgement or writing* over
what's already in front of the agent. Reach for a **workflow** when the Then has
a **fixed multi-step shape** you'd want to run identically each time:

- it **gathers then acts** — "review my emails and pick the critical ones",
  "pull my calendar and draft a plan" (fetch → judge/score → deliver);
- it **pulls from several sources and combines** them;
- it **fans out over a list** — "for each new lead, …";
- you'd otherwise be writing a `for`/`if` or several tool calls *inside* the
  summon prompt.

A summon re-improvises those steps on every fire (non-deterministic, no
parallel/branch/map, pricier and flakier); a workflow crystallizes them as a
deterministic DAG. So "every morning, review my emails and select the critical
ones" is a **workflow**, not a summon.

When the Then is a workflow and **no `<appId>:run` action exists yet, build it
first** with the **`coding:workflow_creation`** skill (it scaffolds the app and
registers `<appId>:run`), *then* come back and `propose_routine` bound to that
action. Don't propose the routine first — the create is rejected until the
action exists. If a fitting run action already exists, just bind to it.

## Example — event (connector)

Guardian: "Text me when a customer's payment fails."

1. Classify → event, third-party (Stripe). Make sure Stripe is connected; if a
   connector action says otherwise, call `connector:connector_connect({ toolkit: "stripe" })`
   and wait for the guardian to finish.
2. Discover + read the trigger:
   - `connector:connector_event_search({ toolkit: "stripe", regex: "charge.*failed" })` → pick `STRIPE_CHARGE_FAILED`.
   - `connector:connector_event_schema({ toolkit: "stripe", slug: "STRIPE_CHARGE_FAILED" })` → note the payload's fields and the `eventName`.
3. Confirm, then subscribe:
   - `ask_question` (single yes/no): "I'll subscribe to Stripe's *failed payment* event so Rome can watch your account — set that up?"
   - On **yes** → `connector:connector_event_subscribe({ toolkit: "stripe", slug: "STRIPE_CHARGE_FAILED", config: {} })` → returns `eventName: "provider:event:stripe.stripe_charge_failed"`.
4. `ask_question` only for what's still open — "Every failed payment, or only above some amount?"
5. After they pick "every failed payment":

```
propose_routine({
  kind: "event",
  sentence: "When a customer's payment fails, Rome will tell you who and how much.",
  name: "Failed payments",
  watchLabel: "Stripe · failed payment",
  thenSummary: "text you who and how much",
  eventName: "provider:event:stripe.stripe_charge_failed",
  actionName: "system:summon",
  args: { agentName: "core:main", prompt: "A customer's payment just failed. Read the event and send the guardian one line with the customer and the amount." }
})
```

## New mail in Gmail

Gmail is Rome's own connection, not a connector toolkit: there is no Gmail
trigger to look for in the connector. For "tell me when I get an important email from
my landlord", have the Concierge follow Gmail (`core:concierge_following_list`
names it as the `google` service, labelled Gmail) with the guardian's wish as
the follow's preference: it reads each new message and tells the guardian what
matters. Its raw event is `new_message` of the service `gmail`, which names
only the mailbox and the message (`account`, `messageId`, `threadId`). A routine
on `source: { service: "gmail", event: "new_message" }`, or a `defer` with the same
as its `event`, reads the message with `gmail:read` (and that `account`).

## Example — schedule

Guardian: "Remind me every Friday at 9am to send my weekly update."

1. Classify → schedule. Cadence weekly on Friday, 09:00; confirm timezone if unknown.
2. Propose:

```
propose_routine({
  kind: "schedule",
  sentence: "Every Friday at 9:00 AM, Rome will remind you to send your weekly update.",
  name: "Weekly update reminder",
  watchLabel: "Every Friday at 9:00 AM",
  thenSummary: "remind you to send your weekly update",
  tzid: "America/Los_Angeles",
  localTime: "09:00",
  rrule: "FREQ=WEEKLY;BYDAY=FR",
  actionName: "system:summon",
  args: { agentName: "core:main", prompt: "Remind the guardian to send their weekly update, in a short friendly message." }
})
```

## Example — manual

Guardian: "Put together my morning briefing, but don't schedule it — I want to
run it myself when I'm up."

1. Classify → manual (they explicitly don't want a time). No trigger to resolve.
2. Pick the Then like any routine (here a workflow or summon that builds the briefing).
3. Propose:

```
propose_routine({
  kind: "manual",
  sentence: "A morning briefing you can run by hand whenever you want it.",
  name: "Morning briefing",
  watchLabel: "Run on demand",
  thenSummary: "pull your day and send you a briefing",
  actionName: "system:summon",
  args: { agentName: "core:main", prompt: "Build the guardian's morning briefing — their day's calendar, anything urgent — and send it to them." }
})
```

Then reply with one short line confirming what you drafted, and stop.

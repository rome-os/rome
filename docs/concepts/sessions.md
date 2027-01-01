# Sessions

A Rome session is the durable product boundary around one continuous body of agent work. It can represent a guardian-authored chat, a [chat](../domains/chats.md#chat) on one of Rome's accounts, an automation, a delegated subagent, a handoff, or a fork. Sessions preserve transcript and trace evidence, so an agent does not restart from a blank slate on every message and background work remains inspectable after it finishes.

**Contracts:**

- For webchat and external IM, one session is the stable chat. External chats are addressed by their channel and thread: a platform-native thread is a separate session, while an ordinary reply remains in its chat.
- The transcript is durable and belongs to Rome, including participant and out-of-band messages the model provider has not seen yet. Provider-side execution state is a separate, re-derivable resource — losing it never loses the chat.
- A chat does not expire because it is idle. Rome may evict in-memory session objects to release resources, but the next message resumes the same chat and the same model thread.
- Only an explicit product boundary — New Chat, or entering another platform-native thread — creates another session. An ordinary reply never does.
- Provider [compaction](#context-compaction) keeps the live thread under a fixed size without deleting Rome's durable transcript.
- Usage belongs to the session that executed it: a first-class child subagent session owns its own [turns](#turn) and accounting, and the parent session does not duplicate that usage. A child's session has its parent turn's session as parent, and a child's usage is counted under its root session.
- A session's kind is fixed when it opens: it serves a conversation, an action, a fork or a subagent call. Its opener states conversation or action, and the agent context makes fork and subagent sessions itself. Whether a conversation is a web chat or a chat on a connected account is the chat's fact, not the session's kind.
- Project attribution matches the session's project directory (exact path or child path). A project's display name is metadata, not an attribution fallback. Forks and subagents inherit the parent's project. Sessions created without project context stay unattributed.

**Not to be confused with:**

- **[Turn](#turn)** — a turn is one unit of work inside a session. A session is the durable boundary around many turns.
- **[Forked turn](#forked-turns)** — a fork branches from a session's context but can never mutate it.
- **Model execution state** — the model thread is an implementation resource the session resumes. The session is the product boundary.

## Continuity key

A continuity key is the value that whatever opens a session, and comes back to it later, uses to find its current session again: a dashboard chat, a chat on one of Rome's accounts, or an app. It names a run of sessions across resets. The code that opens the session mints it, and Sessions stores and compares it as an opaque string.

**Contracts:**

- At most one session per continuity key and agent is active. A reset completes that session and starts the next one under the same continuity key, so the next message continues where the chat left off.
- A chat's reset policy decides when its session is due for a reset. In code, the rule is `evaluateProviderSessionReset` in [`packages/core/src/agent/domain/session-reset.ts`](../../packages/core/src/agent/domain/session-reset.ts), and the opener reads the policy from Chat settings and hands it over when it opens a session by continuity key. The policy is checked only when that open is [cold](#renewal).
- A session that a reset replaced is superseded, not ended: whatever still names it by id, such as a scheduled wake-up, reaches the chat's current session, whatever reset replaced it. A session completed any other way cannot be resumed.
- A resume by id that names a session a reset has just replaced reaches its successor, so a resume never fails because a reset ran meanwhile. A resume judges each session on the row it read, and follows a row it read as superseded to the chat's current session.
- A wake-up an agent schedules for itself carries the agent's own note: why it waits, what to do on waking, and what it concerns, with when and from which turn it was set. The woken turn reads the note whichever session wakes. When the wake-up reaches a newer session than the one that set it, its turn also carries the [continuation](#continuation) notice. A wake-up set before notes existed carries none, and reaches the current session with the notice.
- A reset happens only when a session is opened cold. See [Renewal](#renewal).
- An approval holds its session for a day: a pending one from when it was asked for, an executing one from when it was approved. A request never answered, or an execution a crash left running, would otherwise keep the chat on one session for good. The cost is that an approval answered after a day resumes in a newer session, which reads the chat's earlier messages through the [continuation](#continuation) notice rather than holding them in context.
- A chat shows nothing where its session was replaced, on the dashboard and in the iOS app: which session answers is Rome's business, not the reader's. The replacement stays findable: the retired session records why it was superseded, the new session's first turn records the replacement and its reason in its trace summary (`sessionRenewal`), and the server logs `provider_session.rotated` with the chat, both sessions and the reason.
- Sessions never reads what a continuity key means. Only the code that minted it may parse it.
- A session can have no continuity key. A subagent and a one-shot fork are found only by their id.
- Where the continuity key is stored is a storage decision, separate from this contract. Today it is a column on the session (`channel_thread_key`).

**Not to be confused with:**

- **Session id** — the id names one session. The continuity key names the run of sessions a chat has had, and finds the current one.
- **[Chat](../domains/chats.md#chat)** — a chat is a place where messages are said. A continuity key is how that chat finds its agent's session, and a session may have one without being in any chat. A session never names a chat. Which chat has a session is [Participation](../domains/participation.md)'s question, asked by the session's id. Until Participation has that query, the web chat side answers it and records it on the session's stored row (`chatOfSession` and `recordSessionInChat` in [`packages/core/src/webchat/repository.ts`](../../packages/core/src/webchat/repository.ts)). One exception remains while each turn picks its own chat (ZHA-157): the opener names the chat a turn records in with the turn's input (`romeSessionId`), and the session hands it to the ports that ask for it. The chat side, not the session, names that chat on the session's start event (`romeSession`).

## Setup

A session's setup is what it takes when it opens and keeps for its life. It counts exactly these:

- the agent's own instructions and the charter (`CHARTER.md`), the guardian's rules for every agent
- its identity (`IDENTITY.md`), which holds its name
- its tools: Rome's tools with their schemas, the provider's tools it declares, the MCP servers it declares, and the shape its answer must take.

Memory, follows and tasks are not part of it, since a session reads them while it runs. Nor is the guardian's profile (`GUARDIAN.md`), which the agent writes down as it learns about the guardian. Nor are the instance's runtime facts (its folders, address and mailbox), which change with the instance rather than with the agent, or the [list of installed apps](apps.md#what-an-app-says-about-itself), which a turn carries. A change to any of these does not replace a session. Which actions the agent may call is read on every turn, so a grant or a revoke applies on the next turn without a new session.

**Contracts:**

- A change to an agent's setup reaches a session only when a fresh session opens. A resumed thread is not one: Claude answers from the system prompt a thread started with, whatever its resume passes.
- An agent whose policy asks for it gets a fresh session in the same chat when its setup changed since its stored session opened, the next time the chat opens it cold ([Renewal](#renewal)). The Concierge's chats work this way, since one of them could otherwise run on one session for days.
- A session that recorded no setup opened before setups were recorded, and is replaced on its next cold open under such a policy.
- A replacement for a changed setup sends no message or push, and the chat shows nothing where it happened. It carries the [continuation](#continuation) notice until a turn of its own succeeds.
- Memory and the guardian's profile are read on each cold open, but a resumed Claude thread reads them only once its session renews.

## Renewal

A renewal replaces a chat's session with a fresh one, on a new provider thread, for a changed [setup](#setup), a reset its chat's policy says is due, or a [full context](#handoff). A setup change or a reset renews only when a session is opened cold: opened by continuity key while it is not live in memory.

**Contracts:**

- A live session is never renewed on a setup change or a reset. Until its idle eviction it keeps the prompt, tools, MCP servers, answer shape and model it opened with, and every turn sent to it meanwhile runs on it. The next cold open after the eviction compares the stored setup with the agent's current one.
- A resume by id, such as a wake-up, resumes the session it names as it is, or the chat's current session when a reset superseded it. It never renews.
- While an approval holds a session, a cold open resumes it instead of renewing it. The first cold open after the hold ends renews it.
- A renewal opens the new session exactly as a fresh open would, from the agent's setup as it is then. Its model comes from the agent's tier or model as they map now, never the retired session's [model pin](#model-pin). A model the guardian picked for the chat still applies.
- The successor is written, with its setup, its reason and the working folder, and the retired session marked superseded, only once the fresh thread has opened. If that open fails, nothing is written, and the next cold open tries again on a fresh thread, never the retired one.
- An agent whose policy asks for it carries the chat over to the successor. The Concierge's chats work this way.
  - A setup change takes a light handoff: no turn writes a note and no model is asked, so the message that caused the cold open does not wait. The successor reads what the retired session held: the handoff that session started from, if any, and the chat's text messages since it opened. A turn counts whole when any of its messages came since, so the message that opened the session comes with its reply. A run of light renewals counts as one session, and nothing reaches back past a session that started any other way.
  - A reset writes a [handoff](#handoff), and the successor reads it with the chat's latest messages up to about 16,000 tokens, newest first. The guardian's messages are kept whole. An agent's message over about 1,500 tokens is cut to its start and marked, since the full reply is in the chat history. A reset that is due when the setup changed too takes this path, since a light handoff would carry over what the reset drops.
  - A full context writes a handoff ahead of time ([Handoff](#handoff)), which the successor reads the same way.
- Every successor of such an agent carries what it reads inside its continuation notice, with the chat's open tasks as Rome holds them when the turn runs, the newest 30 listed and the rest counted. Messages are the guardian's and the agent's text, never tool traces. It stops carrying them once a turn of its own succeeds.
- A light handoff carries every such message, up to half the context limit (`SESSION_HANDOFF_CONTEXT_TOKENS`). A provider that compacted the retired session mid-turn left it holding less than that text, so the text can outgrow the window. When it is over half, the renewal writes a [handoff](#handoff) instead, at send time, and only then does the message wait. A successor that still ends a turn past the limit renews for a full context like any session.

## Handoff

A handoff is the note a retired session writes for the session that renews it: what was in progress, what was agreed with the guardian, what is still open, and the ids that work refers to. A reset writes it at send time, when a cold open decides to renew, and so does a setup change whose light handoff would be too large. A full context writes it in the background, while the chat goes on. Any other setup change writes none ([Renewal](#renewal)).

**Contracts:**

- Only an agent whose policy asks for it gets a handoff. Every other renewal starts with the [continuation](#continuation) notice alone.
- The retired session writes it, in one turn with no tools, asked for the note alone. Nothing of that turn reaches the chat or the guardian's phone: it has no turn of its own in the chat, marks no message, and consumes no task event.
- At send time, that turn runs on the retired thread, which is not resumed after it. While it is written, a Concierge chat's header says it is tidying up its context ([Concierge activity](../architecture/concierge-activity.md)). The message that caused the cold open waits, and the successor answers it.
- When the retired session has not written it within 30 seconds (`SESSION_HANDOFF_TIMEOUT_SECONDS`), or cannot, a small model writes it from the chat's recent messages and open tasks, within another 30 seconds (`SESSION_HANDOFF_FALLBACK_TIMEOUT_SECONDS`). When that fails too, the renewal goes on without one.
- The handoff is stored with the successor and does not change. The successor's first turns carry it inside the continuation notice ([Renewal](#renewal)), and so does a successor that a setup change renewed later in the same run.
- The handoff is the successor's and is not shown in the chat. The model writing it is still told the chat's owner, who may be a visitor, could read it, and writes only what may be shown to them.
- An approval that holds a session still defers its renewal, so no handoff is written while it holds.
- A session whose policy asks for a handoff is also renewed when a turn of it ends with its context past a limit (`SESSION_HANDOFF_CONTEXT_TOKENS`, 150,000 tokens by default, at least 50,000):
  - The handoff is written once the turn has settled with nothing queued on the session, no caller holding it and no approval holding it. Otherwise the renewal steps aside, and the next turn end past the limit tries again.
  - The session stays live while it is written, and its turn runs on a branch of its thread, so the thread never reads the request. The chat's header does not change.
  - A message that comes meanwhile goes to the live session and is answered at once, since its context is still under the limit the provider compacts at. The handoff is dropped as stale. The end of that turn, still past the limit, writes it again once the chat has been quiet for a minute, so a back-and-forth does not pay for a full-context call per message.
  - Only a session whose context is past a hard limit (`SESSION_HANDOFF_HARD_CONTEXT_TOKENS`, 180,000 tokens by default, at least the limit above) makes that message wait for the renewal, with the header tidying up.
  - Once a handoff is written with no turn since, the session is closed and its successor stored with reason `context`, on no thread yet. The next message opens the successor without waiting. When no handoff is written, the session stays, and a later turn end tries again.
- A session that started from a handoff and that no turn has run on yet has no thread to hand off from. A setup change before its first turn gives it the new setup in place, and it keeps its handoff and the renewal it came from.
- A handoff written for a renewal whose fresh session then fails to open is kept, in memory, and the next cold open reuses it rather than asking the retired session again.
- A new session starts at about the size of its setup, its handoff and its recent messages (about 38,000 tokens for the Concierge). A limit near that size renews it after every turn, so the limit stays well above it.
- A session's context size is the input of its latest model request, as the provider reports it. Each turn that reports one records it on the session. The provider [compacts](#context-compaction) a thread only well past the hard limit, so a Concierge session is renewed first unless one turn grows it past both.

## Context compaction

Context compaction is the provider replacing the older part of a session's thread with a summary, so the thread fits under a size again. Unlike a [renewal](#renewal), the session and its provider thread stay the same, no handoff is written, and Rome's transcript keeps every message.

**Contracts:**

- A session compacts at a fixed context size, `ROME_AUTO_COMPACT_WINDOW` (400,000 tokens by default, from 100,000 to 1,000,000), not near its model's window. Each model request reads the whole context, so its cost grows with the context and not with the window. The size is an upper bound: a model whose window is smaller compacts near its own window.
- Claude Code takes the size as its auto-compact window, capped at the model's window, and compacts about 33,000 tokens below it: near 367,000 by default, and near 167,000 on a 200K model. Codex compacts at the size, or at 90% of the model's window when that is smaller. On the guardian's ChatGPT subscription Rome widens GPT-6.3 Astra's window from Codex's 272,000 to the size divided by 0.9, rounded up to 10,000 (450,000 by default, at most 872,000), so it too compacts at the size rather than at 244,800. On an API credential or Rome credits, which bill a whole request past 272,000 input tokens at the long-context rate, Codex compacts at `ROME_CODEX_API_AUTO_COMPACT_WINDOW` instead when that is smaller (250,000 by default). So does a login Rome has not read yet, since Rome may read it as an API credential without restarting Codex. A thread that resumes after Codex restarts takes the settings of the login it resumes on.
- The provider checks before each model request, so a turn that makes many requests can compact partway through. A [full-context renewal](#handoff) is checked only when a turn ends.
- The size sits well above the Concierge's hard limit (`SESSION_HANDOFF_HARD_CONTEXT_TOKENS`), so Rome renews a Concierge session before its provider compacts it, unless a single turn grows the context from under the limit past the compaction point. Set the size at least about 35,000 tokens above that limit, or Claude Code compacts first.
- The summary may drop what the thread read before, so the turn after a compaction sends the headers and the device folder's rules file again, even when the compacting turn failed.
- Rome logs each compaction, a [forked turn](#forked-turns)'s included, as `provider_session.compacted`, with the session, agent, turn, provider and model, and the context before and after it in tokens. Claude Code reports both sizes. Codex reports the size after with its next model request, so a compaction that no request follows in its turn logs only the size before. The turn's `model.turn` span counts its compactions in `context_compactions`.

### Idle compaction

Idle compaction is Rome asking the provider to compact the thread of a task chat that nobody has used for a while, shortly before the provider drops the thread's prompt cache. The next turn of a cold chat writes its whole context to the cache again, at many times the price of reading it. Compacting while the cache still holds costs one cached read and a summary, and the next turn then writes only the short thread.

**Contracts:**

- It applies to a thread of at least 200,000 tokens, in a chat a Concierge task runs in. A Concierge chat is [renewed](#renewal) instead, and every other session is left as it is.
- It starts 6 minutes before the cache goes, counted from the end of the chat's last turn, and never in the last minute. One runs at a time. An idle stretch gets one try, whether or not it works.
- The provider says how long the cache holds. On Claude, Rome reads from each response which cache Claude Code wrote. A one-hour cache compacts after 54 minutes, and a five-minute one never does. On Codex it follows the login. A ChatGPT subscription counts as one hour, so its threads compact after 54 minutes. An API credential and Rome credits count as OpenAI's documented minimum of 30 minutes, so theirs compact after 24 minutes.
- OpenAI documents no cache lifetime for a ChatGPT login. The hour is measured, on `gpt-6` models in late 2026: about 9 in 10 requests still read the cache 30 to 60 minutes after the last one, about 6 in 10 after one to two hours, and almost none after six. A thread that lost its cache early costs one uncached read to compact.
- The session opens as it last did, so the compaction reads the same cached prompt and tools. Rome skips it when an approval holds the session, or when the chat would now open on another provider, model, login or thread.
- It is not a turn. The chat shows nothing, no one is notified, and the session's last activity stays the last turn's. A message, or any other turn or forked turn, stops it and runs at once. The thread then keeps its full history.
- On Claude, Rome asks the summary to keep the last reply, its open questions and exact names word for word. Codex takes no instruction.
- Rome logs it as `provider_session.compacted` like any other, and a failure as `provider_session.idle_compaction_failed`. Its tokens count in the model metrics on Codex. Claude Code reports none for a compaction it was asked for, so there they are missing.
- Rome keeps which chats are due in memory. A restart forgets them, so a chat idle across one is not compacted.

## Session in use

A session is in use from the moment a caller acquires it, by opening or resuming it, until it submits a turn, or lets it go without one, as on an error before its turn. A submitted turn is admitted from its submit until it ends, whatever submitted it: a message, a backend action or a wake-up, at any priority. Forked turns keep the session in use too.

**Contracts:**

- A session is replaced only by a [renewal](#renewal) when it is opened cold, so a session in use is never replaced.
- An [idle compaction](#idle-compaction) keeps the session in use while it runs, and gives way to the first turn that comes.
- Only the idle sweeper closes a session from outside, and only one with no caller holding it, no turn admitted or running, and its last turn's cleanup finished. Shutdown closes every session, since the process ends.
- A caller that acquired a session and has not submitted yet keeps it from being closed.
- A session whose close has begun is never handed to a caller: the next open waits for that close to finish and opens cold. An open that finishes after a shutdown reaches no turn.
- Deleting a chat, or the project it belongs to, is the exception: it closes the chat's session even while a turn runs, since that turn's chat is gone.

## Model pin

A session remembers the concrete model that produced its history — the **session model pin**. A chat runs either on the [default provider](../domains/agents.md#default-provider) it follows, or on an [exact selection](../domains/agents.md#exact-selection). Within one provider, the pin keeps the model the chat last ran, so its prompt cache survives an entitlement or setting change mid-thread. The pin never holds a chat on another provider than the one it runs on ([ADR](../adrs/default-provider-over-automatic-failover.md)).

**Contracts:**

- Resolution for a turn is **exact selection → agent `modelId` → the default provider**. An exact selection runs that model. An agent's exact `modelId` runs that model, or the pin while it is on the same provider. Every other turn runs on the default provider at its tier or strength, on the pinned model while the pin is on that provider.
- A successful turn establishes or updates the pin. Changing the default moves every chat that follows it on its next turn. An exact selection stays where it is.
- No chat moves to another provider on its own. When the provider a turn needs cannot run, the turn fails with a structured resolution error, and a dashboard chat shows a [card](../domains/agents.md#provider-failure). A temporary error (429, 5xx, a network error) gets one silent retry after about 30 seconds. A single-model limit in a chat that follows the default tries another model of the same provider, in every chat.
- A Concierge or task chat stores the model Rome chose for it, with who chose it. A model Rome chose follows the default at the same strength: the strongest model, or the fast one a task asked for. A model the owner picked in the model selector is an exact selection.
- The webchat model selector is always on; no setting hides it. It stays available after a chat's first message and lists only the signed-in providers' models. A pick is stored on the chat as its exact selection, and the next turn runs on it, also when the chat's session is already open. Auto clears the pick, so the chat follows the default again: a Concierge chat on the strong model Rome picks for it, and any other on its pin while that is on the default provider. A fork chat promoted to a chat, and a chat with a handoff open, show no selector. A task chat shows no selector, only a label with the model its next turn runs and its effort: its [depth](../domains/agents.md#task-depth) decides both.
- A cold resume restores the chat's saved selection over the pin, on every agent.
- [Back to default](../domains/agents.md#pinned-chat) on a model its owner picked forgets the pin too, live and stored, so the next turn resolves as a new chat's first turn would. It loses the prompt cache, which is fine for a change this rare.
- A pick on the same provider continues the model thread on the new model. A move to another provider starts a new thread, which has seen none of the chat, so its first turn carries a [continuation](#continuation) notice with the chat's text.
- Only a thread its provider names is continued, and a provider names a thread once it can be resumed: Claude after the first assistant message, Codex once a turn started on it, or at once when the session resumed it. A pick before then, such as one made before the session's first turn ran, starts a new thread with no continuation notice: there is nothing of the chat to keep, and Codex cannot resume a thread no turn started on.
- An opener that knows the chat's model passes it to the open, so the session opens on it, rather than opening on its agent's tier and moving before its first turn. A chat on a connection does so for every Concierge turn ([concierge.md](../architecture/concierge.md)).
- The chat shows a short centered note before the first turn that ran on another provider than the turn before, "Switched to {provider}". A model change within one provider names the model, as the turn's accounting records it, so two picks that a custom provider maps to one model show no note.
- A fork inherits the live session's model unless its caller supplies a tier override, and never updates its source session's pin. A summoned or subagent session resolves from its own agent's model or tier, because session lookup is agent-scoped.
- Each successful model turn also records the reasoning effort it ran with, as the adapter applied it and in the provider's own terms (for example Claude's `max`, Codex's `xhigh`). Webchat shows that value beside the pinned model, without mapping it to the composer's effort labels. The recorded effort is for display only and never seeds a later turn's effort, which each turn takes from the effort stored on its chat (a task chat's, which the Concierge picks), whatever the request names; on a chat that stores none, from its own request, else the dashboard's setting or the agent's configured effort. A turn that names none and resumes the chat's session cold, as a `defer` wake-up or an approval's continuation does, runs at the effort stored on its chat, else the agent's. A Concierge chat ignores the request's effort and runs at its chat's, else its agent's.

**Not to be confused with:**

- **Provider pin** — an [agent](agents.md) may pin a *provider* while still letting a tier select the concrete model.
- **Agent model pin** — `provider` with `modelId` supplies an exact model for the agent's sessions. The session model pin takes precedence over it only on the same provider.
- **Model tier** — the portable agent-level size the default provider maps to a model. The session pin keeps the model a tier resolved to while the chat stays on that provider.
- **Default provider** — the provider every chat that follows the default runs on ([agents](../domains/agents.md#default-provider)). The pin is a model within it, never a reason to stay on another provider.

## Continuation

Rome's transcript is the conversation, and a model thread is a cache of it. When a chat moves to another provider, the new provider starts a thread that has seen none of the chat. Its first turn carries a `<continuation>` notice with the chat's recent text messages (about 16,000 tokens: the guardian's whole, long agent replies cut) and its open tasks, for every agent.

- When the old provider can still run, as after the guardian changes the default with both accounts healthy, the old model first writes a [handoff](#handoff) note on its own thread, while the chat says it is tidying up, and the notice carries it.
- When it cannot, as after a quota or a lost login and a card's switch, the notice carries an **executed-actions list** instead: the tools the latest turns called, with their key arguments, and none of their results, so the new model does not redo what was done.
- Tool results are not carried, so a task in the middle of its work may read files again.

**Contracts:**

- The notice goes on the first turn of a thread that replaced one holding the chat: a move to another provider in an open chat, or a session reopened on another provider than its recorded thread. It rides on that thread's turns until one returns a result, since a turn that fails may never have reached the thread.
- A chat that moves between the guardian's own Codex login and [Rome credits](rome-cloud.md#rome-credits) also gets a new thread and the notice, on its next turn or when its session reopens. The old thread is never asked for a handoff, since its turn would be billed to the login the chat left, so the notice carries the executed-actions list. Rome records the new thread as its first turn starts, so a failed turn does not send the chat back to the old one.
- A thread that Rome credits refuse as too large to send gets the same treatment. Codex sends a thread's whole history with each request, so every later turn on it would fail the same way. The turn that hit the limit fails with a message saying so, and the next one starts a new thread with the notice and the executed-actions list. Images stay out of the notice, so the new thread starts small.
- A thread that starts in a session also gets the `<thread_context>` block on its first turn.
- The notice names no channel. The thread's channel and thread id are in its thread context. When the agent may call `system:fetch_channel_history`, the notice also says it can read older messages with it.
- A session that replaced another of an agent renewed on [setup](#setup) changes carries the notice until a turn of its own succeeds, like a thread on another provider.
- A new chat, a new generation (the chat-settings reset policy), and a thread that resumes add no notice. Subagent sessions carry none.

## Turn

A turn is one request to an agent plus the agent work that follows until the agent answers or stops. The request comes from a user, from a system continuation such as a deferred task, an approval resumption, a timer, or a backend action, or from a provider-started wake. Each turn has a turn id, and usage reporting counts and aggregates turns.

*Deprecated alias:* **Agent run** — surfaces that still say "agent run" for this unit mean a turn. On session and usage surfaces, a bare "run" also means a turn.

**Contracts:**

- Usage reporting counts the user inputs, assistant output, and trace evidence of one turn once, not once per input. A turn can consume more than one user input.
- A turn ends completed, failed, stopped or abandoned. A Rome stop (the user's Stop, or a `now` input superseding the turn) or the provider's own stop decides first, and the turn is stopped. Otherwise the terminal event decides: an error event fails the turn and a result completes it. A turn whose stream ends with no terminal event and no stop is abandoned. On the wire these are `completed`, `error`, `interrupted` and `stopped`. The rule is `turnStatus` in [`packages/core/src/agent/domain/turn-end.ts`](../../packages/core/src/agent/domain/turn-end.ts).
- Failed, stopped and abandoned turns still count as turns.
- A failed turn's stored summary keeps its error's code, provider and reason, as the turn's end event carried them, so a client shows the same guidance after a reload as while the turn ran.
- A turn is found by its id, whoever started it and in whichever session, from its start until 30 seconds after it ends. A reader that finds it in that time gets every event from the turn's start, then each new one until the turn ends.
- Stop targets one turn and requests provider cancellation. Until that turn ends, Stop can be retried. Accepting the request does not mean execution has ended.
- Stopping preserves received text and tool evidence, including partial replies. It does not roll back changes. A tool call without a received result has an unknown outcome, not a guarantee that nothing ran.
- A turn that a backend restart cuts off fails when Rome starts again, with an error that names the restart. Each subagent call the turn was still waiting on fails with the same error. A turn that started more than a day before the most recent turn stays open.
- After startup, Rome continues eligible guardian-authored turns in top-level dashboard chats, one chat at a time. Only turns this startup just ended qualify. Archived chats, visitor chats, automations, subagents, summons, handoffs, forks and other channels do not qualify. A newer guardian message outside the interrupted turn, or a newer turn, cancels the continuation. Each cut-off turn gets at most one continuation attempt. If a restart cuts off that continuation, it stays failed with the restart notice.
- Automatic continuation requires timestamped activity less than 24 hours before startup.
- A restart continuation tells the agent to read the chat, check actual state, and do only what remains. An uncertain side effect requires asking the guardian before repeating it. This instruction does not guarantee that the agent avoids duplicate effects.
- When a provider becomes available after a usage limit, Rome continues eligible turns the limit stopped, one chat at a time: guardian-authored turns in top-level chats, and the newest turn of a task chat, which runs unattended, while the guardian has not written in it since. Availability can return when subscription windows reset or the guardian allows usable ChatGPT credits. A chat qualifies when its newest turn ended in a usage limit, whether the limit stopped the turn mid-run or refused it before it started. The provider is the one the error names, else the one in the model pin of the chat's active runtime session, and only chats on the provider that is available again continue. A refusal on another provider than the chat's pin stays stopped, because the chat resumes on its pin. A chat with no provider to name, or no active runtime session to resume, stays stopped. Sign-in errors, spend limits, credit balances and other errors do not qualify. A Concierge chat qualifies like any other, and so does a chat that shows a provider [card](../domains/agents.md#provider-failure), whose card settles once the continued turn succeeds. Eligibility and cancellation follow the restart continuation. A limit that applies again stops the sweep until its next end, and Rome reads the account again after each failed continuation to learn it. If that read fails, the sweep ends, and the remaining chats wait for the next read that works.
- Rome reads a provider's account two minutes after a stated usage limit ends, and also at its other reads. A read that works and shows the provider available starts a sweep, including the first read after startup, so a limit that ended while Rome was down is handled. A turn with no activity in the day before the sweep stays stopped, however recently it began.
- A usage-limit continuation gets at most one attempt per stopped turn. A turn that a continuation produced is never continued, so a continuation that hits the limit again stays stopped. A turn that was dropped before it ran, because a newer message arrived or the provider was limited again, is not an attempt.
- A usage-limit continuation gives the agent the restart continuation's instructions. It quotes at most 1000 characters of the stopped request, and says to read the chat for the rest when the request was cut. For a request refused before it started, it also says that no part of it was done and that it is the request to act on.
- Cancelling provider execution does not close the chat. The next message opens usable execution state and resumes available history without replaying the cancelled message.
- A turn's outcome and wall-clock duration come from the [event](#event) that closes it, and its model attribution and token cost come from the accounting on its terminal event. Neither is read from fields mirrored onto individual messages.

**Not to be confused with:**

- **[Session](#sessions)** — a session accumulates many turns. A turn is one unit of work inside it.
- **Step** — a single model call inside a turn. A turn that uses tools takes several steps, because each tool result feeds the next model call.
- **Run** — an action run is one execution of an [action](actions.md), and a routine run is one fire of a [routine](data.md#routines). Neither is a turn.

## Chat trace window

A session's effective activity is the latest conversation message across itself and every ancestor reached through `parentSessionId`.
The dashboard loads all of its traces while that time is less than seven days old.
At exactly seven idle days, the session shows chat history only, with an archived-steps note on each turn.
User messages, assistant replies, cards, and interaction results stay in the transcript.
History, lazy trace reads, and raw downloads follow the same session-wide decision.

Activity includes user, assistant, trace, and notification rows, and the chat's lines in Chats. Notifications record real out-of-band conversation messages.
Reading, renaming, pinning, and unknown metadata roles do not count. A session that, with its ancestors, has no conversation messages is not an archive candidate.
Each read batches session and ancestor message times in one recursive query, without reading trace payloads.
There are no session-type exceptions: an old subagent remains visible under an active ancestor, and a fork, promoted fork chat, or channel thread can stay active on its own messages under an idle source.
A new message reactivates the session and its descendants, not its ancestors or siblings.
If every session in a tree is idle, all of its traces are archived.

Rome archives idle steps before removing their heavy database blocks. The archive contains every block and identifies its session without the database.
Self-hosted instances keep verified local files under `archives/traces` in the profile. Cloud-hosted instances upload to private account storage and remove the local file only after a confirmed upload.
An unreachable archive store leaves both the local file and database blocks intact.
A hosted Rome authenticates uploads with its Rome Cloud bearer, and uploads any archive it kept locally on a later pass, removing the local copy once Cloud confirms it.
Each pass exports only turns not yet archived, so a session's archives never overlap.
Reactivation keeps exported turns archived and shows new turns in full. History, lazy reads, descendant reads, downloads, and new shares never expose retained accounting blocks as complete steps.

Usage totals, model attribution, settled turn status, and descendant cost remain identical after archiving.
An older chat reads its Outputs back from tool blocks, so that read-back runs before pruning.
Deleting a chat, project, or instance keeps its archives. Rome Cloud removes an account's archives when the account is deleted.
Restore is separate from this window.

Archive passes start ten minutes after boot and repeat daily. Pruning yields between byte-capped batches.
Database compaction requires substantial free pages, a quiet 02:00–06:00 guardian-local window, no running turn or archive pass, and enough disk for a copy.
Compaction never runs at boot.

## Event

An event is one item of a turn's stream, as Rome publishes it to its consumers. Events fall into four groups:

- **Block events** carry a completed [block](#block).
- **Delta events** carry a [delta](#delta) of a block that is still being produced.
- **Lifecycle events** mark the turn's edges and progress: its start and end, the status of each user input, and the terminal result or error.
- **Other events** report plan updates, structured output, and subagent activity.

*Deprecated alias:* **Agent message** — surfaces that still call an item of a turn's stream a "message" mean an event.

**Contracts:**

- A turn's stream opens with its start event and closes with its end event.
- A turn's stream carries exactly one terminal event, the result or error, before its end event. A turn that is stopped, for example by the user, can end with no terminal event, and the end event then reports how it ended.
- The durable trace keeps every event of a turn except delta events and input-status events.
- Delta events never open, close, or reorder a turn.

**Not to be confused with:**

- **[Message](../domains/chats.md#message)** — a message is a chat entry that a person or an agent sends. An event is an item of one turn's stream.
- **[Block](#block)** — a block reaches consumers as a block event, except a subagent call's tool use and tool result, which normally reach them as subagent start and result events. A subagent call that fails while it starts reaches them as a plain tool use and tool result. Results, errors, plan updates, and subagent reports are events that are not blocks.
- **Event-bus event** — something that happens in Rome that a [routine](data.md#routines) or a hook can react to. It is not part of a turn's stream.
- **[Routine](data.md#routines)** — surfaces that say "events" for scheduled automation mean routines, not turn events.
- **Segment** — a display group of a turn's trace events. It groups events and is not one itself.

## Block

A block is one completed piece of model content inside a turn: text, thinking, a tool use, or a tool result. Blocks are the content the model produced or received. Everything else in a turn's stream is an [event](#event) about the turn.

**Contracts:**

- A tool use block is identified by its tool-use id, and the tool result that answers it carries the same tool-use id. For a subagent call, the subagent start and result events that stand in for those two blocks carry the same tool-use id.
- A text or thinking block is identified by its block id when the provider adapter can derive one from the provider's own identifiers. The id is opaque, and a block for which the adapter cannot derive one has none. Rome never borrows another block's id for it.
- A block has at most one identity: a block id or a tool-use id, never both. A block id is unique within its turn. A tool-use id is shared only by a tool use and the tool result that answers it.
- Provider-native units are translated into blocks and events at the provider adapter. Nothing outside the adapter depends on a provider's own unit.

**Not to be confused with:**

- **[Event](#event)** — a result, an error, a plan update, or a subagent report is an event, not a block.
- **Message part** — a piece of a stored chat [message](../domains/chats.md#message). A text part can hold the text of a text block, but parts belong to the chat and blocks belong to a turn.
- **Content block** (Anthropic) and **item** (Codex) — the providers' own units, which Rome translates into blocks and events.

## Delta

A delta is an increment of a [block](#block) that is still being produced: a few tokens of text or thinking, a piece of a tool's input, or a chunk of a running command's output.

**Contracts:**

- A delta is transient. The durable trace, persistence, and accounting never keep it.
- A delta carries the identity of its block whenever the block has one: the block id of a text or thinking block, or the tool-use id of a tool use and its result. A consumer can match a delta to its block by that identity, without relying on event order.
- A text delta whose block has no id belongs to the text block in progress, which a consumer finds by stream order.
- The completed block normally follows its deltas. A turn interrupted or failed mid-block can end without it.

**Not to be confused with:**

- **Chunk** — a whole partial response object that some provider APIs stream. A delta belongs to a single block.
- **Preview** — what a surface shows while a block is in progress. The delta is the data a preview is built from.
- **Fragment** — any partial piece of something. A delta is the specific increment of one block that Rome publishes in a turn's stream.

## Conversational inputs

A conversational input is one independently submitted user message. Its identity remains the same whether it starts a turn or joins one already in progress.

**Contracts:**

- WebChat persists an input before dispatch. Sending during a turn attempts non-interrupting provider steering. It does not start a concurrent turn or replace the active output stream.
- An input may set `priority: "now"` instead of the default `next`. It then ends the running turn with the reason `superseded` and starts the next turn, which takes the inputs the ended turn never consumed, in order, and every other queued `now` input. See [opt-in interrupting input](../adrs/opt-in-interrupting-input.md).
- When a `now` input stops a turn before it completes, the inputs that turn had consumed are handed to the next turn as interrupted work. Its prompt names them first as work the stopped turn was handling, each once, and they stay consumed. Interrupted work passes on through further superseded turns until one completes. A turn that completed hands on nothing.
- Provider acceptance and consumption are distinct. An accepted input is not shown as consumed until the provider includes it in context.
- A definitely unconsumed input can start the next turn. If the provider already holds it, the next turn adopts it without sending another copy.
- A steer the provider refuses for now is asked again a few times, then waits for the next turn; Codex refuses one while it compacts or reviews. An uncertain delivery, such as one whose acknowledgement timed out, is not automatically retried.
- A steered input reaches the model at its next request: Claude and Codex both read it once the running tool call returns, not during it. Codex acknowledges it at once; Claude reports it consumed when the model reads it. After a backend restart, unfinished inputs remain visible with unconfirmed delivery. They are not silently replayed.
- Stop targets the specified running turn. It cannot stop another turn, and it does not cancel separately queued inputs.
- An input may instead set `priority: "after"`. It starts a turn of its own that waits behind the running turn. It is never steered into, and like any running turn a `now` input supersedes it.
- A turn the system runs on in a chat's own work submits `priority: "continue"`: a wake-up the chat set (`system:resume_session`), an approval's run, and the continuations after a restart or a usage limit. It waits in the input queue for a turn of its own and is never steered into another, but a `next` input that arrives while it runs is steered into it, as into any input's turn. A Concierge chat's turns are never `continue`, nor are a messaging channel's. See [continuation turns take steered input](../adrs/continuation-turns-take-steered-input.md).
- Action, app, subagent and connected-account callers submit `after`, so each keeps one turn and one result per call, in the order they submitted. A conversational input's turn goes ahead of `after` turns still waiting, so an input the provider retained continues before independent work. See [provider-native conversational steering](../adrs/provider-native-conversational-steering.md).
- `submit` answers where the input landed, `started`, `queued` or `steered`, and the turn it lands in once that turn has started and holds it. An input that starts a turn while a turn outside the queue runs, such as an `after` turn, lands `queued`: its turn waits for that one to end. A steer the provider queues, or one a `now` input supersedes first, lands in a later turn. WebChat answers the landing on the wire as `disposition`, with `steering` for `steered`.

**Not to be confused with:**

- **Output streaming** — incremental assistant output says nothing about whether new input can join an active turn.
- **Interrupting** — steering changes a later model step without cancelling an in-flight tool or model request.

## Owning app

The owning app is the app that owns the agent attached to the session. Core agents are owned by Rome.

**Contracts:**

- Every turn has at most one owner, so grouping usage by app cannot double-count. Apps whose tools happen to be invoked inside a turn are evidence in that turn's trace, but they are not additional owners.
- Ownership is resolved from the live agent catalog. If the agent is missing from the catalog because its app was removed, the session remains inspectable under **Uninstalled App**. Rome does not persist a second owner snapshot.

**Not to be confused with:**

- **Apps invoked in a turn** — an app whose action ran inside a turn appears in the trace but is not the owner. Only the agent's owning app is.

## Forked turns

A forked turn is a side conversation branched from a live session's full context: the fork sees everything the source conversation has seen, but nothing it does can mutate the source.

The caller creating the fork chooses one of two modes:

- **Isolated** (the default) — the fork opens with an empty tool surface: no actions, skills, subagents, or builtin tools. It can only read the inherited conversation and answer. This is the right mode for side-channel turns that must not act.
- **Exact** — the fork opens with the source session's exact configuration, so the conversation prefix the model sees (system prompt, tool catalog, transcript) is identical to the source. Tools remain callable. A session tool runs only when the fork can run it on its own, and the others are refused as unavailable in a forked turn ([Session tools](../domains/agents.md#session-tools)). Anything the fork executes is attributed to the fork's own session and turn — never the source's — and subagent output streams into the fork, not the source conversation. This is the mode for branch-style features that need the fork to behave as a true continuation of the conversation.

The caller also chooses how long the fork's provider branch lives:

- **One-shot** (the default) — the provider branch is disposable. It closes when the single turn completes, and nothing can resume it. Recap and turn-feedback forks run this way.
- **Continuable** — the caller asks for a model thread of its own and Rome pins an agent session to it when the turn completes. Later turns resume that thread, so the fork becomes a chat the guardian can keep talking to.

**Contracts:**

- A mode is a configuration the caller picks, and each provider meets it as far as it can. A continuable exact fork has no `defer` tool, so its catalog is one tool short of the source's. A Codex thread keeps its source's tool catalog when it forks, so an isolated Codex fork still lists those tools, is told to use none, and has any call refused.
- In both modes the source conversation is untouched: its next turn never sees the fork's prompt, output, or tool calls.
- A forked turn cannot be stopped. A Stop sent to one is refused. A caller that stops reading a forked turn before its end cuts it short: the fork's model session closes, the turn is recorded as stopped, and nothing of it is kept.
- The fork's model is the caller's choice in both modes: it follows the source's live model unless the caller overrides the tier. Exact-mode callers that want provider prompt-cache reuse keep the source's model. A fork never writes a [model pin](#model-pin) onto its source. A continuable fork records provider and model on its own agent session, which is what a later turn resumes from. It also records the reasoning effort its turn ran with, for display only.
- A turn can be forked only after it completes successfully and Rome persists that exact turn's provider checkpoint, and only while the chat runs on the thread that holds it. Once a move to another provider or login replaced that thread, Rome refuses the fork before it creates a chat. Running, stopped, failed, and checkpoint-less turns are not forkable. Rome never substitutes another turn's transcript head or reconstructs provider history from visible output.
- Every forked turn is recorded as its own fork session, linked back to the parent session and the turn the fork branched from, so its trajectory can be inspected like any other turn.
- A fork is continuable only when it completed on a model thread of its own. A branch whose turn errored, and one whose provider ran it inside the source thread, stay one-shot and read-only.
- A fork holds no scheduled wake-ups and hosts no approval continuation, continuable or not. Both resume through the top-level session host, which answers into the chat that scheduled them.

**Not to be confused with:**

- **Subagent session** — a subagent is delegated work that reports back to its parent. A fork is a side conversation whose output never reaches the source session's next turn.
- **New session** — a new session starts from a blank slate. A fork inherits the source's full context.

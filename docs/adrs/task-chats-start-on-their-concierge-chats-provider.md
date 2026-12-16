# Task chats start on their Concierge chat's provider, and stay there

- **Status**: Accepted
- **Date**: 2026-12-15
- **Concept**: [agents — model strength](../domains/agents.md#model-strength), [pinned chat](../domains/agents.md#pinned-chat)
- **Amends**: [Provider switching follows three rules](provider-switching-three-rules.md), which kept a chat off the default only on the guardian's switch or a change of the default

## Context

A guardian whose Claude ran out switched their Concierge chat to ChatGPT from its card, and left the default on Claude. Every task that chat started next ran on Claude, since a task's strength followed the default, and failed on the same usage limit. To the guardian the task is the chat's own work, so it should run where the chat runs. A task in the middle of its work also loses its tool results when it changes provider, which is why an unchecked change of the default leaves chats where they are.

## Decision

`chat_start` keeps a new task chat on the provider its Concierge chat is pinned to, when that is not the default's, as a card's switch keeps a chat: at the task's strength, with its subagents. Tasks already started stay where they run, also when the Concierge chat moves later.

## Alternatives

- **Every task follows its Concierge chat on every turn.** Rejected because one switch in the Concierge chat would move every running task at its next turn. Each would lose its tool results and change its voice in the middle of its work, which the "Move existing chats too" checkbox exists to prevent.
- **A switch in a Concierge chat also changes the default.** Rejected because it moves every other chat too. A card's switch moves one chat unless the guardian ticks "Also make default", and the Concierge chat should not ignore that box.
- **Store the task on the Concierge chat's exact model.** Rejected because the Concierge picks fast or strong for each task's work. An owner's pick in the Concierge chat names a provider for its tasks, not a model for all of them.

## Consequences

A task started from a Concierge chat pinned off the default shows "On ChatGPT · Back to default" (or the other provider), like any kept chat, and Back to default moves it to the default. Rome credits keep no task, since a kept chat never runs on them. A checked change of the default lets these tasks follow it again, as it does every kept chat.

A scheduled task runs every later run in the chat it started in, so it stays on the provider its Concierge chat had when it was set up, also after that chat goes back to the default, until Back to default on the task.

Future diffs must respect:

- A task chat's provider is read from its Concierge chat once, at its start, never on later turns.
- A model the guardian named for a task stays theirs. The Concierge chat's provider does not replace it.

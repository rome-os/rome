# Agents drive Computer Use through rome-node, and the person stops it by stopping the conversation

- **Status**: Accepted
- **Date**: 2026-12-08
- **Design**: [Computer Use](../design/computer-use.md)

## Context

An agent reaches the guardian's devices through `rome-node device run <device> <action>` in its shell. That shell holds the Rome instance's credentials, the same ones Core uses, and the Gateway relays any action between an instance and its devices. So the Mac host cannot tell a call from Core apart from a call from the agent's shell.

Computer Use still had its own path through Core: a `system:use_computer` tool and a broker behind it. The broker checked the chat, the turn and the role, held a request table with tokens, drew a card in the chat, and could defer a turn until the person approved on the Mac. With the per-chat approval removed ([the Mac helper decides](the-mac-helper-decides-computer-use-access.md)), the next design kept a smaller broker so that Core could stamp each guardian message with the Mac's stop mark, and a Stop would hold until the person spoke again.

None of the broker's checks bound the agent. The same agent could run `rome-node device run <mac> computer.windows` and skip them. What remained was code that only looked like a boundary: a tool, a request table, chat cards, a consent event, defer hooks and a column on every session.

A Stop in the Mac's menu bar that paused Computer Use until Resume came next. It needed pause state in the host, a paused helper that showed Resume, and notices between them, and review found three ways to lose the pause. The person already has a stop that works: stopping the conversation ends the agent's turn, and an agent with no turn sends no call.

## Decision

Agents use Computer Use only through `rome-node device run <mac> computer.<operation>`, and Core brokers nothing. Nobody approves a call. A session is one bound window. It closes on `computer.unbind` or 3 minutes after its last call, and the helper exits when no session is open. The host runs calls one at a time in arrival order, from any Rome instance. The person stops an agent by stopping its conversation, and turns every remote action off with the device switch.

## Alternatives

- **Keep a Core tool that checks the chat, the turn and the role.** Rejected because the agent's shell reaches the same Mac host without the tool, so the checks bound nothing while they cost a tool, a broker and their tests.
- **Stop in the menu bar pauses Computer Use until Resume.** Rejected because the pause had to survive reconnects, helper restarts and display sleep in a process that ends often, and each case was a bug. Stopping the conversation already stops the agent.
- **Lift Stop with the person's next message, through stop marks Core stamps on each message.** Rejected because Core must then follow each Mac's mark, stamp every guardian message and pass the mark with every call, which brings the broker back for one rule.
- **One Rome instance holds the Mac, and others get `busy`.** Rejected because another instance then waits until the first one's session runs idle. A queue serves both, one call at a time.
- **An action id on every act, kept to answer a repeated id.** Rejected because the agent prompt already says to observe before repeating an unknown outcome, and the record cost the host a map per window.
- **Defer the turn until the Mac is ready, and wake it on an event.** Rejected because, with no approval, nothing is left to wait for. An offline Mac and a missing permission each answer at once, and the agent tells the person.
- **Let `system:run_on_device` forward `computer.*` too.** Rejected because a screenshot needs binary output to a file, which only the command gives, and two paths would drift apart.

## Consequences

- Core has no Computer Use code. A change to Computer Use lands in the host, the helper, `rome-node device run --help` and the agent prompt.
- Every agent that can run `rome-node` can use Computer Use, as it can use `exec`. The device switch on the Mac is the one control for both.
- The person at the Mac has no local stop button. Stopping the conversation does not recall the one action already sent, which is at most one drag or one `type_text`.
- A screenshot reaches the model as a file the agent reads, so the helper captures it at a size the model reads as is.

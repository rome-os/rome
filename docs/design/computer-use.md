# Computer Use

## Purpose

Computer Use lets an agent see and operate windows on the guardian's Mac. The person who owns the Mac decides whether Rome may act on it at all, and stops an agent by stopping its conversation.

## Concepts

**How does an agent use it?** Through the same command it uses for everything else on a device: `rome-node device run <mac> computer.<operation>` in its shell. The operations are `computer.windows`, `computer.bind`, `computer.observe`, `computer.act` and `computer.unbind`. Core adds nothing on the way: it has no Computer Use tool, no request table, no card and no wait. `rome-node help device run` and the Mac's `system.info` usage describe each operation.

**What lets Rome act on a Mac at all?** Two settings, owned by different parties.
- The **device switch** belongs to the device. It turns every remote action on this Mac on or off, Computer Use among them. It is "Computer use" in the Rome Mac app's settings and "Allow remote execution" in the `rome-node` Web UI. While it is off, the Mac answers every action with `computer_use_off`.
- **macOS permissions** belong to macOS. Accessibility lets Rome send input, and Screen Recording lets it read the screen. Granting them to the helper is how the person turns Computer Use on. There is no other opt-in, and nobody approves a call.

The **helper** is the signed Rome Computer Use app that holds those permissions and carries out every action. The **host**, the Rome Mac app or `rome-node connect`, starts it with a one-time launch secret, so only that host can connect to it.

**When does Rome act, and for how long?** While a **session** is open. A session is one bound window: `computer.bind` opens it and returns its id, and `computer.observe` and `computer.act` name it. The first call starts the helper, and macOS shows its screen recording indicator while a window is bound. A session ends in any of these cases:
- The agent calls `computer.unbind`.
- 3 minutes pass without a `bind`, `observe` or `act` on it.
- The Mac sleeps, locks or switches user.
- The Mac loses its connection to the Rome instance.
- A macOS permission goes away.

A later call with an ended session is refused with `session_expired`, and the agent binds again. When no session is open, the host ends the helper and the indicator goes away. A helper that `computer.windows` started with no bind after it exits 3 minutes later.

The host runs calls one at a time, in the order they arrive, whichever Rome instance sends them. Binding a window that already has a session returns that session.

**How does the person stop it?** By stopping the conversation, or the routine run, that the agent works in. An agent with no turn sends no call. The device switch turns every remote action off at once, `exec` included.

**What does the agent get back?** Every call answers when the Mac has carried it out. **Observe** returns a window's content as accessibility text and, when asked, a **screenshot**. Act on the element refs of the latest observe. A screenshot travels as binary output, so the agent adds `--output <file>` to the command, reads that file and deletes it. Its longest edge is at most 1568 pixels, which a model reads inline as is. **Act** takes one of six actions: `click` on an element or a point, `set_value`, `type_text`, `key_press`, `scroll` and `drag`. A call that cannot run is **refused** with its reason:

| Reason | What happened |
| --- | --- |
| `needs_system_permission` | A macOS permission is missing. `details.missing` names it, and `details.guideOpened` says whether the setup guide opened on the Mac. |
| `session_expired` | The session ended. Bind the window again. |
| `window_unavailable` | The window is gone. |
| `element_unavailable` | The element ref is stale. Observe again. |
| `window_occluded` | Another window covers the target. `details.occluder` names it. |
| `window_focus_unavailable` | Keys need the bound window to have focus within its app. |
| `action_outcome_unknown` | The Mac did not confirm the outcome. Observe again before deciding what to do. |
| `too_many_sessions` | Eight windows are bound on this Mac. Unbind one. |
| `computer_use_off` | The device switch is off. |
| `target_unavailable` | The Mac is not connected. |

| Word | What it is |
| --- | --- |
| Device switch | The device's setting that turns every remote action on this Mac on or off. Off wins over everything else. |
| macOS permissions | Accessibility and Screen Recording, granted by the person in System Settings to the helper. |
| Helper | The signed Rome app that holds the macOS permissions and carries out actions. |
| Host | The program that connects the Mac to Rome and starts the helper: the Rome Mac app or `rome-node connect`. |
| Session | One bound window, from `computer.bind` until `computer.unbind` or 3 minutes without a call. |
| Refused | The answer to a call that cannot run, with its reason. |

## Constraints

- **Stopping the conversation stops the agent.** Case: the person stops a chat while its agent is clicking through a form. The agent's turn ends, and no further call reaches the Mac. The one action already sent finishes, which is at most one drag or one `type_text`.
- **Nobody approves a call.** Case: an agent lists the windows of a Mac where both permissions are granted. The call answers with the windows, and nothing appears on the Mac until a window is bound, when macOS shows its screen recording indicator.
- **No turn waits for the Mac.** Case: the Mac is asleep. The call is refused with `target_unavailable`, and the agent tells the person. Nothing wakes the turn later.
- **No call is refused as busy.** Case: two Rome instances call within a second. Both calls run, one after the other.
- **The helper does not outlive its sessions.** Case: an agent binds a window, acts and unbinds. The helper exits, and the indicator goes away within seconds. Case: the agent never unbinds. The session ends 3 minutes after its last call, and the helper exits with it.
- **A screenshot is not kept by Rome.** The helper and the host keep no copy, and the audit logs keep the kind of each action, never its content. Not yet true: the agent's trace keeps an image the agent reads (#3107).

## Behavior at the edges

1. **Any agent with a shell that reaches the Mac can use Computer Use, as it can use `exec`.** That includes a task chat, a routine and a woken `defer`. The device switch decides for all of them at once.
2. **`system:run_on_device` and `core:device_run` refuse `computer.*`** and point to `rome-node device run`, so every call takes the one path.
3. **A screenshot needs binary output.** Without `--output`, observe with a screenshot is refused with `screenshot_requires_binary`.
4. **A session id works from any chat or Rome instance that has it.** Sessions are not tied to a chat. An agent uses the ids it got from its own `bind`.
5. **A helper launch that finishes after the connection ended installs nothing.** The host closes that helper, and the call that started it is refused.

## What it uses

- **macOS.** The helper holds Accessibility and Screen Recording to read windows and send input. macOS shows its screen recording indicator while a window is bound.
- **The device connection** ([Rome Node](../rome-node.md)). Calls and answers travel over the Mac's connection to a Rome instance.

## Design decisions

### Chosen

- **One path: the agent calls the Mac with `rome-node`.** Core forwards nothing of its own. See [the ADR](../adrs/agents-drive-computer-use-through-rome-node.md).
- **No approval.** The macOS permissions are the person's opt-in, and the device switch turns everything off at once.
- **The person stops the conversation.** It already ends the agent's turn, so Computer Use keeps no pause state of its own.
- **One session per window, with one idle rule.** A session ends 3 minutes after its last call, and the helper ends with the last session, so nothing stays bound after work ends.
- **Calls queue on the Mac.** The host runs them one at a time in arrival order, so two instances never refuse each other.
- **The helper sizes the screenshot.** It captures at most 1568 pixels on the longest edge, so the agent reads the file as is and no step in between resizes it.

### Decided against

- **Approving each chat or each app on the Mac.** It asked the person to judge a chat they could not see from the Mac, and it needed a copy of the approval in every layer, where the bugs between copies kept appearing.
- **A Core tool that checks the chat, the turn and the role before it forwards a call.** A shell with the instance's credentials reaches the same Mac host without it, so the checks bound nothing.
- **Stop in the menu bar, paused until Resume.** The pause had to survive reconnects, helper restarts and display sleep, and each of those lost it in review. Stopping the conversation already stops the agent.
- **`busy` between Rome instances.** Another instance waited until the first one's session ran idle.
- **An action id on every act.** The agent observes before it repeats an unknown outcome, so the host needs no record of outcomes.
- **Waking the turn when the Mac is ready.** With no approval, nothing remains to wait for.

### Accepted limits

- **Whoever can run `rome-node device run` on the Rome host can use Computer Use.** It is the same reach as `exec`, which can already run any program on the Mac.
- **The agent may act while nobody is at the Mac.** The person sees afterwards what happened, in the audit log.
- **The person at the Mac has no local stop button.** They stop the conversation or the routine run, or turn the device switch off.
- **The trace can keep a screenshot the agent reads.** Until #3107 is fixed, the agent deletes the file, and the trace keeps the image it read.

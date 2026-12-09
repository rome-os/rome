# Computer Use

## Purpose

Computer Use lets an agent see and operate windows on the guardian's Mac. The person who owns the Mac decides whether Rome may act on it at all, and can stop it at any moment.

## Concepts

**How does an agent use it?** Through the same command it uses for everything else on a device: `rome-node device run <mac> computer.<operation>` in its shell. The operations are `computer.windows`, `computer.bind`, `computer.observe`, `computer.act` and `computer.unbind`. Core adds nothing on the way: it has no Computer Use tool, no request table, no card and no wait. `rome-node help device run` and the Mac's `system.info` usage describe each operation.

**What lets Rome act on a Mac at all?** Two settings, owned by different parties.
- The **device switch** belongs to the device. It turns every remote action on this Mac on or off, Computer Use among them. It is "Computer use" in the Rome Mac app's settings and "Allow remote execution" in the `rome-node` Web UI. While it is off, the Mac answers every action with `computer_use_off`.
- **macOS permissions** belong to macOS. Accessibility lets Rome send input, and Screen Recording lets it read the screen. Granting them to the helper is how the person turns Computer Use on. There is no other opt-in, and nobody approves a call.

The **helper** is the signed Rome Computer Use app that holds those permissions and carries out every action. The **host**, the Rome Mac app or `rome-node connect`, starts it with a one-time launch secret, so only that host can connect to it.

**When does Rome act, and for how long?** The first window call starts a **session**: the host starts the helper, and the menu bar shows that Rome is in control and offers **Stop**. A session serves one Rome instance at a time. A call from another instance meanwhile gets **busy**. A session ends in any of these cases:
- 30 minutes pass without a window call.
- The person presses Stop.
- The Mac sleeps, locks or switches user.
- The Mac loses its connection to the Rome instance.
- A macOS permission stays missing for 5 minutes.

A call after a session ended starts a new one, unless Computer Use is paused.

**How does the person stop it?** Stop in the menu bar ends the session and **pauses** Computer Use. While it is paused, every call is refused with `stopped`, and the menu bar shows **Resume**. Pressing Resume turns Computer Use back on. Nothing else lifts a pause: not a new message, not a reconnect, and not a later call.

**What does the agent get back?** Every call answers at once. **Observe** returns a window's content as accessibility text and, when asked, a **screenshot**. A screenshot travels as binary output, so the agent adds `--output <file>` to the command, reads that file and deletes it. Its longest edge is at most 1568 pixels, which a model reads inline as is. A call that cannot run is **refused** with its reason:

| Reason | What happened |
| --- | --- |
| `stopped` | The person pressed Stop. Resume in the menu bar turns Computer Use back on. |
| `needs_system_permission` | A macOS permission is missing. `details.missing` names it, and `details.guideOpened` says whether the setup guide opened on the Mac. |
| `busy` | Another Rome instance is using the Mac. |
| `binding_not_found` | The binding ended with its session. List the windows and bind one again. |
| `computer_use_off` | The device switch is off. |
| `target_unavailable` | The Mac is not connected. |

| Word | What it is |
| --- | --- |
| Device switch | The device's setting that turns every remote action on this Mac on or off. Off wins over everything else. |
| macOS permissions | Accessibility and Screen Recording, granted by the person in System Settings to the helper. |
| Helper | The signed Rome app that holds the macOS permissions and carries out actions. |
| Host | The program that connects the Mac to Rome and starts the helper: the Rome Mac app or `rome-node connect`. |
| Session | The time from the first window call until the helper exits. |
| Stop | Ending the session from the menu bar and pausing Computer Use. |
| Resume | Turning a paused Computer Use back on from the menu bar. |
| Refused | The answer to a call that cannot run, with its reason. |

## Constraints

- **Stop holds until the person presses Resume.** Case: the person presses Stop while the agent is clicking through a form. The agent's next click is refused with `stopped`, and so is every later call from any chat or Rome instance, until the person presses Resume. Case: the Mac reconnects to Rome while paused. The pause stays. Case: the paused helper that shows Resume exits. The next call starts it again and is still refused.
- **Nobody approves a call.** Case: an agent lists the windows of a Mac where both permissions are granted. The call answers with the windows, and nothing appears on the Mac except the menu bar item.
- **Every call answers at once.** Case: the Mac is asleep. The call is refused with `target_unavailable`, and the agent tells the person. No turn waits, and nothing wakes it later.
- **One Rome instance holds a Mac's session at a time.** Case: two instances call within a second. One starts the session, and the other gets `busy`.
- **A screenshot is not kept by Rome.** The helper and the host keep no copy, and the audit logs keep the action ids, never the content. Not yet true: the agent's trace keeps an image the agent reads (#3107).

## Behavior at the edges

1. **Any agent with a shell that reaches the Mac can use Computer Use, as it can use `exec`.** That includes a task chat, a routine and a woken `defer`. The device switch decides for all of them at once.
2. **`system:run_on_device` and `core:device_run` refuse `computer.*`** and point to `rome-node device run`, so every call takes the one path.
3. **A screenshot needs binary output.** Without `--output`, observe with a screenshot is refused with `screenshot_requires_binary`.
4. **The host forgets a pause when it restarts.** Restarting the Rome Mac app or `rome-node connect` turns Computer Use back on.

## What it uses

- **macOS.** The helper holds Accessibility and Screen Recording to read windows and send input, and shows the menu bar item with Stop or Resume.
- **The device connection** ([Rome Node](../rome-node.md)). Calls and answers travel over the Mac's connection to a Rome instance.

## Design decisions

### Chosen

- **One path: the agent calls the Mac with `rome-node`.** Core forwards nothing of its own. See [the ADR](../adrs/agents-drive-computer-use-through-rome-node.md).
- **No approval.** The macOS permissions are the person's opt-in, and the device switch turns everything off at once.
- **Stop pauses until Resume, on the Mac.** The pause lives where the person pressed Stop, so it needs no message from the person and no copy in Core.
- **An idle limit.** The session ends after 30 minutes without a window call, so the menu bar item does not stay after work ends.
- **The helper sizes the screenshot.** It captures at most 1568 pixels on the longest edge, so the agent reads the file as is and no step in between resizes it.

### Decided against

- **Approving each chat or each app on the Mac.** It asked the person to judge a chat they could not see from the Mac, and it needed a copy of the approval in every layer, where the bugs between copies kept appearing.
- **A Core tool that checks the chat, the turn and the role before it forwards a call.** A shell with the instance's credentials reaches the same Mac host without it, so the checks bound nothing.
- **Lifting Stop with the person's next message.** Core would have to stamp each message with the Mac's stop mark and send it with each call, which brings back a Core broker.
- **Waking the turn when the Mac is ready.** With no approval, nothing remains to wait for.

### Accepted limits

- **Whoever can run `rome-node device run` on the Rome host can use Computer Use.** It is the same reach as `exec`, which can already run any program on the Mac.
- **The agent may act while nobody is at the Mac.** The person sees afterwards what happened, in the menu bar and the audit log.
- **A pause ends when the host restarts.** The host keeps it in memory.
- **The trace can keep a screenshot the agent reads.** Until #3107 is fixed, the agent deletes the file, and the trace keeps the image it read.

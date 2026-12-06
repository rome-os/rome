# Computer Use

## Purpose

Computer Use lets an agent in a guardian's chat see and operate windows on the guardian's Mac. The person at the Mac decides whether this happens, how long it lasts, and which apps it may touch. They can stop it at any moment.

## Concepts

**What lets Rome act on a Mac at all?** Two settings, owned by different parties. The **Computer Use switch** belongs to the device: while it is off, Rome never acts on this Mac. **macOS permissions** belong to macOS: Accessibility lets the helper send input, and Screen Recording lets it read the screen. The **helper** is the signed Rome Computer Use app that holds those permissions and carries out every action. Either setting can be changed at any time outside Rome, in the Mac app or in System Settings.

**Who asks, and who says yes?** An agent asks from one **chat**. Only a guardian-exclusive chat may ask (see [Access](access.md)). The request shows a **prompt** on the Mac that names the chat and the Rome instance. The person at the Mac answers it, never someone in the chat. **Allow** starts a **lease**. **Deny** ends the request, and the same chat enters a **cooldown** during which it cannot prompt again.

**How long does a lease last?** A lease lasts while the agent keeps working. It ends after 30 minutes without an action, after 4 hours in total, or earlier when the person stops it, a macOS permission is taken away, or the Computer Use switch is turned off. A Mac has one lease at a time, held by one chat. Another chat that asks meanwhile is told the Mac is **busy** and which chat holds it.

**Which apps may the agent touch?** Within a lease, the first action on an app asks on the Mac again: for this lease only, always, or not at all. Apps answered with "always" form the **always-allowed apps** list, which the person can review and change on the Mac's settings page. Some apps are **blocked** and never asked about: Rome itself and its helper, the Privacy & Security panes of System Settings, Keychain Access, password managers, macOS security prompts, and Terminal, because Rome runs commands through the device's command channel instead. Some apps are **warned**: the prompt for Finder and the rest of System Settings says what the agent could change there.

**How does the person see and stop it?** While a lease is active, the menu bar shows that Rome is in control, and a mark on the controlled window shows which window it is. Pressing Esc while the agent acts **stops** the lease, and the Esc press never reaches the app. The menu bar offers Stop as well.

**What does the agent get back?** **Observe** returns a window's content, as accessibility text and optionally as a **screenshot**. A screenshot goes to the model for the current turn only. Each **action** returns its **effect**: whether the change was seen to happen, could not be checked, seems to have done nothing, or was refused.

**How does the chat show progress?** The chat shows a **card** for the request. It shows what the helper last reported: waiting for the person, waiting for a macOS permission, active, or ended and why.

| Word | What it is |
| --- | --- |
| Computer Use switch | The device's setting that allows or forbids Computer Use on this Mac. Off wins over everything else. |
| macOS permissions | Accessibility and Screen Recording, granted by the person in System Settings to the helper. |
| Helper | The signed Rome app on the Mac that holds the macOS permissions, shows the prompts, and carries out actions. |
| Request | One chat's ask to use this Mac. It ends allowed, denied, timed out, cancelled, or refused. |
| Prompt | The window on the Mac where the person allows or denies a request or an app. It names the asking chat and instance. |
| Lease | The time during which one chat may act on this Mac. It ends after 30 minutes idle, 4 hours in total, a stop, a lost permission, or the switch turning off. |
| Busy | The answer to a chat that asks while another chat holds the lease. It names the holder. |
| Cooldown | 10 minutes after a deny, during which the same chat's requests are refused without a prompt. |
| Always-allowed apps | Apps the person allowed for every future lease. The person can remove any of them. |
| Blocked app | An app the agent can never act on. |
| Stop | Ending the lease from the Mac: Esc while the agent acts, or Stop in the menu bar. |
| Effect | What an action reports back: confirmed, unverifiable, seems to have done nothing, or refused. |
| Card | The chat message that follows one request. |

## Constraints

- **Once a lease ends, no further action runs.** This holds whichever way it ended: a stop, a deny, the switch turning off, an idle or total timeout, or a macOS permission taken away by any means. The card stops showing the lease as active within 10 seconds. Case: the person deletes the helper from the Accessibility list with `tccutil reset`, and the agent's next key press is refused instead of being reported as sent. Not yet true: a deleted grant goes undetected until the next request (#3083).
- **A no beats a yes, in a fixed order.** The order is: the switch is off, then a macOS permission is missing, then a deny or cooldown, then a blocked app, then the lease. An earlier step always wins. An answer that arrives after the person said no never turns it into a yes. Case: the person turns the switch off while a prompt is open, then clicks Allow, and the request stays refused. Not yet true: a late approval can overwrite an explicit opt-out.
- **Every request ends.** A request reaches an end within a known time even when the turn stops, Core restarts, or the Mac disconnects. The card then shows that end. Case: the guardian stops the turn while the prompt is open, and the prompt closes and other chats are no longer told the Mac is busy. Not yet true: a stopped turn leaves the request pending, and a Core restart leaves its card waiting.
- **An action says what happened, not only that it was sent.** Case: macOS silently drops a click because a permission was just taken away, and the action reports that it seems to have done nothing, not that it succeeded. Not yet true.
- **A screenshot is never stored.** No copy outlives the turn that asked for it: not in the chat, the agent's trace, a tool's result file, or a log. Case: the agent observes with a screenshot and then reads a file the model provider saved, and still no image bytes stay on disk after the turn. Not yet true (#3107).
- **Only the asking chat learns how its request went.** Whether it was allowed, which permissions are missing, and the request's references stay with that chat and the people allowed into it. Case: a member invited after the approval opens the chat and sees that a request happened, but not its details. Not yet true (#3108).
- **One chat holds a Mac at a time.** Case: two chats ask within a second, one gets the prompt, and the other is told the Mac is busy and by which chat. Not yet true: each chat can hold its own approval at the same time.
- **Only Rome's own signed programs can drive the helper.** Case: another program running as the same macOS user connects to the helper's socket and is refused before it can send anything. Not yet true: the host does not check who is on the other end.

## Behavior at the edges

1. **`system:use_computer` asks for, uses, and ends a lease on behalf of the live guardian turn's chat.** Any other caller is refused before the Mac is contacted. Partly checked: tests cover a shared dashboard and a member-readable chat, and none covers a routine or hook acting alone.
2. **A request answers with a status the agent can act on.** The status is waiting for the person, waiting for a macOS permission, active, busy (naming the holder), denied recently, refused (naming the reason), or ended (naming the reason). Not yet true: busy does not name the holder, and denied recently does not exist.
3. **Each status carries a revision from the helper, and a higher revision always replaces a lower one.** This holds in Core, on the card, and in every Mac app surface, whatever the two statuses are. Not yet true: the card keeps a lower-revision "authorized" over a newer revoke.
4. **The helper reports a change of the switch, a macOS permission, or the lease without being asked.** Remote surfaces mirror the latest report and say when it is stale. They never work out access on their own. Not yet true: the host probes on its own, and onboarding, the settings page, the card, and the menu bar each derive the state separately.
5. **An action returns its effect.** A refused action names the step of the order above that refused it. Not yet true: actions report only whether input was sent.
6. **Observe returns a screenshot inline to the model, and nowhere else.** Partly checked: the observe result itself is checked, and copies that other tools write are not (#3107).
7. **Esc while the agent acts, and Stop in the menu bar, end the lease within one action.** Not yet true: there is no Esc stop.

## What it uses

- **macOS.** The helper holds Accessibility and Screen Recording to read windows and send input. It also reads the app list and window order to apply app tiers and to name a window that is in the way.
- **The device connection** ([Rome Node](../rome-node.md)). Requests, statuses, and actions travel over the Mac's connection to this Rome. A reconnect ends the request in flight.
- **[Access](access.md).** It decides whether the chat is guardian-exclusive and who may read the chat's messages.
- **Chats.** The card is a message in the asking chat.
- **Routines.** A turn that waits for the person resumes through a routine bound to the request.

## Design decisions

### Chosen

- **The helper decides, and everyone else mirrors it.** Each fact has exactly one owner. The helper owns the macOS permissions, the switch as the Mac applies it, the lease, and app answers. Core, the card, and the Mac app keep the helper's latest revisioned report and never move a status toward "allowed" on their own. See [the ADR](../adrs/the-mac-helper-decides-computer-use-access.md).
- **A lease per Mac, with an idle timeout and a total cap.** A fixed five-minute window ran out in the middle of tasks. Separate approvals per chat let several chats hold one Mac at the same time.
- **App approval on the Mac, in app terms.** People decide about "Calculator" more easily than about "this chat for five minutes", and an app list can be reviewed later.
- **A permission check that cannot be fooled by caching.** `AXIsProcessTrusted` keeps answering yes after a grant is deleted. The helper re-checks when macOS signals a permission change, on a heartbeat, and before input. It decides with a probe that actually exercises the permission. Not yet true.
- **Read back after acting.** macOS drops input silently when a permission is gone, so "sent" says nothing. The helper reads the target's state after an action to report its effect. Not yet true.

### Decided against

- **Approving in the chat or the dashboard.** The person asking and the person at the Mac can differ, and injected content can drive a chat. Only the Mac can tell that someone is present.
- **A separate macOS user or a virtual machine for the agent.** It would leave out the guardian's own apps and signed-in sessions, which are the reason to use their Mac.
- **Storing screenshots for review or debugging.** Shipped products keep them with the conversation. Rome promises not to, because a Mac screen shows things nobody chose to share.

### Accepted limits

- **A change reaches remote surfaces with a delay.** The Mac enforces it at once, and the card may show the old status for up to 10 seconds.
- **The permission-change signals from macOS are undocumented.** The helper uses them only to know when to probe again, never as the answer.
- **One lease per Mac means a second chat waits.** It gets busy with the holder's name and can ask again later.

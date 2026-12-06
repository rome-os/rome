# Computer Use

## Purpose

Computer Use lets an agent in a guardian's chat see and operate windows on the guardian's Mac. The person at the Mac decides whether this happens, how long it lasts, and which apps it may touch, and can stop it at any moment.

## Concepts

**What lets Rome act on a Mac at all?** Two settings, owned by different parties.
- The **Computer Use switch** belongs to the device. While it is off, Rome never acts on this Mac.
- **macOS permissions** belong to macOS. Accessibility lets Rome send input, and Screen Recording lets it read the screen.

The **helper** is the signed Rome Computer Use app that holds those permissions and carries out every action. The person can change either setting at any time outside Rome, in the Mac app or in System Settings.

**Who asks, and who says yes?** An agent asks from one [guardian-exclusive chat](../domains/chats.md), during a live guardian turn. The **request** shows a **prompt** on the Mac that names the chat and the Rome instance, and the person at the Mac answers it. **Allow** starts a **lease**. **Deny** ends the request, and the same chat then waits out a **cooldown** before it can prompt again. Not yet true: there is no cooldown.

**How long does a lease last?** A lease ends in any of these cases:
- 30 minutes pass without a successful observe or input. Polling and the model's thinking time do not count as activity.
- 4 hours pass in total.
- The person stops it.
- A macOS permission is taken away.
- The switch is turned off.
- The Mac sleeps, or loses its connection to the asking chat's Rome instance. A connection to another instance dropping does not end it.
- The helper restarts.

A lease is usable only over the connection whose request the person allowed. Any other admitted client gets busy. Getting a permission back does not revive the lease. A new lease needs the person's approval again. Not yet true: a lease is a fixed five minutes, and a redeemed grant survives a permission's loss and return.

**Can two chats use the Mac at once?** No. Each macOS user on a Mac has one slot, shared by every Rome instance that user's session is connected to. It is taken from the moment a prompt opens until the request ends without a lease, or its lease ends. Any other chat that asks meanwhile gets **busy**, with nothing about the holder. The Mac shows the holder locally. Not yet true: only requests through one connection share a slot.

**Which apps may the agent touch?** Before the agent can see a window's content or send it input, the helper checks the window's app.
- **Blocked apps** are never offered. They are Rome and its helper, the Privacy & Security panes of System Settings, Keychain Access, password managers, macOS security prompts, and Terminal, because Rome runs commands through the device's command channel instead.
- Every other app asks on the Mac the first time in a lease: this lease, always, or not at all. **Warned apps** ask with a note on what the agent could change there. Warned apps are Finder and the rest of System Settings.
- Apps answered "always" form the **always-allowed apps** list, which the person can review and change on the Mac's settings page. A blocked app or pane wins over the list, for example when an always-allowed System Settings window switches to Privacy & Security.
- Refusing one app refuses only that app for the rest of the lease.

Not yet true: no app is asked about, blocked, or warned.

**How does the person see and stop it?** While a lease is active, the menu bar shows that Rome is in control, offers Stop, and a mark on the controlled window shows which window it is. A physical Esc press while the agent's input is in flight also **stops** the lease, and that press never reaches the app. Outside that moment, Esc behaves as usual. Not yet true: Esc does not stop.

**What does the agent get back?** **Observe** returns a window's content as accessibility text and, when asked, a **screenshot**. A screenshot is meant for the model's current turn only. Each **action** returns its **effect**: confirmed, unverifiable, seems to have done nothing, or refused. Not yet true: an action reports only whether its input was sent.

**How does the chat show progress?** A request that makes the turn wait shows a **card** in the asking chat. The card shows the helper's last report: waiting for the person, waiting for a macOS permission, active, ended and why, or unknown when the Mac has not confirmed the state recently. Not yet true: the card has no unknown state.

| Word | What it is |
| --- | --- |
| Computer Use switch | The device's setting that allows or forbids Computer Use on this Mac. Off wins over everything else. |
| macOS permissions | Accessibility and Screen Recording, granted by the person in System Settings to the helper. |
| Helper | The signed Rome app on the Mac that holds the macOS permissions, shows the prompts, and carries out actions. |
| Request | One chat's ask to use this Mac. It ends allowed, denied, timed out, cancelled, or refused. |
| Prompt | The window on the Mac where the person allows or denies a request or an app. It names the asking chat and instance. |
| Lease | The time during which one chat may act on this Mac. It begins at Allow and ends after 30 idle minutes or 4 hours, or earlier for the reasons above. |
| Busy | The answer to a chat that asks while the Mac's slot is taken. |
| Cooldown | The 10 minutes after a deny during which the same chat's requests are refused without a prompt. |
| Blocked app | An app or pane the agent can never see into or act on. |
| Warned app | An app whose prompt explains what the agent could change there. |
| Always-allowed apps | Apps the person allowed for every future lease, until they remove them. |
| Stop | Ending the lease from the Mac: Stop in the menu bar, or Esc while the agent's input is in flight. |
| Effect | What an action reports back. |
| Card | The chat message that follows a request the turn waits on. |

## Constraints

- **Once a lease ends, no further action runs.** This holds whichever way the lease ended, including a macOS permission removed by any means. The card shows the change within 10 seconds, or shows unknown. Case: the person deletes the helper from the Accessibility list with `tccutil reset`, and the agent's next key press is refused instead of reported as sent. Not yet true: a deleted grant goes undetected until the next request (#3083).
- **A no beats a yes, in a fixed order.** The order is: the switch is off, a macOS permission is missing, a deny or cooldown, a blocked app, then the lease. An earlier step always wins, and an answer that arrives after a no never turns it into a yes. Case: the person turns the switch off while a prompt is open, then clicks Allow, and the request stays refused. Not yet true: a late approval can overwrite an explicit opt-out.
- **Every request ends.** An unanswered prompt closes after 3 minutes. A wait for a macOS permission ends after 5 minutes. A stopped turn, a Core restart, and a disconnect each end the request at once. The card then shows how it ended. Case: the guardian stops the turn while the prompt is open, and the prompt closes and another chat can ask. Not yet true: a stopped turn leaves the request open, and a Core restart leaves its card waiting.
- **An action says what happened, not only that it was sent.** Case: macOS silently drops a click because a permission was just taken away, and the action reports that it seems to have done nothing. Not yet true.
- **A screenshot is never stored.** No copy outlives the turn that asked for it: not in the chat, the agent's trace, a tool's result file, or a log. Case: the agent observes with a screenshot and then reads the file the model provider saved, and no image bytes remain once the turn ends. Not yet true: the provider's file and the trace of that read keep the image (#3107).
- **Only the asking chat learns how its request went.** Whether it was allowed, which permissions are missing, and the request's references stay with that chat and the people allowed into it when the request was made. Other chats learn only busy. Case: a member invited after the approval opens the chat and sees that a request happened, but not its outcome. Not yet true (#3108).
- **One chat holds a Mac user's slot at a time.** Case: two chats on two Rome instances ask within a second, one gets the prompt, and the other gets busy. Not yet true across connections.
- **Only Rome's own signed programs, and hosts the person approved on the Mac, can drive the helper.** The helper admits any number of connecting processes running as the same macOS user. A process signed by Rome's team is admitted directly. Any other host, such as the `rome-node` CLI running under the person's own `node`, is admitted only after the person approves that host program once on the Mac, and every prompt from it says the host is unverified. Case: a program that Rome did not sign connects as the same macOS user, and the helper asks the person on the Mac, naming it as an unverified host, before it can send anything. Not yet true: the helper admits only the process that launched it, and checks that its signature is valid but not that it is Rome's.

## Behavior at the edges

1. **`system:use_computer` acts only for a live guardian turn in a guardian-exclusive dashboard chat.** That turn may start a request. The routine the request bound may resume it, and nothing else may start or use it. Any other caller is refused before the Mac is contacted. Partly checked: unit tests cover a shared dashboard, a member-readable chat, another routine, and a hook, and no end-to-end run covers a routine or hook.
2. **A request answers with a status the agent can act on.** The statuses are waiting for the person, waiting for a macOS permission, active, busy, denied recently, refused (naming the step of the order that refused), and ended (naming the reason). Not yet true: denied recently does not exist, and refusals do not name their step.
3. **The helper reports a change of the switch, a macOS permission, or the lease without being asked, and repeats its state every 3 seconds while a lease is active.** Each report carries the helper's run, a number that rises across helper restarts, and a revision that rises within that run. A mirror takes a report from a newer run, or from the same run with a higher revision, and ignores the rest. An ended request or lease stays ended whatever arrives later. Core may refuse before contacting the Mac without a report. Not yet true: revisions restart in every helper session with nothing to tell runs apart, nothing repeats while a lease is active, and the card keeps a lower-revision "authorized" over a newer revoke.
4. **A mirror that has not heard from the Mac for 10 seconds while a lease is active shows unknown.** Each Rome instance keeps one mirror per Mac, which its card reads. The Mac app's surfaces read the helper's reports directly, so they work with any number of connected instances or none. Every mirror follows item 3, is fed only by the helper's reports, and never works out access on its own. Not yet true: no surface has an unknown state, and onboarding, the settings page, the card, and the menu bar each work out the state separately.
5. **Observe returns a screenshot inline to the model when asked and within the inline size limit, and nowhere else.** Not yet true (#3107).

## What it uses

- **macOS.** The helper holds Accessibility and Screen Recording to read windows and send input. It also reads the app and window list to apply app tiers and to name a window that is in the way.
- **The device connection** ([Rome Node](../rome-node.md)). Requests, reports, and actions travel over the Mac's connection to a Rome instance. A reconnect ends the request in flight.
- **[Access](access.md).** It decides who may read the asking chat's messages.
- **Chats.** The card is a message in the asking chat.
- **Routines.** A turn that waits for the person resumes through the routine bound to the request.

## Design decisions

### Chosen

- **One long-lived helper per Mac user decides, and everyone else mirrors it.** The helper owns the lease, the slot, the cooldown, and app answers, and it keeps the always-allowed list on disk. Core, the card, and the Mac app keep its latest report and never move a status toward "allowed" on their own. Not yet true: the helper starts per session and exits after it. See [the ADR](../adrs/the-mac-helper-decides-computer-use-access.md).
- **An idle limit plus a total cap.** The idle limit lets an active task continue, and the cap brings the person back to the prompt.
- **Approving apps on the Mac, before any content is read.** A person can decide about "Calculator" more easily than about a chat, and the list can be reviewed later. Checking before observe, and not only before input, keeps a blocked window's content off the screen the agent sees.
- **A permission check that caching cannot fool.** `AXIsProcessTrusted` keeps answering yes after a grant is deleted. The helper re-checks when macOS signals a permission change, on a heartbeat, and before input, and it decides with a probe that exercises the permission. Not yet true.
- **Reading back after acting.** macOS drops input silently when a permission is gone, so "sent" proves nothing.

### Decided against

- **Approving in the chat or the dashboard.** The person asking and the person at the Mac can differ, and injected content can drive a chat. Only the Mac can tell that someone is present.
- **Naming the holder in busy.** It would tell one chat that another chat is using the Mac. The Mac shows the holder to the person instead.
- **A separate macOS user or a virtual machine for the agent.** It would leave out the guardian's own apps and signed-in sessions, which are the reason to use their Mac.
- **Storing screenshots for review or debugging.** Shipped products keep them with the conversation. Rome does not, because a Mac screen shows things nobody chose to share.

### Accepted limits

- **A remote surface can lag the Mac by up to 10 seconds.** The Mac enforces a change at once.
- **The permission-change signals from macOS are undocumented.** The helper uses them only to know when to probe again, never as the answer.
- **A second chat waits.** It gets busy and can ask again later.
- **An approved unsigned host can be imitated.** Any program the same macOS user runs can start the same `node` the person approved. Rome keeps the CLI host for people who do not run the Mac app, and its prompts always say the host is unverified.

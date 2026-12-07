# Computer Use

## Purpose

Computer Use lets an agent in a guardian's chat see and operate windows on the guardian's Mac. The person who owns the Mac decides whether Rome may act on it at all, and can stop it at any moment.

## Concepts

**What lets Rome act on a Mac at all?** Two settings, owned by different parties.
- The **device switch** belongs to the device. It turns every remote action on this Mac on or off, Computer Use among them, and is kept in the Rome Mac app's settings as "Computer use" (for `rome-node`, "Allow remote execution" in its Web UI). While it is off, the Mac runs a limited host that refuses every action, and Rome never acts on this Mac.
- **macOS permissions** belong to macOS. Accessibility lets Rome send input, and Screen Recording lets it read the screen. Granting them to the helper is how the person turns Computer Use on. There is no other opt-in.

The **helper** is the signed Rome Computer Use app that holds those permissions and carries out every action. Each Mac user has one copy of it and one running helper. The person can change either setting at any time outside Rome, in the Mac app or in System Settings.

**Which programs may use the helper?** A **caller** is the program on the Mac that connects to the helper and passes on a chat's calls. The Rome Mac app is admitted directly. Any other caller, such as the `rome-node` command line, is admitted only while **Allow any caller** is on. The first time such a caller connects, macOS asks the person for Touch ID or their login password. The question names the program that connected and says that every program the person runs will be able to use Computer Use. If they confirm, Allow any caller stays on until they turn it off. If they cancel, the caller is refused and the helper does not ask again by itself. The person can turn it on later from the Mac app's settings, or with the command line, which asks for Touch ID or the password again. After a cancel, a connection never raises the question again. Only an explicit request can, and a request from a program that is not admitted raises it at most once every 10 minutes, counted for the whole helper and not per program, so programs cannot take turns asking until the person gives in. The Mac app's own settings page has no such limit.

**Who may ask?** An agent uses Computer Use from one [guardian-exclusive chat](../domains/chats.md), during a live guardian turn. Nobody approves a chat or an app.

**When may a chat act, and for how long?** A chat holds a **lease** from its first call that touches a window. Only one chat holds the lease of a Mac user at a time. A lease belongs to the connection and the chat that started it, and a call from any other connection or chat gets busy, even if it names the holder's chat. Another chat that calls meanwhile gets **busy**, with nothing about the holder. A lease ends in any of these cases:
- 30 minutes pass without a successful observe or action. Polling and the model's thinking time do not count as activity.
- 4 hours pass since the first lease after the newest guardian message the turn has taken in.
- The agent releases it.
- The person presses Stop.
- A macOS permission is taken away.
- The Mac sleeps, or loses its connection to the chat's Rome instance. Turning the device switch off is such a loss: the limited host has no connection to the helper.
- The helper restarts.

The helper sets a new **stop mark** when the person presses Stop and every time the helper starts. A stop mark is random and never reused, so a restarted helper never brings back an earlier mark. Core stamps each guardian message with the stop mark it holds for this Mac when the message arrives, and each call carries the mark of the newest guardian message its turn has taken in. A turn can take in messages while it runs and can start from a message that waited in the queue, so the mark follows the person's messages, not the turns. A lease starts only for a call that carries the current stop mark, so after Stop, or after the helper restarts, the person's next message is needed before any chat can use the Mac again. Core follows each connected Mac's mark from the moment it reaches the Mac, and asks again within seconds while the Mac's helper is still starting. A message that reached Core before Core held a mark for this Mac carries none. The helper refuses its calls as restarted, after any earlier refusal in the order, and Core says that the message came before Rome heard from the Mac. The 4-hour cap counts from the first lease after the newest guardian message the turn has taken in. Once it passes, no lease starts again until the person sends another message, whether that message starts a new turn or is taken into the running one. A lease that ended for any other reason can start again on the next call of the same turn, once the gates allow it.

**Which apps may the agent touch?** Every app except the **blocked apps**, which the agent can never see into or act on. They are Rome and its helper, Rome's own web pages in any browser, iPhone Mirroring, which reaches Rome's iOS app signed in as the guardian, the Privacy & Security panes of System Settings, Keychain Access, password managers, macOS security prompts, and terminal apps such as Terminal and iTerm, because Rome runs commands through the device's command channel instead. The helper checks a window's app before reading its content and before sending it input, and for a browser window it also checks the page's address. A blocked Rome page matters because it is usually signed in as the guardian, so an agent could otherwise write guardian messages that restart its own 4-hour cap.

**How does the person see and stop it?** While a lease is active, the menu bar shows that Rome is in control and offers **Stop**.

**What does the agent get back?** Every call answers at once. **Observe** returns a window's content as accessibility text and, when asked, a **screenshot**, which is meant for the model's current turn only. A call that cannot run is **refused**, and the refusal names its reason: the caller is not admitted, the device switch is off, the person stopped Computer Use, the helper restarted since the newest guardian message the turn has taken in, a macOS permission is missing, the app is blocked, the Mac is busy, or the lease ended and why. After stopped, restarted or the 4-hour cap, the agent asks the person to send a new message. A caller that is not admitted learns nothing else. When a macOS permission is missing, the helper also opens the setup guide on the Mac, once per lease attempt, and only for a call that would otherwise start a lease.

| Word | What it is |
| --- | --- |
| Device switch | The device's setting, kept in the Rome Mac app's settings, that turns every remote action on this Mac on or off. Off wins over everything else. |
| macOS permissions | Accessibility and Screen Recording, granted by the person in System Settings to the helper. |
| Helper | The signed Rome app on the Mac that holds the macOS permissions and carries out actions. One per Mac user. |
| Caller | The program on the Mac that passes a chat's calls to the helper: the Rome Mac app or the `rome-node` command line. |
| Allow any caller | The helper's setting that admits callers other than the Rome Mac app. Turned on with Touch ID or the login password, off until the person turns it on. |
| Lease | The time during which one chat may act on this Mac user's session. It begins at the chat's first call that touches a window and ends after 30 idle minutes or 4 hours, or earlier for the reasons above. |
| Busy | The answer to a chat that calls while another chat holds the lease. |
| Blocked app | An app or pane the agent can never see into or act on. |
| Stop | Ending the lease from the Mac's menu bar. |
| Refused | The answer to a call that cannot run, with its reason. |

## Constraints

- **Once a lease ends, no further action runs.** This holds whichever way the lease ended, including a macOS permission removed by any means. Case: the person deletes the helper from the Accessibility list with `tccutil reset`, and the agent's next key press is refused instead of reported as sent. Not yet true: a deleted grant goes undetected until the next session (#3083).
- **Stop holds until the person speaks again.** Case: the person presses Stop while the agent is clicking through a form. The agent's next click, in the same turn, is refused with the reason stopped, and so is a call from another chat whose newest message came before the Stop. A message the person sent before the Stop that waited in the queue starts its turn afterwards and is still refused. The person's next message in the chat may use the Mac again, whether it starts a new turn or is taken into the running one. Case: while Allow any caller is off, the stopped agent kills the helper through the device's command channel. The helper starts again with a new stop mark, and the same turn's next call is still refused. While Allow any caller is on, Stop binds only calls that come through Core (see Accepted limits).
- **A refusal follows a fixed order.** The order is: the caller is not admitted, the device switch is off, the person stopped Computer Use or the helper restarted, a macOS permission is missing, the app is blocked, the 4-hour cap passed since the newest guardian message the turn has taken in, then busy. The earliest reason that applies is the one reported, so a caller that is not admitted learns nothing about the permissions and cannot open the setup guide. Case: with the device switch off and Screen Recording missing, the agent is told the device switch is off, so it does not send the person to System Settings for nothing.
- **Only the Rome Mac app, or any caller while Allow any caller is on, can drive the helper.** Allow any caller turns on only through macOS's own authentication, which no other program can answer for the person. Case: a script started by the same macOS user connects while Allow any caller is off, macOS asks for Touch ID, and the person cancels. The script is refused, and its next connection is refused without asking. Case: a script runs the Rome Mac app's own binary as plain Node, and is refused because the app cannot run that way. Not yet true: the Mac app can run as plain Node until its build sets the fuses (#3133).
- **The Rome Mac app passes on calls only from the Rome instances the person connected it to.** A packaged app runs only its own code, and it takes the Rome Cloud origin and its instances from its build and the person's sign-in, never from environment variables, launch arguments, or files another program can change. Otherwise a program of the same user could restart the signed app pointed at a server it runs, and drive the helper through it. Case: a script relaunches the Mac app with an origin override in its environment, and the app ignores the override and connects to Rome Cloud. Not yet true: a packaged app honors the origin override in its environment, and it can run as plain Node (#3133).
- **One chat holds a Mac user's lease at a time.** Case: two chats on two Rome instances call within a second. One gets the lease, and the other gets busy.
- **A screenshot is never stored.** No copy outlives the turn that asked for it: not in the chat, the agent's trace, a tool's result file, or a log. Case: the agent observes with a screenshot and then reads the file the model provider saved, and no image bytes remain once the turn ends. Not yet true (#3107).

## Behavior at the edges

1. **`system:use_computer` acts only for a live guardian turn in a guardian-exclusive dashboard chat.** Any other use in Core, such as a routine, a hook or a shared chat, is refused before the Mac is contacted. Partly checked: unit tests cover a shared dashboard, a member-readable chat, another routine, and a hook, and no end-to-end run covers a routine or hook.
2. **Every call answers with a status the agent can act on, without waiting.** The status is active, or refused with its reason. Busy and an ended lease are reasons like the others, in the order of the refusal constraint.
3. **The helper and its callers state a protocol version, and a mismatch is refused with what to update.** The Rome Mac app and the command line share one helper, so an older caller can meet a newer helper, and Core can be older or newer than the Mac.
4. **Observe returns a screenshot inline to the model when asked and within the inline size limit, and nowhere else.** Not yet true (#3107).
5. **Every call carries its chat, its guardian turn, the newest guardian message that turn has taken in, and that message's stop mark, and arrives over its Rome instance's own connection.** The helper restarts the 4-hour cap when the message changes, and checks the stop mark against its current one. The helper sends its current stop mark to every connected instance when the mark changes and on every new connection. A mark equal to the one Core already holds changes nothing, so a reconnect does not refuse turns in progress. Core keeps the latest mark per Mac and stamps each guardian message with it on arrival, so the comparison uses Core's own clock and never the Mac's.

## What it uses

- **macOS.**
  - The helper holds Accessibility and Screen Recording to read windows and send input.
  - It reads the app and window list to apply the blocked apps.
  - It uses LocalAuthentication to confirm Allow any caller.
  - It uses the code signature of a connecting program to recognize the Rome Mac app: the app's identifier together with Rome's team and an admission marker in the app's signed Info.plist, never the team alone, since the app's helper processes and other Rome tools carry the same team.
- **The device connection** ([Rome Node](../rome-node.md)). Calls and answers travel over the Mac's connection to a Rome instance.
- **[Access](access.md).** It decides who may read the asking chat's messages.

## Design decisions

### Chosen

- **One long-lived helper per Mac user decides, from its own state.** It owns the lease, the slot, and Allow any caller, and it answers every call. Core keeps no copy of that state, only the latest stop mark of each Mac, to stamp guardian messages. The mark can only make a call refused, never allowed. See [the ADR](../adrs/the-mac-helper-decides-computer-use-access.md).
- **One copy of the helper, upgraded and never downgraded.** The Mac app and the command line both copy their bundled helper to the same place and start that copy, and a copy is replaced only by a higher build. They take a lock file in that folder from comparing builds until the copy is in place, so two installs at once cannot downgrade each other. Both run the copy as the same per-user launch agent, which they install with `launchctl`. `SMAppService` cannot do it, because it launches only programs inside the calling app's bundle, and the helper runs from the copy both share.
- **An old signed Mac app cannot pass for a new one.** Every Rome Mac app that already shipped carries Rome's signature, so an identifier and a team alone would admit it. A Mac app is admitted only when its signed Info.plist carries the current admission marker. Builds made before the fuses lack it, and raising the marker retires a later build found unsafe.
- **The helper keeps its bundle identifier.** The person's macOS permissions stay with it across updates, so no update asks them to grant Accessibility and Screen Recording again. The cost is under Accepted limits.
- **Allow any caller is confirmed by macOS.** A window that Rome draws can be answered by any program the same user runs. The system's authentication cannot.
- **The signed Mac app cannot be borrowed.** Its build turns off the Electron fuses that let it run as plain Node or take `NODE_OPTIONS` and `--inspect`, turns on the fuses that load only its own, integrity-checked app archive, and a packaged app refuses `--remote-debugging-port`. Library validation stays on, and every bundled native module is signed by Rome's team. Otherwise any program could start Rome's binary with its own script and pass the signature check, which is how Codex's signed REPL is borrowed. Not yet true: the build sets no fuses, and library validation is off (#3133).
- **A setting that opens access is stored where only Rome's signature can change it.** Allow any caller is the helper's only setting. It lives in the data-protection keychain under Rome's access group, not in a file the user owns and not in the login keychain, where any program of that user could delete the item and create a new one that reads on. A missing or unreadable item reads as off. Turning it off needs no check.
- **Granting the macOS permissions is the opt-in.** The helper has no switch of its own. A second switch next to the device switch and the permissions would be one more copy of the person's choice to keep in step.
- **An idle limit plus a total cap per turn.** The idle limit lets an active task continue. The cap counts from the first lease after the newest guardian message the turn has taken in, so releasing and taking the lease again does not restart it, a new message from the person does, and it ends work nobody is watching.
- **Stop is ordered by a mark from the helper, not by clocks.** The Mac's clock and the instance's clock can differ. The helper only compares marks, and Core stamps each guardian message with the mark it holds on arrival, so no clocks are compared and a message Core received before the Stop reached it cannot pass for one received after. A helper start sets a new mark too, so restarting the helper does not clear a Stop.
- **A permission check that caching cannot fool.** `AXIsProcessTrusted` keeps answering yes after a grant is deleted. The helper re-checks when macOS signals a permission change, on a heartbeat, and before input, and it decides with a probe that exercises the permission. Not yet true (#3083).

### Decided against

- **Approving each chat on the Mac.** It asked the person to judge a chat they could not see from the Mac, and it needed a copy of the approval in every layer, where the bugs between copies kept appearing.
- **Approving each app.** In practice it is answered once with "always" or approved automatically by a permissive setting, and it adds a prompt for every new app. A fixed list of blocked apps keeps the dangerous ones out.
- **Letting the caller show the approval question.** Codex Computer Use asks its caller to show the question, and the caller answers it. A plain script that starts Codex's signed REPL answers it for itself and operates another app. A question must come from the helper or from macOS.
- **A key pair for each caller.** A program run by the same macOS user can read whatever key the caller can read, so the key proves an installation, not a program.
- **A signed copy of Node for the command line.** A signed interpreter runs whatever script it is given, as Codex's signed REPL shows.
- **A separate macOS user or a virtual machine for the agent.** It would leave out the guardian's own apps and signed-in sessions, which are the reason to use their Mac.
- **Storing screenshots for review or debugging.** A Mac screen shows things nobody chose to share.

### Accepted limits

- **Once Allow any caller is on, any program the same macOS user runs can use Computer Use.** macOS does not separate programs of one user, and turning it on is the person's choice to accept that. It includes a script the agent itself runs through the device's command channel. Such a script is admitted and gets the current stop mark, so Stop and the 4-hour cap bind only calls that come through Core.
- **A caller trusts the socket's folder, not the program behind the socket.** The `rome-node` command line runs on Node, which cannot read a Unix socket peer's process. It checks the signature of the helper that launchd runs and that the socket's folder belongs to the person with mode 0700. A program of the same user that replaces the socket can then answer that caller with made-up results. It gains no access to the Mac, because only the helper holds the macOS permissions.
- **With command execution on, Stop and the 4-hour cap hold only as far as the command channel is limited.** Both assume the agent cannot write the person's messages. Through the device's `exec` command channel, the agent can use the person's browser session, such as its cookies or a signed-in browser profile, to post guardian messages without touching a blocked window.
- **The agent may act while nobody is at the Mac.** The person sees afterwards what happened, in the menu bar and the log.
- **Apps outside the blocked list are open to the agent.** Rome does not ask about each app.
- **A Rome page is recognized only where the browser exposes its address.** A browser that hides the address, or a Rome instance on an address the helper does not know, leaves that page open to the agent.
- **Stop is ordered by when a message reaches Core, not when it was sent.** A message slow to arrive, such as one from a phone during a relay backlog, can reach Core after a Stop and lift it. Comparing send times would bring the clocks back.
- **Helper builds that already shipped keep the person's grants.** They carry the same identifier and team, so macOS grants them the same Accessibility and Screen Recording. Such a build admits whichever program launches it, guarded only by its own consent window. Retiring a helper build later takes a new identifier or a designated requirement that excludes it, and the person grants the permissions again then.
- **The permission-change signals from macOS are undocumented.** The helper uses them only to know when to probe again, never as the answer.
- **A second chat waits.** It gets busy and can call again later.
- **A protocol change refuses the side that is behind.** The Mac app, the command line and Core update on their own schedules, so a mismatch shows as a refusal that names what to update.

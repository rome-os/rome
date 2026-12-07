# The Mac helper decides Computer Use access, with no per-chat or per-app approval

- **Status**: Accepted
- **Date**: 2026-12-07
- **Design**: [Computer Use](../design/computer-use.md)

## Context

Whether a chat may act on a Mac depends on facts that change outside Rome. The person can:
- turn a macOS permission off, or delete it with `tccutil reset`
- turn Computer Use off in the Mac app
- press Stop
- let the Mac sleep

A Mac can also be connected to several Rome instances at once, through the Mac app, the `rome-node` command line, or both.

Rome first asked the person at the Mac to approve each chat, and kept that approval in about eight places:
- macOS
- the helper's parent and worker processes
- the helper's session approval
- the host's session, in a legacy and a scoped form
- the device switch
- Core's request table
- the chat card
- the Mac app's onboarding and settings pages

Each had its own expiry, revoke and restart rules. Two acceptance runs and two code reviews in December 2026 (#2958) found nearly every remaining bug between two of these copies. Examples:
- a card kept "authorized" after a revoke
- a late approval undid an opt-out
- a card waited forever after a Core restart

The approval also asked the person at the Mac to judge a chat they could not see from there.

Checking which program calls the helper cannot stop another program of the same macOS user. Such a program can read any key the caller holds and run any interpreter the caller runs. Codex Computer Use, the usual reference, shows the cost of the common design. In December 2026 a plain script started Codex's signed REPL, received Codex's per-app approval question, answered it itself, and operated Calculator. Codex asks the caller to show that question, and the caller can answer it.

## Decision

macOS owns its permissions, and granting them to the helper is the person's opt-in. The device owns the device switch, which turns every remote action on the Mac on or off. One long-lived helper per Mac user owns everything else about access: the lease, the one-chat slot, and Allow any caller. It answers each call from its own state. Core keeps no copy, except the latest stop mark of each Mac, which it uses only to stamp guardian messages. The signed Rome Mac app may call the helper directly. Any other caller may call it only while Allow any caller is on, which the person turns on through macOS's own authentication. No chat and no app is approved one by one.

## Alternatives

- **Approve each chat on the Mac.** This was the shipped design. Rejected because the approval needed a copy in every layer, and those copies disagreed. It also asked for a judgment the person at the Mac could not make well.
- **Approve each app, as Codex does.** Rejected because in practice it is answered with "always" once, or approved automatically by a permissive setting. Codex also lets the caller answer it. A fixed list of blocked apps keeps the dangerous apps out without a prompt.
- **Core decides, and the helper only executes.** This is the common design for remote agents. Rejected because Core cannot see a permission being deleted, the person pressing Stop, or the Mac sleeping. It would act on stale facts.
- **Admit callers by a key pair each caller keeps.** Rejected because a program of the same macOS user can read whatever key the caller can read, so the key proves an installation, not a program.
- **Ship a signed Node for the command line and admit it by signature.** Rejected because a signed interpreter runs any script it is given, as Codex's signed REPL shows.
- **An approval window drawn by Rome for Allow any caller.** Rejected because any program with Accessibility can click a window Rome draws, while it cannot answer Touch ID or the password prompt.
- **Core signs every call end to end, and the helper trusts calls from instances it knows.** Not chosen now. It would make the program on the Mac irrelevant, but it needs key management in Core and a pairing step on the Mac. It stays open as a later hardening.

## Consequences

- The helper becomes a launch agent with one copy per Mac user. The Mac app and the command line copy their bundled helper to the same place, and only a higher build replaces it. Both install the same launch agent with `launchctl`, not `SMAppService`, which launches only programs inside the calling app's bundle while the helper runs from the shared copy. Hosts connect to that helper instead of starting their own.
- The helper admits a connection by the peer's macOS user, then by the Rome Mac app's code signature or by Allow any caller. The signature checks which program connects, not where its calls come from, so the signed app must keep both under its own control:
  - it runs only its own code: the app's build sets its Electron fuses so the app never runs as plain Node or loads code from outside its bundle. The build does not set them until #3133 lands. Builds made before the fuses carry the same identifier and team, so the helper also requires an admission marker in the app's signed Info.plist. Raising the marker retires a later unsafe build;
  - it passes on calls only from the instances the person connected it to: a packaged app takes its Rome Cloud origin and instances from its build and the person's sign-in, never from environment variables, launch arguments, or files another program can change.
- The helper has no switch of its own. Its only setting, Allow any caller, is stored in the data-protection keychain under Rome's access group, never in a file the user owns or the login keychain, where another program could delete and re-create the item. While the device switch is off, the Mac runs a limited host with no helper connection, and Core reports its calls as `switch_off`.
- Leases start without an approval, so Stop must hold. The helper sets a random, never reused stop mark at each Stop and each start. It sends the mark to every connected instance when it changes and on every connection. Core stamps each guardian message with the mark it holds when the message arrives, and a lease starts only for the current mark. Every call therefore carries its chat, its turn, the newest guardian message the turn has taken in, and that message's mark, since turns take in messages while they run and start from queued ones.
- Core forwards calls and returns the helper's answer. A new surface that shows Computer Use state reads the helper through the Mac app or the `rome-node` command line. It never keeps its own copy or works out state from capabilities, timers, or its own probes.
- The consent prompt, the per-chat approval, Core's request table, the chat card, controller keys, and the legacy session path are removed. A caller and helper on different protocol versions refuse each other and say which side to update.
- The helper keeps its bundle identifier, so the person's macOS permissions survive the change. Helper builds that already shipped therefore keep those permissions too, and admit whichever program launches them, guarded only by their own consent window. Retiring a helper build later takes a new identifier or a designated requirement that excludes it, and one more grant by the person then.
- Once Allow any caller is on, any program of the same macOS user can use Computer Use. That includes a script the agent runs through the device's command channel, so Stop and the 4-hour cap bind only calls that come through Core. The person accepts that when they turn it on.

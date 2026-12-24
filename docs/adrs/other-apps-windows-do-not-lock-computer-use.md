# Other apps' windows do not lock Computer Use

- **Status**: Accepted
- **Date**: 2026-12-24
- **Design**: [Computer Use](../design/computer-use.md)

## Context

The helper refuses every window call and ends its sessions while the Mac is locked. macOS draws the lock screen at the shield level, the window level that `CGShieldingWindowLevel()` returns. Any app can put a window at that level too.

Input methods do. Squirrel and vChewing open the list of candidate words at the shield level or above it, and Baidu Input keeps a window there. Screen tints and remote-control tools also use high levels. A rule that reads such a window as a lock stops the agent on a Mac that is not locked, and ends sessions while a person types.

The helper sends clicks and keys to the target app's process. A window of another app above the target does not receive them.

Codex Computer Use is the reference for this decision. It reads the lock state from the login session and does not treat another app's window as a lock.

## Decision

Only macOS can lock Computer Use: the login session, a sleeping display, the login window, or a system or unidentified window at the screen-saver level or above. Another app's window above the normal level never refuses a call, blocks input or ends a session, whatever its size.

## Alternatives

- **Allow third-party windows up to a fixed area.** Rejected because an input method's window grows while a person types, and no fixed area fits every display.
- **Refuse when third-party windows hide a share of a display or of the target.** Rejected because no share separates a harmless tint from a harmful cover, and input reaches the target under either.
- **Allow named input methods.** Rejected because `~/Library/Input Methods` needs no administrator rights, and the list would miss every app that nobody has reported.
- **Refuse calls under a third-party cover but keep the sessions.** Rejected because a tint that stays on would still block every call.
- **Decide from `CGSSessionScreenIsLocked` alone.** Rejected because the key is undocumented. It can add a refusal, and a missing key does not prove that the Mac is unlocked.

## Consequences

- An open candidate window, a screen tint or a remote-control overlay leaves window calls and sessions working.
- The agent can work in a window that the person cannot see, because another app covers it. This includes a third-party app that imitates a lock screen. The device switch and stopping the turn still stop the agent.
- A new check must not treat a window's level or size as a lock unless macOS owns the window or its owner cannot be identified.
- System alerts, the Dock and notification banners keep their own input rules. So do the target app's own menus and popovers, and ordinary windows of other apps.
- The helper needs no allowlist for remote-control overlays.

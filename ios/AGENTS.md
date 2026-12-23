# ios/

The native iOS app (SwiftUI, iOS 17). It is an Xcode project, not a pnpm workspace member, so `pnpm typecheck` and `pnpm test:unit` never touch it. Screens live in `Rome/Features`, the API client and wire models in `Rome/Networking`, sign-in in `Rome/Auth`, and design tokens in `Rome/Design`.

## Playbook

- Before building, testing or running the app, read [`README.md`](README.md); it covers the simulator, Mac Catalyst, demo data and a local Rome.
- Before designing or changing a screen, read [`DESIGN.md`](DESIGN.md), the interface principles every screen follows.
- Before changing the transcript, a list, a store or anything that runs while a chat streams, read [`PERFORMANCE.md`](PERFORMANCE.md), and measure the change with `ROME_PERF`.
- When changing a screen, run the snapshot pass in [`README.md`](README.md#snapshots) and look at both the light and dark images.
- When reading a new wire field, add it to `Rome/Networking/Models.swift` as optional, so an older server keeps decoding.
- When an iOS change starts calling a server API that the latest server release lacks, add an entry to `Config/pending-minimum.json` in the same PR: `tier`, `reason`, `pr` (this PR's number) and `server` (the server PR as `"#1234"`, or its commit SHA). The tier is `blocking` only when Chat itself (sending, reading, streaming) needs the API, and `background` for any other feature.
- When building a single-select list, use a system `Picker`, or in a `Menu` whose rows need a description, one `Toggle` per row, so every row keeps a column for the check and the text lines up. A list drawn by hand gives every row the same fixed-width slot for the mark, empty on the rows not picked, as `InstancesScreen` does. Never add or drop a view in front of a row's text by whether it is picked. `SingleSelectTests` checks the conversation voice list on the Voice page.
- When adding text, use `romeFont(_:_:)` from `Rome/Design/Typography.swift`, never `.font(.system(size:))`, so it scales with Dynamic Type.
- When adding a color, add its light and dark values to [`../design/colors.json`](../design/colors.json), which Android reads too, and name it in `Palette` (`Rome/Design/Theme.swift`). The values come from the design boards. `LaunchBackground.colorset` holds its own copy of `bg`, because the launch screen is drawn before the app runs.
- When you need the Simulator, boot it headless (`xcrun simctl boot`) and drive and watch it through the Claude app's Simulator panel; don't open Simulator.app (`open -a Simulator`), which pops a window over the user's desktop.
- When building, pass `-derivedDataPath` under `/tmp/rome-*`, as the `README.md` commands do, so a build never lands in `~/Library/Developer/Xcode/DerivedData` under a name nobody can trace back.
- When removing a worktree or archiving a worker, delete its `/tmp/rome-*` build folders and snapshot folders too, and shut down any simulator it booted (`xcrun simctl shutdown all`). Each build folder holds a few hundred MB. Keep `/tmp/rome-device` while the phone build is current, because a reinstall reuses it.
- When adding text, write it in English, following [`docs/ui/VOICE.md`](../docs/ui/VOICE.md), and add its Simplified Chinese to `Rome/Localizable.xcstrings`. `LocalizationTests` fails on a key without zh-Hans text. Build once, then run `xcrun xcstringstool sync` with the build's `.stringsdata` files to list new keys.
- When writing user-facing copy, call the main conversation Chat, never Concierge, in zh-Hans too (Chat, never Concierge or 管家). Code and type names keep Concierge.
- When changing `Rome/Info.plist`, change `Config/Info-Debug.plist` the same way. Debug builds read the second one, which adds plain HTTP to a local Rome; Release must stay HTTPS only.
- When reading the instance's API, rely on it staying backward compatible. The app has two minimum instance versions in `UpdateGate`. Below `blockingMinimumInstanceVersion`, the update page blocks until the instance is updated. Below `minimumInstanceVersion` only, the page asks once and the upgrade runs in the background, as one started from the drawer. At or above both, a newer release is only offered, in a drawer row. Only `Tools/bump-minimum.mjs` changes the two constants, before a TestFlight build ([`README.md`](README.md#release-to-testflight)). A Release archive fails while `Config/pending-minimum.json` has entries. A feature that checks the instance's version itself compares it with its own release, a constant declared beside the minimums in `UpdateGate`, never with a minimum: the app runs below the background minimum while it updates. It reads the release the workspace keeps (`Workspace.release`, an `InstanceRelease`), never `/build-info` on each use: the workspace reads it when the instance opens and each time the live socket is back, and a feature goes by it only once it was read on the current connection.

## Traps

**A WebSocket from `URLSessionWebSocketTask` sends no `Origin`, and the server refuses a cookie session on the socket without one.** The REST calls still work, so the app looks fine but never receives a live event. `APIClient.socketRequest` sets `Origin` to the instance's own origin; keep it.

**The server never announces the guardian's own message on `chat.session:<id>`.** A pending bubble waits for a fetch, not an event. `TranscriptStore` marks it sent when the POST returns and reloads the newest page. A message another device sent comes the same way: every `session_running`, a turn's start as well as its end, reloads the newest page.

**A turn that fails in the middle leaves no reply, only its trace.** The instance stores a model error as a reply (an `error` part) only when the model could not be resolved before the turn ran. A failure after that (a provider limit, a crash) is in the trace message's `turnStatus: "error"` and `terminalError`. `TranscriptBuilder` draws a line from the trace unless a stored error part has the same turn, so a failure never shows twice and never shows nothing.

**A task's question or approval in the Chat is drawn from its part's `card`, never from the task chat.** The instance fills `card` into every `task_chat` part that shows one, each time it hands the message out, and `chat_card_settled` replaces it live (`TaskAskCard`). A part with no `card` (an older instance) draws as one quiet "no longer available" line; there is no paging fallback. Whether a card waits is read from the card alone: no `outcome`, not `expired`, not `closed` (`TaskAskCard.waits`); only the task's newest such card takes an answer (`TaskAskMode`). No task list is read for it. A task card's line says only Working or Needs you, from the chat list (`TaskChatsStore`).

**A stored `approval_card` can still say `pending` after a decision on older instances.** Read `GET /approvals/:id` before offering a decision. For `system:vault_apply`, send the PIN, names and duration to `POST /vault/grants`. Open the dashboard if the preview lacks the scope. Reject needs no PIN.

**Pushing a second task chat over the first reuses the same view.** Its `@State` store keeps the first chat. The route destination sets `.id(chatId)`.

**A literal reaches the catalog only where Swift types it as `LocalizedStringKey` or `String(localized:)`.** `Text("Done")` is looked up; `Text(flag ? "Running" : tone.label)` is a `String` and shows as written, and so does a literal passed to a `String` parameter. Give a view's text parameters the type `LocalizedStringKey`, and wrap literals headed for a `String` in `String(localized:)`.

**A SwiftUI view in a `UIHostingConfiguration` cell does not inherit the SwiftUI environment around the collection view.** The transcript's rows read many environment values (`openTaskChat`, `assetLoader`, `shareTurns`), and they arrive empty in a cell. `TranscriptList` hands `context.environment` to every cell. For the same reason a row cannot read a coordinate space named outside the list; the list reports positions itself, as it does for the unread line.

**A hosted cell's default self-sizing came out a line short for wrapped text.** Rows overlapped the ones below them. `TranscriptCell` measures its content at the list's width itself.

**Message times are whole seconds.** Rows written in the same second tie, so sorting by time alone gives a random order that can change on each load. `TranscriptStore` orders rows the way the server does: by turn, then time, then the order they arrived.

**Two `onGeometryChange` readings of the same type on one view do not both fire.** The second never runs. Read both values in one closure.

**Mac Catalyst runs the app but cannot capture a system sheet.** Snapshot runs draw the Tasks sheet in a stand-in frame; the sheet on a phone is the system one.

**The async forms of `UNUserNotificationCenterDelegate` crash the app when a notification is tapped.** Under Swift 6 the generated thunk returns UIKit's completion off the main thread, and UIKit aborts in `_performBlockAfterCATransactionCommitSynchronizes`. A banner in the foreground still works, so the crash shows only on a tap. `AppDelegate` implements the completion-handler forms on the main actor.

**A simulated push is opened from Notification Center with a swipe to the right, not a tap.** On the simulator a tap on the lock-style list only expands the stack. Pull Notification Center down from the top edge, then swipe the notification right.

**A screen that waits for the live socket to say it is back stays stale when the socket never comes back.** After a return to the foreground the socket may be slow, refused, or a leftover that looks open and delivers nothing; SwiftUI's scene phase may not even report the trip. `AppDelegate` reads UIKit's lifecycle notifications, `ForegroundGate` decides (any background trip, or a second inactive), and `LiveEventsSocket.resume()` asks the chat on screen to refetch right away and rebuilds the socket whether or not it was paused. A chat that comes on screen before the server confirms its topic refetches as it shows. The rest refetch once, as the server confirms each topic, so on a slow link the chat on screen is not queued behind them. Stores share one reload per burst of requests (`resync()`), the first read of a chat opened by a push included. A chat reads its newest page only through `TranscriptStore.refresh`: a turn's end, a send and a stop join the read on its way, or queue one after it, so only one read of the page is ever in flight.

**The swipe home starts on the transcript and reads as a drag away from the bottom.** So does Notification Center pulled down over the app. Rows refetched on return then land below the screen, which looks like a stale chat. `TranscriptList` goes by whether the bottom was on screen when the app resigned active, and a tapped push always shows the newest rows.

**A fling's glide wins over a programmatic scroll.** The tap reaches the button and the scroll starts, but the list keeps decelerating the other way, so a tap mid-glide seems to do nothing. A Simulator tap after a slow drag does not show it; a real fling does. `TranscriptList` stops the deceleration before it scrolls to the bottom or to a quoted message.

**An outer `accessibilityHidden(false)` undoes an inner `accessibilityHidden(true)`.** SwiftUI hands the outer value to every element below, so `.accessibilityHidden(flag)` around a screen shows VoiceOver what the screen hides. Put `.accessibilityElement(children: .contain)` before it, as `MainShell` does for Chat. Setting UIKit's `accessibilityElementsHidden` on a view SwiftUI hosts has no effect either.

**A page that stays mounted keeps its animations running.** Chat stays in the tree, faded out, under the other sections, and a `TimelineView(.animation)` draws every frame there for no one. Pass `paused: offScreen`; see [`PERFORMANCE.md`](PERFORMANCE.md).

**A system switch ignores the Simulator panel's `tap`.** The tap has no duration, and a `Toggle` waits for a touch that lasts. Use `touch_path` with two samples at the same point about 120 ms apart; the simulator log (`xcrun simctl spawn booted log show`) tells whether the app received anything.

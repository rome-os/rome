# macOS Computer Use helper

The helper is a program inside the Rome Mac app,
`Rome.app/Contents/MacOS/rome-computer-use`, signed with the app. It uses
public Accessibility and ScreenCaptureKit APIs on macOS 14 or later, on Apple
silicon.

## Build and test

`packages/desktop/scripts/build-computer-use.mjs` compiles every Swift file in
this folder to `packages/desktop/native/rome-computer-use`. The desktop build
runs it, and electron-builder places the program beside the app's executable,
where the app's signature and notarization cover it.

```sh
node packages/desktop/scripts/test-computer-use.mjs
```

The test command builds a test program with `SELF_TEST_BUILD`, runs its
`--self-test`, and checks that a Node parent reaches it over descriptor 3. The
test program refuses window calls with `desktop_disabled`.

## Launch and connect

The Rome Mac app starts the helper as its own child process, so macOS checks
Rome's grants for everything the helper does. Started by another program, the
helper has that program's grants. The program carries no access of its own,
and the helper checks no code signature.

| Arguments | What the helper does |
| --- | --- |
| `--serve` | Serves the socket on descriptor 3 until the app closes it or the session stops. |
| `--check-permissions` | Prints `{"accessibility":bool,"screenRecording":bool}` and exits. |
| `--setup-permissions [accessibility\|screen-recording\|all] [--locale <tag>]` | Opens the permission guide beside System Settings. |
| `--prewarm-screen-capture` | Makes one ScreenCaptureKit call and exits, so macOS shows its consent alert. The guide starts it once Screen Recording is on. |

The app starts `--serve` with a Unix socket pair on descriptor 3 on the first
window call, and closes it three minutes after the last session. The helper
admits the peer by its macOS user and process identity, then serves that one
connection. When the connection ends, its bindings end and the helper exits.

### Session

`hello` requires `sessionApi: 8`. It accepts optional `locale`,
`includeAccess`, `promptCode`, `coverCode` and `capturePromptCode` fields. When a password prompt blocks access,
the helper sends `security_prompt_active` to connections that set `promptCode` to true.
When another app's window covers the screen at shield level, it sends `screen_covered`,
with that window in `occluder`, to connections that set `coverCode` to true.
Other connections receive `console_unavailable` in both cases, with no `occluder`. A successful reply
carries `instance`, `helperPid`, `sessionApi`, the resolved `locale`
and, with `includeAccess`, the permission snapshot in `access`. The app and
the helper ship together, so they share one protocol version.

Any caller of the Mac can run window actions. A caller with a session ID can
use that session on the same host.
The device switch controls remote execution, including window calls. In
the Rome Mac app, use **Let Rome use this Mac** in the account menu. In the `rome-node`
web UI, use **Allow remote execution**. While a session's capture runs,
macOS shows its capture indicator. The capture is only a notice. Choosing
**Stop Sharing**, or any other capture end, stops every capture in the
helper once the running window call finishes. That call completes as usual.
Every binding stays. The next `get` or `act` on a binding starts
its capture again, so the indicator comes back. If the helper
exits, sends `session_stopped` or misses a hard deadline, the running call
reports `interrupted` and the host connection's sessions end. Later calls on
those IDs report `stale`.

Stopping a turn does not end its sessions. A later turn can reuse a session.
Unbind it when done. The Rome Mac app
releases a session after three minutes without a session call.
If the idle unbind fails, the host retries it once in the same queue before
waiting another idle period. Background permission updates leave the idle
deadline alone unless they end the last session.
The helper releases the connection's bindings when it ends.

### System permissions

With `hello.params.includeAccess` set to true, the helper checks Accessibility
and Screen Recording and returns the permission snapshot in `result.access`.
A missing grant blocks window operations for up to five minutes. The helper
never opens the permission guide itself: the person opens it in the app.
Clients that omit `includeAccess` receive permission errors from individual
window operations.

| Method | Parameters | Result |
| --- | --- | --- |
| `access_status` | Omit for a snapshot. Pass `{afterRevision}` to wait for a change, including after authorization. | `{status: "authorized", revision}` or `{status: "needs_system_permission", revision, missing}` |
| `recheck_access` | Omit | Checks the grants again, and with a new process when this one reports both, then returns the snapshot. |

`missing` contains `accessibility`, `screen_recording`, or both. Each helper
connection keeps one outstanding watch. Renewing a watch returns the current
snapshot to the previous request. Revoking a grant releases all
bindings and starts a new five-minute deadline on the same connection.
After the grant returns, bind the app again. When the permission deadline
expires, the helper sends a terminal `permissions_expired` error with a null
ID and closes the socket. Locking the Mac, putting it to sleep, or stopping
the session locally seals input. The helper sends `session_stopped` once
cleanup is confirmed and closes the socket.

A running process can miss a Screen Recording grant that a new process sees.
When a new `--check-permissions` process reports both grants and this one
still misses Screen Recording, the helper sends a terminal `restart_required`
error with a null ID and exits. The app starts a new helper on the next call.

### Language

The helper uses built-in text for the permission guide. It
accepts English (`en`), Japanese (`ja`), simplified Chinese (`zh-Hans`),
and traditional Chinese (`zh-Hant`). It matches language tags without
regard to case. It maps `zh`, `zh-CN`, `zh-SG`, and `zh-Hans` tags to
`zh-Hans`. It maps `zh-TW`, `zh-HK`, `zh-MO`, and `zh-Hant` tags to
`zh-Hant`. It also accepts regional tags such as `en-US` and `ja-JP`.
If the requested tag has no match, the helper tries system preferred
languages in order, then uses `en`.

## Threat model

macOS attributes the helper to the Rome Mac app that starts it, so Rome's
grants decide what it can do. Any program the app starts has the same grants,
including a program the agent runs through remote execution. The device switch
covers both. Any program of the user can start the helper too, and then the
helper has that program's grants. Nobody approves a
session. System shields and unknown owners
at shield level or higher block desktop access. The authenticated Window
Server cursor is exempt.

A window from a third-party executable at shield level or higher does not
lock the console either, but it can still hide the screen from the person. It blocks
desktop access with `screen_covered`, which names the window, unless it is small. Small means
the owner's windows at that level, together, cover at most 16 square points, such as
the 1×1 window Baidu's input method keeps above the cursor. A window that
cannot hide anything cannot fake a lock screen or cover the bound window.
Adding an owner's windows together keeps it from tiling small ones over the screen.
System executables, owners whose executable cannot be read, and windows
without bounds never count as small. Keyboard input passes over a small
window that overlaps the bound window, since keys go to the target's
process. A pointer location inside the small window still blocks.

The remote-overlay allowlist currently contains UU Remote's server. The
helper requires a verified Apple Developer ID signature with the exact
Team ID and signing identifier, Hardened Runtime, a layer at or above the
screen saver, and `kCGWindowSharingState == 0`. A matching overlay leaves
the console available. For window input, AppKit must hit the bound window at the
pointer location or at a point within the overlap for keyboard input.
Untrusted intersecting overlays block these actions even if they accept no
clicks.

For a display-sized Notification Center window, the helper reads banner and alert
frames from Accessibility. Pointer input checks the requested point. Keyboard input
checks the bound window. If it cannot identify the frames, the overlay does not
block input. Events go to the target process, so the transparent window cannot
catch them, and macOS 26 can leave it on screen with no banner.

Window input can also exempt the system Dock at the `.dockWindow` level.
The helper checks the canonical `/System/Library/CoreServices/Dock.app/Contents/MacOS/Dock`
path and requires an `anchor apple` signature with the `com.apple.dock` identifier.
At the pointer location or per-display keyboard probes, AppKit must hit
the bound window, a normal window below the Dock, or—for keyboard input—an
allowed window owned by the target app below the screen-saver level.
After hit-testing, the helper refreshes the stack and rechecks the process
identity if the Dock window remains present.

A host can list eligible open windows and their titles.
A host can reserve a running app through a listed window. Each read and
action names one window of that process. The helper
checks the Accessibility root and element membership before dispatch.
## Frames

| Bytes | Field |
| --- | --- |
| 0–3 | Unsigned big-endian JSON byte length, 1 to 262144 |
| 4–7 | Unsigned big-endian binary byte length, 0 to 8388608 |
| Next JSON length bytes | UTF-8 JSON object |
| Next binary length bytes | Raw PNG, present only on a successful screenshot response |

Requests use `{"v":1,"id":"r1","method":"status","params":{}}`. The ID is a
nonempty string of at most 64 UTF-8 bytes, unique among outstanding requests.
The binary length is zero. Omit `params` for methods without parameters.

A window request can set `queueWaitMs` to an integer from 1 to 60000. It
limits the time from receipt of the frame until the worker takes the request,
including the permission check. When the worker takes a request with this
field, the helper sends `{"v":1,"id":"r1","event":"started"}`. Clients that
omit the field receive only the final reply.

A window request can set `budgetMs` (1 to 60000). The budget starts at
receipt and covers the permission check, queue wait and execution. An act
defaults to 9500 ms. Other methods have no execution limit unless the host
supplies a budget. If either limit expires before the worker starts, the
helper replies with `queue_timeout`. The worker gets the remaining budget.

The host sends the time left in its 45-second deadline. For a list, bind,
unbind or observation, the queue wait is the remaining time minus three
seconds, with a minimum of one millisecond. If one of these calls starts
and exhausts its budget, it replies with `request_timeout` and keeps the
sessions. An act gets
500 ms less than the host's remaining time. The host allows two seconds
past its deadline for a reply before it closes a silent connection.

An `act` request can set the optional Boolean `includeOccluder` to `true`
at the top level, alongside `method` and `params`.

Every reply uses one of these forms. Use `id` to associate replies with
requests. A framing or request error without a usable ID uses JSON `null`.

```json
{"v":1,"id":"r1","ok":true,"result":{"stop":"running"}}
{"v":1,"id":"r1","ok":false,"error":{"code":"window_unavailable"}}
```

An `act` reply with `error.code` set to `window_occluded` can include
`error.occluder` when `includeOccluder` is `true` and the helper can identify
the blocking window. The object contains `pid` (process ID), `app` (owner
name), `layer` (window layer), `window` (window ID), and `bounds` in global
screen points as `[x, y, width, height]`. It also includes `bundleId` when
known. Window titles stay private.

| Method | Parameters | Result |
| --- | --- | --- |
| `hello` | `sessionApi: 8`, optional `locale`, `includeAccess`, `promptCode`, `build` | `instance`, `helperPid`, `build`, `sessionApi`, `locale`, and with `includeAccess` the permission snapshot `access` |
| `status` | | `instance`, `stop` and optional `reason` |
| `windows` | Optional `application` | `windows` array of eligible windows with `ownership` (`free`, `mine` for this connection or `other`) and a `binding` UUID for `mine` |
| `bind` | `bundleId`, optional `instanceId` and `windows` array of IDs | `binding` UUID, `bundleId`, optional `instanceId` and `windows` with trees or `readError` for selected windows |
| `unbind` | `binding` UUID | `binding`, `released:true` |
| `readWindows` | `binding`, `windows` and `requireAll` | `binding` and summaries with a tree or `readError` for each requested window in the list |
| `get` | `binding`, `window`, optional `element` and `screenshot` | `binding`, `window` record, `tree`, `truncated`, `windows` and any requested screenshot |
| `act` | `binding`, `window`, `steps` array (1–32), optional `element` and `screenshot` | Same state as get, plus `dispatched:true`, `completedSteps` and `settled` |

The wire uses `binding` for the native UUID. The host maps it to a separate
`session` ID for the [CLI](../../../docs/rome-node.md#screen-control-on-macos).

Window records have a numeric `window` ID, `appName`, `bundleName`,
`bundleId`, `title` and `bounds` as `[x,y,width,height]` in desktop points.
The application filter matches any of the three app names case-insensitively.
The title serves as display text. The helper requires a unique public AX
window root and Core Graphics row with the same PID and exact bounds.
Binding a visible window of a blocked app returns `app_blocked` on any window layer.
Ambiguous, minimized, offscreen, and unresolvable windows are ineligible.
Discovery is bounded and can return a partial list. The private `appBindings`
field lists this connection's live reservations even when all documents closed.

The host groups `windows` by bundle ID and, when several running instances
share it, `instanceId`. The instance ID comes from the process generation.
Bind requires an exact bundle ID. If several instances match, the caller
must also supply the instance ID from discovery. The helper pins the process
identity and refuses another bind on that instance with `app_in_use`.

Bind returns up to 64 summaries with `window`, `title` and `focused` when
known. Omit the selector to request every listed tree. An array of distinct
IDs selects just those trees. An empty array skips the reads. A missing
requested ID fails the bind. Initial reads share a size budget and up to
ten seconds. The first available window supplies the capture indicator.
Reading sibling trees does not switch the stream. A selected window carries
`tree` and `truncated` or a `readError` of `window_unavailable`,
`capture_failed` or `budget_exhausted`. Losing permissions fails the call.
For connections whose `hello` set `capturePromptCode`,
`screen_capture_prompt_active` also fails the call instead of returning a
per-window `readError`, while older connections keep `readError: "capture_failed"`.

An app that just launched can list a window before its content mounts. A
window body with only title bar buttons, toolbars and empty containers reads
as unmounted. If bind reads such a window with at least 1.3 seconds of the
read budget left, the helper waits 300 milliseconds and reads it once more.
It returns the second read whether or not the content has mounted. Only bind
retries.

The host keeps the selection. For `computer.observe` it sends only additions to
`readWindows` with `requireAll: true`. An absent addition fails the request
before tree reads begin. For `computer.refresh` with just a session, it sends
the selection with `requireAll: false`. The helper reads only listed matches.
Both paths share the bind budgets. An empty list requests summaries alone.

Both `get` and `act` require the binding and one `window` ID. They return
that window's tree and the app's summaries. The public host maps
a targeted `computer.refresh` to `get`. It requires `session` and `windowId` for single reads
and actions. The host compares complete reads of selected windows and returns
`apps[0].windows[].axTree` as full, diff or unchanged. Only the host handles
`full: true` on refresh. The helper still reads the same targets. Switching
targets stops the previous capture. Each window retains its own recent
references while its Accessibility root matches. Losing a target returns
`window_unavailable` while its app binding stays valid.

`unbind` releases the named binding and stops its stream. A later bind of
that window returns a fresh UUID. A call with a missing or inactive binding
can return `binding_unavailable`. Using another connection's binding returns
`binding_not_found`.

The `tree` is an indented string with `window`, `menuBar` and `popups` sections
for a full observation. Each element line contains its number, AX role and a
JSON object with `actions` and optional `title`, `description`, `value` and
`settable`. Element numbers expire 15 seconds after the observation and stay
stable for elements present across successive observations within that time.
Pass a current number from the same window and binding as `element` to read its subtree.
A shortened string value includes `valueTruncated: true`. A scoped observation
expands its root's string value up to 16384 UTF-8 bytes when the response fits
the frame limit. The screenshot still covers the whole window.

For an element `click` or `set_value`, the virtual cursor
approaches the center of the element's frame clipped to the bound window.
Successful dispatch shows a click ripple there unless the window moved during
the approach. If the frame is unavailable or has no area inside the window, the
helper skips cursor feedback.

### Input actions

Send steps through `act` with the binding UUID. This request clicks 40 points
from the left and 20 points from the top, then reads the window.

```json
{"v":1,"id":"r2","method":"act","params":{"binding":"<uuid>","window":9,"steps":[{"type":"click","x":40,"y":20}]}}
```

| Step `type` | Required fields | Optional fields |
| --- | --- | --- |
| `click` | `x`, `y` | `button` (default `left`), `clickCount` (1–3, default 1), `modifiers` |
| `click` | `element` | |
| `perform` | `element`, `action` (name from `actions`) | |
| `set_value` | `element`, `value` | |
| `drag` | `x`, `y`, `toX`, `toY` | `button` (default `left`), `steps` (1–60, default 12), `modifiers` |
| `scroll` | `direction`, `pages`, and either `element` or `x` and `y` | |
| `key_press` | `key` | |
| `type_text` | `text` | |

Steps run in order and stop at the first failure. An error can include
`completedSteps` for steps that finished. The helper waits
for the window to settle after the final step and reports the outcome as
`settled` alongside the observation. It waits up to five seconds and keeps
two seconds for the window list plus one second for the tree, or seven
seconds for a tree with a screenshot. If less time remains, it starts the observation
immediately with `settled: false`. The observation uses the same deadline.
A failure after the steps includes `completedSteps`.

An element `click` invokes `AXPress`. For a menu item, it can use a listed
`AXPick` when `AXPress` is absent. Use `perform` for named AX actions listed on
the element, such as `AXIncrement` or `AXDecrement`. On an `AXScrollArea`,
the helper invokes a listed `AXScrollDownByPage`, `AXScrollUpByPage`,
`AXScrollLeftByPage` or `AXScrollRightByPage` through accessibility first.
If AX returns `actionUnsupported` or `failure`, the helper checks that the
named area receives the scroll at the input point and sends one page of wheel
input. A `cannotComplete` result ends the call with `action_outcome_unknown`.
The helper never reports such a step as done, even when the press landed.
SwiftUI returns `cannotComplete` for a press that rebuilds its view. The error
carries `completedSteps`, the number of steps before the uncertain one, and no
later step runs.
Use `set_value` on elements
with `settable: true`. It takes a string of up to 16384 UTF-8 bytes for text
input, a Boolean for a checkbox, or a number within the slider's range.
The helper checks membership and capabilities again before dispatch.
Secure text fields withhold values and value actions.
After a text write, the helper polls the value for up to 200 ms. If the field
still holds its old value, the step fails with `action_rejected`, as Safari web
inputs can accept the write without changing the page. Check the field with
`refresh` and, if needed, click it, select existing text with `cmd+a`, and use
`type_text`.

Pointer coordinates use logical points from the current window's top-left
corner. Both drag endpoints and all intermediate points must lie inside the
window. The left and top edges are inclusive. The right and bottom edges are
exclusive. Buttons are `left`, `right`, and `middle`. Supply modifiers as an
array of distinct names from `command`, `control`, `option`, and `shift`.
Scroll `direction` is `up`, `down`, `left` or `right`. Pass 1–10 `pages`.
The helper hit-tests the requested point or the center of the element's visible frame.
Starting at the hit element, it uses the nearest area that scrolls on the requested axis.
Scroll bars identify the axes. An `AXScrollArea` that exposes neither bar qualifies on either axis.
One page uses the area's visible height for vertical scrolling or its visible width for horizontal scrolling.
If the hit has no such area, one page uses the visible frame of its window or popup.
Only scroll areas and window or popup surfaces clip an element or page. The helper ignores an ancestor frame that does not overlap it.
A sheet identified by `AXWindow` clips the page even if the hit's `AXParent` chain skips the sheet.

A point scroll uses the verified physical window or popup frame when the hit returns `noValue` or `notImplemented`, or succeeds without finding an element in the bound window or its popups.
The helper allows 60 ms for the hit test, the same as the element check at dispatch. It retries a point or element hit once on `cannotComplete`. If that retry yields no usable hit, it returns `element_unavailable`.
An element scroll requires a successful hit. If the helper cannot read a hit ancestor's role or scroll bars, either mode returns `element_unavailable` before dispatch.

Use a key string such as `cmd+shift+s` for a shortcut. The modifier names
are case-insensitive and accept `cmd`, `ctrl` and `opt` as aliases for
`command`, `control` and `option`.
Named keys are case-insensitive. Use `return`, `enter`, `tab`, `escape`,
`backspace`, `delete` (forward delete), `space`, `up`, `down`, `left`,
`right`, `home`, `end`, `page_up`, `page_down`, or `f1` through `f12`.
A single character of up to 16 UTF-16 units uses the current keyboard layout.
Unmapped characters can use Unicode input when no modifiers are supplied.
`type_text` accepts 1–16384 UTF-8 bytes and sends a key pair per grapheme.
Graphemes over 16 UTF-16 units send one pair per Unicode scalar.
The helper pauses 4 ms between batches of 16 key pairs. In a batch, a step
that can move focus (an element action, a pointer click, or a modified key)
waits for all pending keys queued since the last drain, 40 ms plus 4 ms per
grapheme and at most 250 ms, so the keys reach the field they were typed into.

Before dispatch, the helper checks the host, console, Screen Recording grant, and target
process identity. Pointer events name the bound window. Keyboard events
require the bound window to be the target app's focused Accessibility
window. Before the first key batch, the helper can make the bound window
key inside a background app and check that its focused window now matches
the binding. If the app keeps focus elsewhere, focus the bound window
before sending keys, or use an Accessibility action such as `set_value`
or an element `click`.

Normal windows can overlap the bound window during input. Higher layers
can still block dispatch, including menus at pointer coordinates.
The system cursor and verified click-through system Dock windows are exempt
for both kinds of input.

The helper sends the events to the verified PID. A left click on a background
app keeps the window in place and leaves the front app active. The helper
posts a Window Server activation record that makes only the target process act
as active, a move and a primer click outside every window, then the click with
the window number and window-local coordinates through both the private and
the public PID channel. It ends the activation 100 ms later. The key change
above uses the same activation with a key-window record. These private SkyLight
functions are resolved at run time. If one is missing, the helper logs it under
the `com.rome.computer-use` subsystem and uses public events, which can raise
the window, and sets the main window for the key change. Other buttons, drags
and scrolls always use public events. An app can still bring itself forward
when the input opens a new window. It checks each stage of a
drag and each batch of up to 16 key pairs before dispatch. If a drag
stops after mouse-down, the helper sends mouse-up at the last dispatched
point if the process identity still matches. A failure can leave earlier
events dispatched. A successful `dispatched:true` confirms event
submission. The target application decides how to handle those events.

### Pointer feedback

Before it dispatches a pointer or Accessibility action, the helper sets an
arrival time for the virtual cursor, sends the glide to the overlay without
waiting for it, and sleeps until that time. It then runs its final checks and
dispatches. The overlay bends its current path toward the newest target and
finishes one frame before the arrival time, even when the request reaches it
late. If the overlay stalls, the action still dispatches on time. The final
checks usually take a few milliseconds, which keeps dispatch within the 100 ms
target, but slow Accessibility or window-server calls can take longer. For a
drag, the cursor approaches the starting point before mouse-down. Successful
clicks and scrolls show their cues after dispatch. The overlay stays just above
the target window. Input can raise the target above it, so the overlay
restacks every frame while a cue or drag press plays.

The helper estimates where the cursor is from the glides it requested. The
glide lasts 120–400 ms depending on that distance. The first action on a
binding and every action with Reduce Motion enabled have no glide. The wait
lasts at most 500 ms and ends early when the operation is cancelled. For an
Accessibility action, the glide ends 100 ms before the element reference
expires. A new action ends any drag the cursor is still replaying.

### Capture

`bind` requires Screen Recording permission. Each tree read starts or reuses
a desktop-independent ScreenCaptureKit stream for the verified window.
A summaries-only bind starts no stream. The helper waits for a complete
frame when it starts a new stream. Each stream runs at up to
one frame per second with a maximum frame size of 640 × 480 pixels. macOS
uses the stream to show its purple screen-sharing indicator during control.
The stream is only that notice. Nothing reads its frames: Accessibility reads,
input, screenshots, the settle wait and occlusion checks work without it.

If the user stops sharing in the macOS indicator, or ScreenCaptureKit reports
an unexpected stream end, the running call completes as usual. Once it
finishes, the helper stops every other stream. Bindings across hosts stay, and
each binding's next call starts a new stream.

The optional screenshot descriptor is
`{"mimeType":"image/png","width":640,"height":480,"bytes":12345}`. The binary
length equals `bytes`, and the PNG dimensions equal `width` and `height`.
Each dimension is at most 1568 pixels, so a model reads the image inline as is.
`screenshot: true` on get or act takes a separate single-frame screenshot at up to
the wire size limit. Its desktop-independent filter covers the requested
binding's window.

## Stop and failures

One serial window worker serves `windows`, `bind`, `unbind`, `readWindows`, `get` and
`act` for every connection, in arrival order. A request waits for the one
before it instead of failing. The connection that reserves an app holds its
native binding. Another bind on the same instance gets `app_in_use`. A connection that closes ends
only the sessions it bound. A capture end ends no session, refuses no call
and sends no notice.
`status` uses the socket reader and can reply out of order while a window
operation runs. `kill -USR1 HELPER_PID` seals admission, sends
`session_stopped` to every connection and exits. `SIGTERM` seals admission and exits. Locking the
screen, session switching, sleep and the console guard seal admission. The
console guard checks public session fields, display state, and the executable
owners of high-layer system windows. For overlapping high-layer third-party
windows, the helper uses the platform's mouse-down hit test to verify the
bound window at the pointer location or, for keyboard input, in the overlap.
Keyboard dispatch still verifies the focused Accessibility root. The guard
runs during window operations and once per second while a slot or binding
is active.

A sealed helper stops every binding's stream. In `status`,
`cancel_requested` means an admitted operation or binding cleanup is still
pending. `stop_confirmed` means the worker has drained, the bindings have
cleared, and the helper has requested all stream stops. A call or event batch
that crossed the final check can still reach its destination.

| Code | Meaning |
| --- | --- |
| `invalid_frame`, `frame_limit` | The transport cannot use the frame. The helper closes the connection. |
| `invalid_request`, `unsupported_version`, `method_unavailable` | Invalid request shape, version or method |
| `connection_closed` | The connection's peer process changed or ended |
| `restart_required` | A new process sees Screen Recording that this helper misses. This helper exits. |
| `needs_system_permission`, `permissions_expired` | System grants are missing, or the permission deadline expired |
| `queue_timeout` | The worker did not start this request before its queue deadline. The host keeps its sessions. |
| `request_timeout` | The request budget ran out while running a non-act window call. |
| `app_blocked` | The window belongs to a protected app |
| `desktop_disabled` | Compile-only helper |
| `security_prompt_active` | A macOS authentication prompt blocks window access. Open sessions can resume as soon as the person resolves it. |
| `console_unavailable`, `accessibility_permission_required` | Unavailable graphical session or missing Accessibility grant |
| `screen_capture_prompt_active` | A timed-out ScreenCaptureKit capture sees a raised `UserNotificationCenter` alert, likely macOS's screen-access consent prompt. Sent only to connections whose `hello` set `capturePromptCode`, while older hosts get `capture_failed`. |
| `screen_covered` | Another app's window covers the screen at shield level. The session itself may be fine. `occluder` names the window. Sent only to connections whose `hello` set `coverCode`. |
| `screen_recording_permission_required` | Missing grant for binding or capture, or loss of a grant seen by this helper |
| `session_stopped` | Admission is closed |
| `window_unavailable`, `process_identity_changed` | The helper cannot verify the window, its process, or the host process |
| `app_in_use` | The running app already has a session |
| `busy` | The helper holds 32 bindings. The host reports `device_sessions_full` for a new binding. If the host has an open session, the reply also suggests releasing an unused session. |
| `ambiguous_app` | Multiple running instances share this bundle ID. Pass the selected `instanceId` from discovery. |
| `app_unavailable` | No running instance matches the bundle and instance IDs. |
| `binding_not_found` | The caller does not own the binding, or `unbind` could not find an active binding with that UUID |
| `binding_unavailable`, `element_unavailable` | Missing or revoked binding, stale ref or a node outside the window |
| `window_coordinate_out_of_bounds` | A pointer coordinate lies outside the window or the desktop displays |
| `window_focus_unavailable`, `window_occluded` | Keyboard focus does not match the binding, or an overlapping higher-layer window blocks input |
| `key_unavailable` | The keyboard layout cannot supply the character for a shortcut with modifiers |
| `action_unavailable`, `invalid_value`, `action_rejected` | The action, input or target rejected the request |
| `action_outcome_unknown` | An AX timeout after dispatch. Call `get` before deciding what to do next. |
| `capture_failed`, `capture_limit` | Capture failed or exceeded a limit |
| `internal_error` | Unclassified internal failure |

The app starts the helper with `--setup-permissions` to guide the person
through Accessibility and Screen Recording in System Settings. Pass
`accessibility` or `screen-recording` to start at a specific pane. The default,
`all`, starts at the first missing permission. Add `--locale <tag>` to select
the guide language. The guide writes `ready` to stdout once it is running or has
focused an existing panel, follows the System Settings window, and keeps
checking both permissions while the guide is open (with a slower Screen
Recording check while System Settings is visible).

The guide opens the Accessibility pane so the person can turn on Rome. Before
macOS 26, the guide requests Accessibility once per install when the app lacks
trust. On macOS 26 and later, the guide checks trust and opens the pane without
requesting the alert. If the app is trusted and macOS still denies event
posting, the guide requests event posting once per install.

The guide records each request in `~/.rome-desktop/computer-use/` with an empty
`requested-accessibility-<device>-<inode>` or `requested-post-event-<device>-<inode>`
file. Both names identify the app bundle that the guide found at startup. If the
directory is unsafe, the guide skips these requests. Entering the Screen
Recording step requests that permission if it is missing. If Rome is missing
from a pane, the person can drag it from the guide into the list. If macOS
offers "Quit & Reopen" after the Screen Recording grant, "Later" is enough.

Once both permissions are on, the session can start. The guide asks the
person to close any Accessibility alerts still on screen. If an alert names
Rome, clicking Deny closes it and keeps both permissions on.
The person can close the guide with Done or Escape while alerts are visible.
If the person leaves the guide open, it shows the completion message once the
alerts are gone.

For device status, the app checks no grant until the person turns Computer Use
on in the app, and reports `not_set_up`. It then runs `--check-permissions` in a
short-lived child, which reports Rome's Accessibility and Screen Recording
grants. The app caches the result for 15 seconds, the device host for 30,
refreshes stale results in the background, and retains the last definite grant
across probe timeouts. Session starts, stops, and permission errors invalidate
the result. The host reports `on` when both are granted and `needs_permission`
when either grant is missing.

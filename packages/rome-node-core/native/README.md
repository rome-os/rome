# macOS Computer Use helper

The standalone arm64 bundle is `Rome Computer Use.app` with bundle ID
`com.rome.computer-use`. Its executable is `Contents/MacOS/RomeComputerUse`.
It uses public Accessibility and ScreenCaptureKit APIs on macOS 14 or later.

## Build and verify

Run these commands from the repository root with Node 24 on PATH for the
socket interoperability test.

```sh
script=packages/rome-node-core/scripts/computer-use.swift
swift "$script" build --self-test-build
swift "$script" test
swift "$script" verify --self-test-build
swift "$script" verify --release
```

The last command must fail for the compile-only bundle. That build accepts
`--self-test` and runs test sockets with desktop access disabled.

`verify` requires a valid Apple signature. `verify --self-test-build` checks
the bundle structure without requiring a signature. `verify --release`
requires a Developer ID Application signature and a stapled notarization ticket.

Build a production bundle with `build --identity 'Apple signing identity'`.
`--provisioning-profile PATH` embeds a macOS provisioning profile for the App ID
of `com.rome.computer-use` and signs the helper with a concrete application
identifier. The helper uses no Keychain item, so the profile is optional.

The default output is under `.scratch/rome-node-native/`. Use `--app PATH` to
select an output named `Rome Computer Use.app`. Use
`install --source PATH --app PATH` to stage a signed bundle at another path.
Build and install take the same lock in the output directory and publish the
validated app in one rename. Use a stable signing identity and installation
path so macOS can retain permissions across upgrades.

For a local unsigned Desktop package, build with `--self-test-build` and
`--app 'packages/rome-node-core-darwin-arm64/dist/native/Rome Computer Use.app'`.
Set `ROME_DESKTOP_ALLOW_UNSIGNED_COMPUTER_USE=1` when packaging.

The build reads `icon.icns` and `Assets.car` from `packages/desktop/build/`.
To supply them from another directory, pass `build --icon PATH --assets-car PATH`.
Builds copy both resources before signing. The `build`, `verify`, and `test`
commands require both resources. `install --source` also accepts signed
bundles that include `icon.icns` and omit both `CFBundleIconName` and `Assets.car`.

To regenerate the shared icons for Desktop and the helper, run
`swift packages/desktop/scripts/generate-macos-icons.swift` with full Xcode 26
or later. Routine builds use the generated resources from the checkout.

## Launch and connect

One helper serves every Rome host of a macOS user: the Rome Mac app and any
number of `rome-node connect` processes. It runs as the launch agent
`com.rome.computer-use.helper` in the user's `gui/<uid>` domain, from
`~/Library/LaunchAgents/com.rome.computer-use.helper.plist`. Its program is
the shared copy at `~/.rome-computer-use/Rome Computer Use.app` with the
argument `--agent`. Both hosts resolve this path from the macOS account home.
An explicit CLI helper path, a packaged bundle or an application found in
Applications supplies a staging source. A verified higher build keeps its place. The plist has no `RunAtLoad` and no `KeepAlive`.

1. Connect to `~/.rome-computer-use/run/helper.sock`. The `run` folder must
   belong to the user with mode `0700`, and the socket with mode `0600`.
   Refuse a symlink or any other file in their place.
2. If nothing answers, take the staging lock and inspect the loaded service.
   When its program differs, recheck its state and unload it only while idle.
   A failed unload leaves the plist in place. Write the shared plist,
   bootstrap the service if needed, then kickstart it before releasing the lock.
3. Send `hello`. If the helper exits during the handshake, kickstart and
   retry the connection within the startup deadline.

The helper creates the `run` folder, takes an exclusive `flock` on
`run/helper.lock`, and replaces a socket a previous helper left behind. It
admits any process of the same user. It reads the peer's UID with
`getpeereid` and closes a connection from another user before reading
from it. It then tracks the peer's process generation, so a same-path exec
that keeps the socket loses the connection.

The helper exits 10 seconds after the last host disconnects with no window
bound. A cold status or permission probe never starts it: those use
`--check-permissions` through LaunchServices.

`hello` accepts an optional `build`, the `CFBundleVersion` of the host's
staged copy. If `build` is higher than its own, the helper answers
`helper_outdated`, refuses later hosts the same way, and exits once no
window stays bound. Sessions that are open keep running until they end. The
host then starts the staged upgrade.

This host requires helper build 12 or later. Build 9 added scroll area sizing and the shared session limit, build 10 lets calls go on through a capture end, build 11 adds act and window budgets that include time in the shared queue, and build 12 adds covering windows. It checks the signed bundle's build before startup and reports
`unsupported_version` with an update hint if the bundle cannot serve it. Update the host and
helper together. A private helper started by an older host keeps its own
socket and sessions until that host disconnects or the helper exits. The
new service can start alongside it. It neither adopts those sessions nor
stops the private process. Once the shared bundle is upgraded, update
older hosts before they need to start another private helper.

`scripts/computer-use.swift test` runs the native transport tests against
`--self-test-server STATE_DIR`, which serves without a desktop and exits one
second after it becomes idle. A Node 24 client joins it twice and checks that
both connections reach the same helper.

### Session

`hello` requires `sessionApi: 5`. It accepts optional `locale`,
`includeAccess`, `promptCode` and `build` fields. When a password prompt blocks access,
the helper sends `security_prompt_active` to connections that set `promptCode` to true.
Other connections receive `console_unavailable`. The minimum helper build that the host
accepts is `12`. The build and session API use independent version numbers.
The macOS grants give permission to use the helper. A successful reply
carries `instance`, `helperPid`, `build`, `sessionApi`, the resolved `locale`
and, with `includeAccess`, the permission snapshot in `access`.

Any caller of the Mac can run window actions. A caller with a session ID can
use that session on the same host.
The device switch controls remote execution, including window calls. In
the Rome Mac app, use **Computer use** in Settings. In the `rome-node`
web UI, use **Allow remote execution**. While a session's capture runs,
macOS shows its capture indicator. The capture is only a notice. Choosing
**Stop Sharing**, or any other capture end, stops every capture in the shared
helper once the running window call finishes. That call completes as usual.
Every binding stays. The next `bind`, `observe` or `act` on a binding starts
its capture again, so the indicator comes back. If the helper
exits, sends `session_stopped` or misses a hard deadline, the running call
reports `interrupted` and the host connection's sessions end. Later calls on
those IDs report `stale`.

Stopping a turn does not end its sessions. A later turn can reuse a session.
Unbind it when done. The Rome Node and Rome Mac app hosts
release a session after three minutes without a bind, observe or act on it.
If the idle unbind fails, the host retries it once in the same queue before
waiting another idle period. Background permission updates leave the idle
deadline alone unless they end the last session.
Same-UID clients connected directly to the native socket can hold a binding
past three minutes of inactivity. The helper releases a client's bindings when
it disconnects. For an idle exit, the
helper waits until all connections, pending calls and bindings are gone.

### System permissions

With `hello.params.includeAccess` set to true, the helper checks Accessibility
and Screen Recording and returns the permission snapshot in `result.access`.
A missing grant blocks window operations for up to five minutes. If a grant
is missing when the session starts, the helper opens `--setup-permissions all`
and reports the result in `guideOpened`. Clients that omit `includeAccess`
receive permission errors from individual window operations.

| Method | Parameters | Result |
| --- | --- | --- |
| `access_status` | Omit for a snapshot. Pass `{afterRevision}` to wait for a change, including after authorization. | `{status: "authorized", revision}` or `{status: "needs_system_permission", revision, missing, guideOpened}` |
| `open_permission_guide` | Omit | Rechecks the grants and returns the snapshot. Opens or focuses the guide if a grant is missing. |

`missing` contains `accessibility`, `screen_recording`, or both. Each helper
connection keeps one outstanding watch. Renewing a watch returns the current
snapshot to the previous request. Revoking a grant releases all
bindings and starts a new five-minute deadline on the same connection.
After the grant returns, bind the window again. When the permission deadline
expires, the helper sends a terminal `permissions_expired` error with a null
ID and closes the socket. Locking the Mac, putting it to sleep, or stopping
the session locally seals input. The helper sends `session_stopped` once
cleanup is confirmed and closes the socket.

A fresh Screen Recording probe can see a grant before the serving process.
In that case the serving helper starts another instance through LaunchServices.
The two instances check each other's kernel socket peer, process generation,
signing requirement, team and code hash. The fresh instance verifies its own
grants before it accepts window operations. It exits when the serving
helper closes the private socket or exits.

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

Grant attribution still needs verification in a disposable macOS VM with
a signed release bundle. Check which process System Settings identifies
for Accessibility and Screen Recording when the agent starts via launchd.
Revoke and restore each grant, then check the LaunchServices guide,
the execution handoff and a fresh bind. The headless tests cover the
recovery protocol with injected grant results.

A generic `node` binary can run arbitrary JavaScript,
including package install scripts. Rome's Electron app disables library
validation to load native modules. A valid process signature does not
identify the code making the request.

The helper therefore trusts every process of the same macOS user. The private
socket folder and the peer UID keep other users out. Any program of the user
can drive the helper, as with other computer-use agents on macOS, and macOS
shows its capture indicator whenever a window is bound. Nobody approves a
session. System shields and unknown owners
at shield level or higher block desktop access. The authenticated Window
Server cursor is exempt.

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
checks the bound window. If it cannot identify the frames, the helper checks the
whole overlay.

Window input can also exempt the system Dock at the `.dockWindow` level.
The helper checks the canonical `/System/Library/CoreServices/Dock.app/Contents/MacOS/Dock`
path and requires an `anchor apple` signature with the `com.apple.dock` identifier.
At the pointer location or per-display keyboard probes, AppKit must hit
the bound window, a normal window below the Dock, or—for keyboard input—an
allowed window owned by the target app below the screen-saver level.
After hit-testing, the helper refreshes the stack and rechecks the process
identity if the Dock window remains present.

A host can list eligible open windows and their titles.
The authenticated host can hold bindings to several distinct windows at once.
Each binding limits observation and actions to its own window. The helper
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
| `hello` | `sessionApi: 5`, optional `locale`, `includeAccess`, `promptCode`, `build` | `instance`, `helperPid`, `build`, `sessionApi`, `locale`, and with `includeAccess` the permission snapshot `access` |
| `status` | | `instance`, `stop` and optional `reason` |
| `windows` | Optional `application` | `windows` array of eligible windows with `ownership` (`free`, `mine` for this connection or `other`) and a `binding` UUID for `mine` |
| `bind` | Numeric `window` | `binding` UUID and `window` record |
| `unbind` | `binding` UUID | `binding`, `released:true` |
| `observe` | `binding`, optional element number `element`, optional Boolean `screenshot` | `binding`, `tree`, `covering`, `truncated`, optional `screenshot` |
| `act` | `binding`, `steps` array (1–32), optional `observe` (`true` or an object with optional `element` and `screenshot`) | `binding`, `dispatched:true`, `completedSteps`, plus `tree`, `covering`, `truncated`, `settled` and optional `screenshot` when `observe` is supplied |

The wire uses `binding` for the native UUID. The host maps it to a separate
`session` ID for the [CLI](../../../docs/rome-node.md#screen-control-on-macos).

Window records have a numeric `window` ID, `appName`, `bundleName`,
`bundleId`, `title` and `bounds` as `[x,y,width,height]` in desktop points.
The application filter matches any of the three app names case-insensitively.
The title serves as display text. The helper requires a unique public AX
window root and Core Graphics row with the same PID and exact bounds.
Binding a visible window of a blocked app returns `app_blocked` on any window layer.
Ambiguous, minimized, offscreen, and unresolvable windows are ineligible.
Discovery is bounded and can return a partial list. A window ID has at most
one active binding in the helper. Binding it again on the same connection
returns the existing binding. Another connection gets `window_in_use`.
Bindings for different windows keep separate element numbers and capture streams.
`unbind` releases the named binding and stops its stream. A later bind of
that window returns a fresh UUID. A call with a missing or inactive binding
can return `binding_unavailable`. Using another connection's binding returns
`binding_not_found`.

The `tree` is an indented string with `window`, `menuBar` and `popups` sections
for a full observation. Each element line contains its number, AX role and a
JSON object with `actions` and optional `title`, `description`, `value` and
`settable`. Element numbers expire 15 seconds after the observation and stay
stable for elements present across successive observations within that time.
Pass a current number from the same binding as `element` to observe its subtree.
A shortened string value includes `valueTruncated: true`. A scoped observation
expands its root's string value up to 16384 UTF-8 bytes when the response fits
the frame limit. The screenshot still covers the whole window.

`covering` lists up to eight windows of other processes that lie above the
bound window and overlap it, front to back. A covering window has a layer
below the Dock's, so the Dock, the menu bar, notifications and screen shields
never cover. Each entry has `app`, `bundleId`, `title`, `bounds`, `kind` and
`tree`. `kind` is `system` for a background process on the system volume and
`app` otherwise. The `tree` uses the same line format without section names,
and its element numbers continue the bound window's numbering. A protected
app's entry has an empty `title` and `tree`, and so does a window whose
accessibility root the helper cannot match by bounds.

For an element `click` or `set_value`, the virtual cursor
approaches the center of the element's frame clipped to the bound window.
Successful dispatch shows a click ripple there unless the window moved during
the approach. If the frame is unavailable or has no area inside the window, the
helper skips cursor feedback.

### Input actions

Send steps through `act` with the binding UUID. This request clicks 40 points
from the left and 20 points from the top, then observes the window.

```json
{"v":1,"id":"r2","method":"act","params":{"binding":"<uuid>","steps":[{"type":"click","x":40,"y":20}],"observe":true}}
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
`completedSteps` for steps that finished. With `observe`, the helper waits
for the window to settle after the final step and reports the outcome as
`settled` alongside the observation. It waits up to five seconds and keeps
one second of the remaining budget for the tree, or seven seconds for a
tree with a screenshot. If less time remains, it starts the observation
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
Use `set_value` on elements
with `settable: true`. It takes a string of up to 16384 UTF-8 bytes for text
input, a Boolean for a checkbox, or a number within the slider's range.
The helper checks membership and capabilities again before dispatch.
Secure text fields withhold values and value actions.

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

A pointer step at a point inside the bound window that a covering window
holds goes to that window and its process. A point outside the bound window
reaches only the bound app's popups. Key steps always go to the bound app,
and a covering window above layer 0 blocks them with `window_occluded`.
Pointer input to a protected app's covering window fails with `app_blocked`. An element `click` or `set_value` on a covering
tree's element requires its window to still cover the bound window.

Before dispatch, the helper checks the host, console, capture, and target
process identity. Pointer events name the window at the point. Keyboard events
require the bound window to be the target app's focused Accessibility
window. Before the first key batch, the helper can set the main window
inside a background app and check that its focused window now matches
the binding. If the app keeps focus elsewhere, focus the bound window
before sending keys, or use an Accessibility action such as `set_value`
or an element `click`.

Normal windows of other apps can overlap the bound window during key input.
Higher layers can still block key input, and windows at and above the
Dock's layer block pointer input, with `window_occluded`.
The system cursor and verified click-through system Dock windows are exempt
for both kinds of input.

The helper sends the events to the verified PID. It checks each stage of a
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

`bind` requires Screen Recording permission and starts a desktop-independent
ScreenCaptureKit stream for the verified window. The helper waits for a
complete frame before it returns the binding. Each stream runs at up to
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
`observe(screenshot: true)` takes a separate single-frame screenshot at up to
the wire size limit. Its desktop-independent filter covers the requested
binding's window. While a window covers it and the bound window lies within
one display, the screenshot instead shows the bound window's area from that
display with the windows above it on top, as the person sees it. It leaves out
the helper's own windows and protected apps' windows other than macOS's own
prompts.

## Stop and failures

One serial window worker serves `windows`, `bind`, `unbind`, `observe` and
`act` for every connection, in arrival order. A request waits for the one
before it instead of failing. The connection that binds a window holds its
native binding. Another connection that tries to bind the same window gets
`window_in_use`. A connection that closes ends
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
| `connection_closed` | A connection whose peer process changed or whose socket was replaced |
| `helper_outdated` | A host staged a newer build. This helper exits once no window stays bound. |
| `needs_system_permission`, `permissions_expired` | System grants are missing, or the permission deadline expired |
| `queue_timeout` | The worker did not start this request before its queue deadline. The host keeps its sessions. |
| `desktop_disabled` | Compile-only helper |
| `security_prompt_active` | A macOS authentication prompt blocks window access. Open sessions can resume as soon as the person resolves it. |
| `console_unavailable`, `accessibility_permission_required` | Unavailable graphical session or missing Accessibility grant |
| `screen_recording_permission_required` | Missing grant for binding or capture, or loss of a grant seen by this helper |
| `session_stopped` | Admission is closed |
| `window_unavailable`, `process_identity_changed` | The helper cannot verify the window, its process, or the host process |
| `window_in_use`, `window_already_bound` | The requested window has an active binding |
| `busy` | The shared helper holds 32 bindings. The host reports `device_sessions_full` for a new binding. If the host has an open session, the reply also suggests unbinding an unused window. |
| `binding_not_found` | The caller does not own the binding, or `unbind` could not find an active binding with that UUID |
| `binding_unavailable`, `element_unavailable` | Missing or revoked binding, stale ref or a node outside the window |
| `window_coordinate_out_of_bounds` | A pointer coordinate lies outside the window or the desktop displays |
| `window_focus_unavailable`, `window_occluded` | Keyboard focus does not match the binding, or an overlapping higher-layer window blocks input |
| `key_unavailable` | The keyboard layout cannot supply the character for a shortcut with modifiers |
| `action_unavailable`, `invalid_value`, `action_rejected` | The action, input or target rejected the request |
| `action_outcome_unknown` | An AX timeout after dispatch. Observe the window before deciding what to do next. |
| `capture_failed`, `capture_limit` | Capture failed or exceeded a limit |
| `internal_error` | Unclassified internal failure |

Launch the signed app through LaunchServices to guide the user through
Accessibility and Screen Recording permissions in System Settings.

```sh
open -n -a '/path/to/Rome Computer Use.app' --args --setup-permissions
```

Pass `accessibility` or `screen-recording` to start at a specific pane.
The default, `all`, starts at the first missing permission. Launching the signed
app with no arguments (such as from Finder or macOS "Quit & Reopen") also opens
the default guide. Add `--locale <tag>` to select the guide language. The guide
writes `ready` to stdout once it is running or has focused an existing panel,
follows the System Settings window, and keeps checking both permissions while
the guide is open (with a slower Screen Recording check while System Settings
is visible so revocations still update live without background launches once
Settings is closed).

The guide opens the Accessibility pane so the user can turn on Rome Computer
Use. Before macOS 26, the guide requests Accessibility once per install when
the app lacks trust. On macOS 26 and later, the guide checks trust and opens
the pane without requesting the alert. If the app is trusted and macOS still
denies event posting, the guide requests event posting once per install.

The guide records each request in `~/.rome-computer-use/` with an empty
`requested-accessibility-<device>-<inode>` or `requested-post-event-<device>-<inode>`
file. Both names identify the bundle that the guide found at startup. If the
directory is unsafe, the guide skips these requests. Entering the Screen
Recording step requests that permission if it is missing. If the app is
missing from a pane, the user can drag it into the list.

Once both permissions are on, the session can start. The guide asks the
user to close any Accessibility alerts still on screen. If an alert names
Rome Computer Use, clicking Deny closes it and keeps both permissions on.
The user can close the guide with Done or Escape while alerts are visible.
If the user leaves the guide open, it shows the completion message once the
alerts are gone.

For device status, the host skips helper staging and permission probing until
this Mac opts in to Computer Use (`~/.rome-computer-use/opt-in.json` or a
migrated window-control audit record), reporting `not_set_up` without launching
the helper. Once opted in, the host verifies the release signature (cached per
bundle fingerprint for background probes) and uses LaunchServices to run
`--check-permissions` in a hidden, short-lived instance. The command reports
the helper's Accessibility and Screen Recording grants. The host caches the
result per helper path for 30 seconds, refreshes stale results in the
background, retains the last definite grant across probe timeouts, and keeps
the cache across host disconnects. Session starts, stops, and permission errors
invalidate the result. The host reports `on` when both are granted and
`needs_permission` when either grant is missing. If the probe is unavailable,
the host can report `on` from a live session with both grants.

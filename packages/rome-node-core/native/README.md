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

## Launch and authenticate

1. Create a fresh mode `0700` directory owned by the graphical session user.
   Pass its absolute, canonical path to the helper. The path including
   `/helper.sock` is at most 103 UTF-8 bytes.
2. Create `STATE_DIR/bootstrap.json` exclusively as a regular, single-link
   file with mode `0600`. Close it before launch. The fields are `secret` (32
   cryptographically random bytes encoded as 64 lowercase hex digits),
   `hostPid` (the connecting process's numeric PID), and `hostExecutable` (the
   canonical absolute path to that process's executable). Generate a fresh key
   for every launch and retain it in the host through the handshake.
3. Start the signed app through LaunchServices.

   ```sh
   open -n -a "/path/to/Rome Computer Use.app" --args --serve "$state_dir"
   ```

   LaunchServices starts the helper in the graphical session under
   `launchd`. macOS attributes Accessibility and Screen Recording to
   `com.rome.computer-use` as the responsible process. A native host can
   use `NSWorkspace.openApplication` to launch the app and get its PID.
   Add `-g`, or set the native launch configuration's `activates` property
   to false, to keep the current app in front.
4. Connect to `STATE_DIR/helper.sock` from the declared host process. The
   helper exposes the socket with mode `0600`. It checks the peer UID and PID
   with `getpeereid` and `LOCAL_PEERPID`, then validates the code associated
   with `LOCAL_PEERTOKEN`. It matches the audit token's PID version against
   the kernel process record. A native host can apply the same kernel checks
   to the helper.
5. Send `hello` with a fresh 32-byte random `nonce` and the host `proof`.
   Encode both as standard Base64.
   Use the returned `helperPid` and `instance` to verify `helperProof` with a
   constant-time MAC comparison before sending any further requests.

The helper takes an exclusive `flock` on the pinned directory inode. It opens
`bootstrap.json` without following symlinks and verifies its owner, type, mode,
link count and inode. It unlinks the file before reading up to 16 KiB from the
open descriptor. Invalid JSON, an unavailable host PID, or a mismatched UID
or executable path fails launch. A valid file also disappears if handshake
or socket setup fails.

Compute proofs with HMAC-SHA256 keyed by the decoded 32 bootstrap bytes. Encode the
following fields as UTF-8, joined by one LF byte with no final newline.

| Position | Host proof | Helper proof |
| --- | --- | --- |
| 1 | `rome-computer-use-v1` | `rome-computer-use-v1` |
| 2 | `host` | `helper` |
| 3 | Decimal host PID | Decimal host PID |
| 4 | Standard Base64 nonce | Decimal helper PID |
| 5 | | Standard Base64 nonce |
| 6 | | Returned `instance` UUID |

The helper waits up to 10 seconds for the declared host and 5 seconds for
`hello`.

A socket or directory replacement, peer identity change or transport loss
seals admission and ends the helper. The helper samples the kernel process
unique ID and PID version every 100 ms and before window operations. A
same-path exec can preserve the PID, start time and socket descriptor. A
changed PID version still invalidates that connection. Start a fresh instance
to reconnect. Remove the per-launch state directory after the helper exits.

`scripts/computer-use.swift test` runs the native handshake tests against
`--self-test-server STATE_DIR`. A separate launcher starts the helper so
the tests cover the same bootstrap and socket flow with a non-parent host.
The test server checks kernel peer identity and HMAC with desktop access disabled.
A Node 24 client verifies the wire contract using the helper PID from the response.

### Session

`hello` accepts optional `locale`, `includeAccess` and `paused` fields and
ignores any other. The host proved itself with the launch secret, and the
macOS permissions are the person's opt-in, so the helper asks nobody: its
successful reply carries the helper proof, the resolved `locale`, and, with
`includeAccess`, the permission snapshot in `access`. The menu bar then shows
**Rome Computer Use** with the bound windows and **Stop Computer Use**.

**Stop Computer Use** pauses Computer Use. The helper sends a `stopped` error
with a null ID, then `session_stopped` once cleanup is confirmed, and exits.
The host then starts a paused helper with `paused: true`. Its menu bar item
shows that Computer Use is stopped and offers **Resume Computer Use**. A paused
helper answers every request with `stopped`. Resume sends a `resumed` error
with a null ID and exits, and the host starts a new session on its next call.
Locking the Mac, sleep and session switching end a session without a
`stopped` notice, so they never pause Computer Use.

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
connection accepts one outstanding watch. Revoking a grant releases all
bindings and starts a new five-minute deadline on the same connection.
After the grant returns, bind the window again. When the permission deadline
expires, the helper sends a terminal `permissions_expired` error with a null
ID and closes the socket. Locking the Mac, putting it to sleep, or stopping
the session locally seals input. A local Stop sends `stopped` at once. The
helper sends `session_stopped` once cleanup is confirmed and closes the socket.

A fresh Screen Recording probe can see a grant before the serving process.
In that case the serving helper starts another instance through LaunchServices.
The two instances check each other's kernel socket peer, process generation,
signing requirement, team and code hash. The fresh instance verifies its own
grants before it accepts window operations. It exits when the serving
helper closes the private socket or exits.

### Language

The helper uses built-in text for the menu bar and the permission guide. It
accepts English (`en`), Japanese (`ja`), simplified Chinese (`zh-Hans`),
and traditional Chinese (`zh-Hant`). It matches language tags without
regard to case. It maps `zh`, `zh-CN`, `zh-SG`, and `zh-Hans` tags to
`zh-Hans`. It maps `zh-TW`, `zh-HK`, `zh-MO`, and `zh-Hant` tags to
`zh-Hant`. It also accepts regional tags such as `en-US` and `ja-JP`.
If the requested tag has no match, the helper tries system preferred
languages in order, then uses `en`.

## Threat model

macOS grants Accessibility and Screen Recording to the helper as a separate
TCC responsible process. A generic `node` binary can run arbitrary JavaScript,
including package install scripts. Rome's Electron app disables library
validation to load native modules. A valid process signature does not
identify the code making the request, and a process running as the same user
can create bootstrap files of its own.

The per-launch secret and HMAC bind the Unix socket handshake to its host.
Whoever drives that host can use the helper: the host serves its Rome
instances, and nobody approves a session. System shields and unknown owners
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
The **Rome Computer Use** menu shows the number of bound windows.
**Stop Computer Use** clears every binding, ends the session and pauses
Computer Use until the person presses Resume.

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
| `hello` | `nonce`, `proof`, optional `locale`, `includeAccess`, `paused` | `instance`, `helperPid`, `helperProof`, `locale`, and with `includeAccess` the permission snapshot `access` |
| `status` | | `instance`, `stop` and optional `reason` |
| `windows` | Optional `application` | `windows` array of eligible windows |
| `bind` | Numeric `window` | `binding` UUID and `window` record |
| `unbind` | `binding` UUID | `binding`, `released:true` |
| `observe` | `binding`, optional element ref `element`, optional Boolean `screenshot` | `binding`, `tree`, `truncated`, `refTTLms`, optional `screenshot` |
| `act` (Accessibility) | `binding`, `element` ref, `action`, optional `value` | `binding`, `dispatched:true` |
| `act` (input) | `binding`, `action`, and the fields in the input table | `binding`, `dispatched:true` |
| `stop`, `cancel` | | `stop` and `reason` |

Window records have a numeric `window` ID, `appName`, `bundleName`,
`bundleId`, `title` and `bounds` as `[x,y,width,height]` in desktop points.
The application filter matches any of the three app names case-insensitively.
The title serves as display text. The helper requires a unique public AX
window root and Core Graphics row with the same PID and exact bounds.
Ambiguous, minimized, offscreen, and unresolvable windows are ineligible.
Discovery is bounded and can return a partial list. A window ID has at most
one active binding in the helper. Trying to bind it again returns
`window_already_bound` and leaves its binding and refs intact. Bindings for
different windows keep separate refs and capture streams. The host can pass
distinct binding UUIDs to its callers over the same authenticated connection.
`unbind` releases the named binding and stops its stream. It returns
`binding_not_found` for an unknown, revoked, or released binding.
A later bind of that window returns a fresh UUID.

Tree nodes have `ref`, `role`, `actions`, `children` and optional `title`,
`description` and `value`. A ref stays stable while a node remains present
across successive observations within the 15-second TTL. If the tree is
truncated, pass a current ref from that binding as `element` to observe
its subtree. A shortened string value includes `valueTruncated: true`.
A scoped observation expands its root's string value up to 16384 UTF-8 bytes
when the response fits the frame limit. The screenshot still covers the whole window. Read `actions` to
choose between `press`, `set_value`, `increment` and `decrement`.
`set_value` takes a string of up to 16384 UTF-8 bytes for text input, a Boolean
for a checkbox, or a number within the slider's range. Increment and decrement
operate on AX scroll bars. The helper checks membership and capabilities again
before dispatch. Secure text fields withhold values and value actions.

For `press`, `set_value`, `increment` and `decrement`, the virtual cursor
approaches the center of the element's frame clipped to the bound window.
Successful dispatch shows a click ripple there unless the window moved during
the approach. If the frame is unavailable or has no area inside the window, the
helper skips cursor feedback.

### Input actions

Send these actions through `act` with the binding UUID and action name.
For example, click 40 points from the left and 20 points from the top.

```json
{"v":1,"id":"r2","method":"act","params":{"binding":"<uuid>","action":"click","x":40,"y":20}}
```

| Action | Required fields | Optional fields |
| --- | --- | --- |
| `click` | `x`, `y` | `button` (default `left`), `clickCount` (1–3, default 1), `modifiers` |
| `move` | `x`, `y` | `modifiers` |
| `drag` | `x`, `y`, `toX`, `toY` | `button` (default `left`), `steps` (1–60, default 12), `modifiers` |
| `scroll` | `x`, `y`, `deltaX`, `deltaY` | `modifiers` |
| `key_press` | `key` | `modifiers` |
| `type_text` | `text` | |

Pointer coordinates use logical points from the current window's top-left
corner. Both drag endpoints and all intermediate points must lie inside the
window. The left and top edges are inclusive. The right and bottom edges are
exclusive. Buttons are `left`, `right`, and `middle`. Supply modifiers as an
array of distinct names from `command`, `control`, `option`, and `shift`.
Scroll deltas use pixels, with positive values scrolling right or down.
Each delta is finite, within −2000 to 2000, and rounded to the nearest
integer. At least one rounded delta must be nonzero.

Named keys are case-insensitive. Use `return`, `enter`, `tab`, `escape`,
`backspace`, `delete` (forward delete), `space`, `up`, `down`, `left`,
`right`, `home`, `end`, `page_up`, `page_down`, or `f1` through `f12`.
A single character of up to 16 UTF-16 units uses the current keyboard layout.
Unmapped characters can use Unicode input when no modifiers are supplied.
`type_text` accepts 1–16384 UTF-8 bytes and sends a key pair per grapheme.
Graphemes over 16 UTF-16 units send one pair per Unicode scalar.

Before dispatch, the helper checks the host, console, capture, and target
process identity. Pointer events name the bound window. Keyboard events
require the bound window to be the target app's focused Accessibility
window. Before the first key batch, the helper can set the main window
inside a background app and check that its focused window now matches
the binding. If the app keeps focus elsewhere, focus the bound window
before sending keys, or use an Accessibility action such as `set_value`
or `press`.

Normal windows can overlap the bound window during input. Higher layers
can still block dispatch, including menus at pointer coordinates.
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
The helper retains the latest complete stream frame for preview consumers.

If the user stops sharing in the macOS indicator, or ScreenCaptureKit reports
an unexpected stream end, the helper immediately invalidates that stream's
binding. Later calls require a fresh bind. Any other binding whose stream
still runs remains active. If macOS stops every stream, every binding is
revoked.

The optional screenshot descriptor is
`{"mimeType":"image/png","width":640,"height":480,"bytes":12345}`. The binary
length equals `bytes`, and the PNG dimensions equal `width` and `height`.
Each dimension is at most 1568 pixels, so a model reads the image inline as is.
`observe(screenshot: true)` takes a separate single-frame screenshot at up to
the wire size limit. Its desktop-independent filter covers the requested
binding's window.

## Stop and failures

One serial window worker serves `windows`, `bind`, `unbind`, `observe` and
`act`. An overlapping request for that slot gets `busy` even when the
requests target different windows. `status`, `stop` and `cancel` use the
socket reader and can reply out of order while a window operation is busy.
`kill -USR1 HELPER_PID` acts as **Stop Computer Use**: it seals admission,
sends `stopped` and exits. `SIGTERM` seals admission and exits. Locking the
screen, session switching, sleep and the console guard seal admission. The
console guard checks public session fields, display state, and the executable
owners of high-layer system windows. For overlapping high-layer third-party
windows, the helper uses the platform's mouse-down hit test to verify the
bound window at the pointer location or, for keyboard input, in the overlap.
Keyboard dispatch still verifies the focused Accessibility root. The guard
runs during window operations and once per second while a slot or binding
is active.

`stop` and `cancel` permanently seal admission and stop every binding's
stream. `cancel_requested` means an admitted operation or binding cleanup
is still pending. `stop_confirmed` means the slot has drained, the bindings
have cleared, and the helper has requested all stream stops. A call or event
batch that crossed the final check can still reach its destination.

| Code | Meaning |
| --- | --- |
| `invalid_frame`, `frame_limit` | The transport cannot use the frame. The helper closes the connection. |
| `invalid_request`, `unsupported_version`, `method_unavailable` | Invalid request shape, version or method |
| `authentication_failed`, `connection_closed` | Failed handshake or a connection that lost its authority |
| `needs_system_permission`, `permissions_expired` | System grants are missing, or the permission deadline expired |
| `stopped`, `resumed` | The person pressed Stop, or Resume on a paused helper. Sent with a null ID, and `stopped` also answers every request to a paused helper. |
| `desktop_disabled` | Compile-only helper |
| `console_unavailable`, `accessibility_permission_required` | Unavailable graphical session or missing Accessibility grant |
| `screen_recording_permission_required` | Missing grant for binding or capture, or loss of a grant seen by this helper |
| `session_stopped`, `busy` | Admission is closed or the window slot is occupied |
| `window_unavailable`, `process_identity_changed` | The helper cannot verify the window, its process, or the host process |
| `window_already_bound` | An active binding owns the requested window |
| `binding_not_found` | `unbind` did not find an active binding with that UUID |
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
the host can report `on` from a live session with both grants. While Computer
Use is paused, it reports `stopped`.

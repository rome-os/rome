# macOS Computer Use helper

The standalone arm64 bundle is `Rome Computer Use.app` with bundle ID
`com.rome.computer-use.helper`. Its executable is `Contents/MacOS/RomeComputerUse`.
It uses public Accessibility and ScreenCaptureKit APIs on macOS 14 or later.
The design is in [Computer Use](../../../docs/design/computer-use.md) and
[the ADR](../../../docs/adrs/the-mac-helper-decides-computer-use-access.md).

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
`--self-test`. Its tests run the server on real sockets with an in-memory
substitute for the Keychain, a scripted answer for macOS authentication, and
desktop access disabled. The build copies every `fixtures/*.json` file into
the bundle. The self-test checks `fixtures/wire-protocol.json`, and the host
tests check the same file, so a change to the wire format changes both.

`verify` requires a valid Apple signature. `verify --self-test-build` checks
the bundle structure without requiring a signature. `verify --release`
requires a Developer ID Application signature, a stapled notarization ticket,
and a designated requirement that names the bundle's generation.

Build a production bundle with `build --identity 'Apple signing identity'`.
The script signs the helper with this designated requirement:

```text
identifier "com.rome.computer-use.helper" and anchor apple generic
and certificate leaf[subject.OU] = "<team>" and info[RomeHelperGeneration] = "<generation>"
```

`RomeHelperGeneration` comes from `Info.plist`. macOS grants Accessibility and
Screen Recording to the designated requirement. Raising the generation leaves
every older helper without those grants, at the cost of one more grant by the
person. Raise it to retire a helper build found unsafe.

The team is `4YWXB26F39`, compiled into the helper from `HelperTeam.swift`.
For a local signing team, pass `--team TEAMID`. The script then compiles a
replacement for that file and names the team in the designated requirement.
The helper never reads its team from the environment, its arguments, or files.

The helper stores its settings in the data-protection Keychain, which needs a
`com.apple.application-identifier` entitlement. Pass `--provisioning-profile PATH`
with a macOS profile for `<team>.com.rome.computer-use.helper`, or a wildcard
profile of that team. The script embeds the profile and signs with that
application identifier. Without the entitlement, the Keychain refuses the
item, so the switch and Allow any caller read as off and cannot turn on.

The default output is under `.scratch/rome-node-native/`. Use `--app PATH` to
select an output named `Rome Computer Use.app`. Use
`install --source PATH --app PATH` to stage a signed bundle at another path.
Build and install take the same lock in the output directory and publish the
validated app in one rename.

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

## Launch agent

Each Mac user runs one helper, as the launch agent `com.rome.computer-use.helper`.
The Rome app and the `rome-node` command line both stage the helper at
`~/.rome-computer-use/Rome Computer Use.app` and write the same agent plist.
The agent runs the staged executable with `--agent`.

The helper serves `~/.rome-computer-use/run/helper.sock`. At start it does these checks:

1. It creates `~/.rome-computer-use` if it is missing, and refuses it unless the user owns it and nobody else can write to it.
2. It creates `run` with mode 0700, and refuses a symlink, another owner, or another mode.
3. It takes an exclusive lock on `run/helper.lock`, so a second helper of the same user exits with `helper_running`.
4. It replaces a socket left by an earlier helper, and refuses any other file in its place.
5. It binds the socket with mode 0600.

The helper exits when its socket is removed or replaced, and on `SIGTERM`.
launchd then starts it again. Every start sets a new stop mark, which ends
every lease that ran before.

Other entry points of the signed bundle:

| Arguments | Effect |
| --- | --- |
| `--agent` | Serve callers as the launch agent |
| `--setup-permissions [all\|accessibility\|screen-recording] [--locale TAG]`, or none | Open the permission guide |
| `--check-permissions` | Print `{"accessibility":bool,"screenRecording":bool}` |
| `--migrate-old-grants` | Reset the old identifier's grants and print the outcome |
| `--execute-approved DIR PID` | Run window operations for the helper with that PID (see [Permissions](#permissions)) |

## Migrate old grants

Helper builds before the generation used the bundle ID `com.rome.computer-use`.
Those builds admit whichever program launches them, so the person's grants
must not cover them. Setup runs `--migrate-old-grants`, which calls
`tccutil reset Accessibility com.rome.computer-use` and
`tccutil reset ScreenCapture com.rome.computer-use`. It prints
`{"accessibility":bool,"screenRecording":bool}`, where `true` means `tccutil`
succeeded. When a reset fails, setup asks the person to remove the old entry
in System Settings.

## Admission

The helper admits each connection before it reads any request:

1. A peer of another macOS user is closed without a reply.
2. A peer that satisfies the Rome app requirement is admitted as `rome_app`.
3. Otherwise, while Allow any caller is on, the peer is admitted as `any_caller`.
4. Otherwise, the peer is not admitted.

The Rome app requirement is checked on the peer's audit token, with strict
validation, and it also needs the hardened runtime:

```text
identifier "com.rome.desktop" and anchor apple generic
and certificate leaf[subject.OU] = "<team>" and info[RomeCallerAdmission] = "1"
```

The audit token names one process generation, so a PID reused after `exec`
cannot pass for the app. Every request checks the peer's identity again.

A connection that is not admitted may call only `hello`, `allow_any_caller`
and `set_switch` with `on: false`. Every other method gets `not_admitted`
and nothing else. It learns nothing about the switch, the permissions or the
lease, and it cannot open the permission guide.

### Allow any caller

Allow any caller admits every program that the person runs. macOS confirms
it with Touch ID or the login password (`LAPolicy.deviceOwnerAuthentication`).
The question names the executable of the program that asked, and says that
every program the person runs will be able to use Computer Use.

- On the first `hello` of a connection that is not admitted, the helper asks once. It does not ask after a decline, or while another question is open.
- A confirmation turns Allow any caller on and clears the decline.
- A cancel or a failed authentication records a decline. The caller gets `not_admitted`.
- A question that nobody answers within two minutes is withdrawn. It is not a decline.
- `allow_any_caller` with `on: true` asks even after a decline. From a caller that is not admitted, the helper asks at most once every 10 minutes. The limit counts for the whole helper, not per program, and covers the questions that `hello` raises. Otherwise the call fails with `rate_limited` and `retryAfterMs`.
- The Rome app has no limit. Its questions wait for an open question to end.
- `allow_any_caller` with `on: false` needs no authentication and works from any connection. It also records a decline, so the next connection does not ask again. Every lease of a caller admitted as `any_caller` ends with `not_admitted`.

### Settings

The Computer Use switch, Allow any caller and the decline live in one
data-protection Keychain item:

| Attribute | Value |
| --- | --- |
| Access group | `<team>.com.rome.computer-use.helper` |
| Service | `com.rome.computer-use.helper.settings` |
| Account | `settings` |
| Value | `{"switch":bool,"allowAnyCaller":bool,"declined":bool}` |

Every query names the access group and the data-protection Keychain. Another
program of the same user cannot write an item that the helper reads, because
it cannot use the helper's access group. A missing, unreadable or malformed
item reads as everything off. Turning the switch or Allow any caller off takes
effect even when the Keychain write fails. Turning either one on takes effect
only once the write succeeds.

`set_switch` with `on: true` needs an admitted connection. With `on: false`
it works from any connection and ends the lease with `switch_off`.

## Leases

A lease is the time during which one chat may act through this helper. The
holder is the pair of connection and chat. `windows`, `bind`, `observe` and
`act` start a lease when none is held. `unbind` and `release` never start one.
Every window call carries a `lease` object:

| Field | Value |
| --- | --- |
| `chat` | The chat ID, 0 to 128 printable ASCII characters |
| `turn` | The guardian turn ID, 0 to 128 printable ASCII characters |
| `message` | The newest guardian message the turn has taken in, 0 to 128 printable ASCII characters |
| `mark` | That message's stop mark, 0 to 128 printable ASCII characters |
| `origin` | Optional `https` origin of the calling Rome instance |

A call is refused with the first reason that applies, in this order, for the holder too:

1. `not_admitted`
2. `switch_off`
3. `stopped` when the call's mark is one this helper issued before its current mark, or `restarted` when this helper never issued it (an empty mark included)
4. `needs_system_permission`, with `missing` and `guideOpened`
5. `blocked_app`
6. `capped`
7. `busy`

`busy` names nobody, even for a call from another connection that names the
holder's chat. When a lease ended, the holder's next window call fails once
with `lease_ended` and its `reason`. That answer comes after `not_admitted`
and before the other refusals.

The setup guide opens at most once per lease attempt, and only for a call
that would otherwise start a lease. An attempt is one connection, chat and
guardian message. `guideOpened` reports whether the guide opened in this attempt.

### Stop marks

A stop mark is 16 random bytes in base64url without padding, and is never
reused. The helper sets a new mark when it starts and when the person presses
**Stop** in the menu bar. Every `hello` result carries the current mark, and
every admitted connection gets a `stop_mark` event when it changes. A
connection that is not admitted gets neither.

### Limits and end reasons

The helper keeps `{message, capStart}` for each chat. When a lease starts for
a call whose `message` differs from the recorded one, `capStart` is the start
time and the message is recorded. A lease start with the same message 4 hours
after `capStart` or later gets `capped`. Releasing the lease never resets it.

A lease ends with one of these reasons:

| Reason | Cause |
| --- | --- |
| `session_expired` | 30 minutes without a successful observe or act, or 4 hours since `capStart`. Other calls are not activity. |
| `released` | The holder called `release`. |
| `stopped` | The person pressed **Stop**. |
| `permission_lost` | A permission went missing during the lease. |
| `switch_off` | The switch turned off. |
| `sleep` | The Mac slept, the screens slept, the screen locked, or the session switched away. |
| `disconnected` | The holder's connection closed, or the helper stopped. |
| `not_admitted` | Allow any caller was revoked for a caller admitted through it. |

The lease's bindings are released. Except for `released` and `disconnected`,
the holder's connection gets `{"v":2,"event":"lease_ended","chat":"…","reason":"…"}`.
After an end other than `stopped`, a restart or the cap, the same turn's next
call can start a lease again.

While a lease is held, the menu bar shows that Rome is in control and offers
**Stop**. While the switch or Allow any caller is on, the menu also turns the
switch off and stops allowing any program.

## Blocked apps

The helper never reads or sends input to a window of these apps:

- Rome: `com.rome.desktop` and any `com.rome.desktop.*`, this helper, and `com.rome.computer-use`
- iPhone Mirroring: `com.apple.ScreenContinuity`
- Keychain Access: `com.apple.keychainaccess`
- password managers: `com.1password.1password`, `com.agilebits.onepassword7`, `com.bitwarden.desktop`, `com.dashlane.dashlanephonefinal`, `org.keepassxc.keepassxc`, `com.apple.Passwords`
- macOS security prompts: `com.apple.SecurityAgent`, `com.apple.LocalAuthentication.UIAgent`, `com.apple.coreservices.uiagent`
- terminals: `com.apple.Terminal`, `com.googlecode.iterm2`, `dev.warp.Warp-Stable`, `net.kovidgoyal.kitty`, `io.alacritty`, `org.alacritty`, `com.mitchellh.ghostty`, `co.zeit.hyper`, `org.tabby`, `com.github.wez.wezterm`
- System Settings while its window shows Privacy & Security
- browser windows whose page is on `romeos.cc` or a subdomain, or on an origin that a lease named in `origin` during this helper process

The helper reads the System Settings pane from the window title and the
selected sidebar row. When it cannot read either, it treats the window as
blocked. For a browser window, it reads `AXDocument`, the `AXURL` of each web
area, and the value of the address field. A browser that exposes no address
leaves its page open. Origins named by leases only add blocks.

The check runs before `bind`, before every observe and act, and for every
window in `windows`, which leaves blocked windows out. A blocked target gets
`blocked_app`. Screenshots capture only the bound window with a
desktop-independent filter, so a blocked window never appears in another
window's screenshot.

## Permissions

The helper checks Accessibility and Screen Recording on every window call
and once per second while a lease is held. A missing permission refuses a
call with `needs_system_permission` and ends a held lease with `permission_lost`.

A fresh Screen Recording probe can see a grant before the helper's own
preflight does. In that case the lease's window operations run in a fresh
instance of the helper, started through LaunchServices with
`--execute-approved DIR PID`. The two instances check each other's kernel
socket peer, process generation, signing requirement, team and code hash.
The fresh instance verifies its own grants before it accepts window operations.
It exits when the helper closes the private socket at the lease's end, or exits.

The helper ignores a System Settings **Quit & Reopen** while a fresh probe
confirms Screen Recording. Every other quit ends the helper.

## Frames

| Bytes | Field |
| --- | --- |
| 0–3 | Unsigned big-endian JSON byte length, 1 to 262144 |
| 4–7 | Unsigned big-endian binary byte length, 0 to 8388608 |
| Next JSON length bytes | UTF-8 JSON object |
| Next binary length bytes | Raw PNG, present only on a successful screenshot response |

Requests use `{"v":2,"id":"r1","method":"state"}`. The ID is a nonempty
string of at most 64 UTF-8 bytes, unique among outstanding requests. The
binary length is zero. Omit `params` for methods without parameters.

An `act` request can set the optional Boolean `includeOccluder` to `true`
at the top level, alongside `method` and `params`.

Every reply uses one of these forms. Use `id` to associate replies with
requests. A framing or request error without a usable ID uses JSON `null`.

```json
{"v":2,"id":"r1","ok":true,"result":{"released":true}}
{"v":2,"id":"r1","ok":false,"error":{"code":"needs_system_permission","missing":["screen_recording"],"guideOpened":true}}
```

The helper also sends events without a request:

```json
{"v":2,"event":"stop_mark","mark":"…"}
{"v":2,"event":"lease_ended","chat":"…","reason":"…"}
```

A request whose `v` is not 2 gets `upgrade_required` with `helperProtocol: 2`
and `update`. `update` is `caller` when the request's version is lower and
`helper` when it is higher. The helper then closes the connection. A `hello`
whose `protocol` is not 2 gets the same answer. An invalid frame or a frame
over the limits also closes the connection.

An `act` reply with `error.code` set to `window_occluded` can include
`error.occluder` when `includeOccluder` is `true` and the helper can identify
the blocking window. The object contains `pid` (process ID), `app` (owner
name), `layer` (window layer), `window` (window ID), and `bounds` in global
screen points as `[x, y, width, height]`. It also includes `bundleId` when
known. Window titles stay private.

| Method | Parameters | Result |
| --- | --- | --- |
| `hello` | `protocol: 2`, `caller: {kind: "rome_app"\|"cli"\|"other", version}`, optional `locale` | `protocol`, `helperVersion`, `helperBuild`, `admitted: true`, `via: "rome_app"\|"any_caller"`, `stopMark` |
| `state` | | `switch`, `allowAnyCaller`, `permissions: {accessibility, screenRecording}`, `lease: "idle"\|"active"`, `stopMark` |
| `set_switch` | `on` | The `state` result, or `{switch: false}` for a caller that is not admitted |
| `allow_any_caller` | `on` | The `state` result, or `{allowAnyCaller: false}` for a caller that is not admitted |
| `open_permission_guide` | | `opened`, `missing` |
| `windows` | `lease`, optional `application` | `windows` array of eligible windows |
| `bind` | `lease`, numeric `window` | `binding` UUID and `window` record |
| `unbind` | `lease`, `binding` UUID | `binding`, `released: true` |
| `observe` | `lease`, `binding`, optional element ref `element`, optional Boolean `screenshot` | `binding`, `tree`, `truncated`, `refTTLms`, optional `screenshot` |
| `act` (Accessibility) | `lease`, `binding`, `element` ref, `action`, optional `value` | `binding`, `dispatched: true` |
| `act` (input) | `lease`, `binding`, `action`, and the fields in the input table | `binding`, `dispatched: true` |
| `release` | `lease` | `released` |

`locale` selects the language of the authentication question. Without it,
the helper uses the Mac's preferred languages.

Window records have a numeric `window` ID, `appName`, `bundleName`,
`bundleId`, `title` and `bounds` as `[x,y,width,height]` in desktop points.
The application filter matches any of the three app names case-insensitively.
The title serves as display text. The helper requires a unique public AX
window root and Core Graphics row with the same PID and exact bounds.
Ambiguous, minimized, offscreen, and unresolvable windows are ineligible.
Discovery is bounded and can return a partial list. A window ID has at most
one active binding in the helper. Trying to bind it again returns
`window_already_bound` and leaves its binding and refs intact. Bindings for
different windows keep separate refs and capture streams. `unbind` releases the named binding and stops its stream. It returns
`binding_not_found` for an unknown, revoked, or released binding.
A later bind of that window returns a fresh UUID.

Tree nodes have `ref`, `role`, `actions`, `children` and optional `title`,
`description` and `value`. A ref stays stable while a node remains present
across successive observations within the 15-second TTL. If the tree is
truncated, pass a current ref from that binding as `element` to observe
its subtree. A shortened string value includes `valueTruncated: true`.
An observation of an `element` expands its root's string value up to 16384 UTF-8 bytes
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
{"v":2,"id":"r2","method":"act","params":{"lease":{"chat":"c1","turn":"t1","message":"m1","mark":"<mark>"},"binding":"<uuid>","action":"click","x":40,"y":20}}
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

Before dispatch, the helper checks the lease, console, capture, and target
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
Each dimension is at most 2048 pixels, with at most 3145728 pixels in total.
`observe(screenshot: true)` takes a separate single-frame screenshot at up to
the wire size limit. Its desktop-independent filter covers the requested
binding's window.

## Failures

One serial window worker serves window operations, so the holder's calls run
in order. `hello`, `state`, `release` and the settings methods use the
connection's reader and can reply while a window operation runs.

The console guard checks public session fields, display state, and the
executable owners of high-layer system windows. For overlapping high-layer
third-party windows, the helper uses the platform's mouse-down hit test to
verify the bound window at the pointer location or, for keyboard input, in
the overlap. Keyboard dispatch still verifies the focused Accessibility root.
A call or event batch that crossed the final check can still reach its destination.

| Code | Meaning |
| --- | --- |
| `invalid_frame`, `frame_limit` | The transport cannot use the frame. The helper closes the connection. |
| `invalid_request`, `method_unavailable` | Invalid request shape or unknown method |
| `upgrade_required` | The caller and the helper speak different protocol versions. `update` names which one to update. |
| `not_admitted` | The caller is not admitted, or a demoted caller called again |
| `rate_limited` | An Allow any caller question was asked less than 10 minutes ago. `retryAfterMs` says when to ask again. |
| `switch_off`, `stopped`, `restarted`, `capped`, `busy` | Lease refusals, in the order above |
| `needs_system_permission` | A permission is missing. `missing` lists it and `guideOpened` reports the guide. |
| `blocked_app` | The target window belongs to a blocked app |
| `lease_ended` | The lease ended. `reason` gives the end reason. |
| `key_store_unavailable` | The Keychain refused the settings write |
| `desktop_disabled` | Compile-only helper |
| `console_unavailable`, `accessibility_permission_required` | Unavailable graphical session or missing Accessibility grant |
| `screen_recording_permission_required` | Missing grant for binding or capture |
| `window_unavailable`, `process_identity_changed` | The helper cannot verify the window or its process |
| `window_already_bound` | An active binding owns the requested window |
| `binding_not_found` | `unbind` did not find an active binding with that UUID in the caller's lease |
| `binding_unavailable`, `element_unavailable` | Missing or revoked binding, stale ref or a node outside the window |
| `window_coordinate_out_of_bounds` | A pointer coordinate lies outside the window or the desktop displays |
| `window_focus_unavailable`, `window_occluded` | Keyboard focus does not match the binding, or an overlapping higher-layer window blocks input |
| `key_unavailable` | The keyboard layout cannot supply the character for a shortcut with modifiers |
| `action_unavailable`, `invalid_value`, `action_rejected` | The action, input or target rejected the request |
| `action_outcome_unknown` | An AX timeout after dispatch. Observe the window before deciding what to do next. |
| `capture_failed`, `capture_limit` | Capture failed or exceeded a limit |
| `internal_error` | Unclassified internal failure |

## Threat model

macOS grants Accessibility and Screen Recording to the helper, so the helper
decides who may use them. It recognizes the Rome app by its code signature and
admission marker, never by the team alone. Any other program needs Allow any
caller, which only the person can confirm through macOS. Once it is on, every
program of the same user can use Computer Use, including a script the agent
runs through the device's command channel. Stop and the 4-hour cap bind only
calls that come through Core.

The remote-overlay allowlist currently contains UU Remote's server. The
helper requires a verified Apple Developer ID signature with the exact
Team ID and signing identifier, Hardened Runtime, a layer at or above the
screen saver, and `kCGWindowSharingState == 0`. A matching overlay leaves
the console available. For window input, AppKit must hit the bound
window at the pointer location or at a point within the overlap for keyboard
input. Untrusted intersecting overlays block these actions even if they
accept no clicks.

Window input can also exempt the system Dock at the `.dockWindow` level.
The helper checks the canonical `/System/Library/CoreServices/Dock.app/Contents/MacOS/Dock`
path and requires an `anchor apple` signature with the `com.apple.dock` identifier.
At the pointer location or per-display keyboard probes, AppKit must hit
the bound window, a normal window below the Dock, or—for keyboard input—an
allowed window owned by the target app below the screen-saver level.
After hit-testing, the helper refreshes the stack and rechecks the process
identity if the Dock window remains present.

An admitted caller can list eligible open windows and their titles, except
those of blocked apps. A lease can hold bindings to several distinct windows
at once. Each binding limits observation and actions to its own window. The
helper checks the Accessibility root and element membership before dispatch.

## Permission guide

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

Once both permissions are on, the next call can start a lease. The guide asks the
user to close any Accessibility alerts still on screen. If an alert names
Rome Computer Use, clicking Deny closes it and keeps both permissions on.
The user can close the guide with Done or Escape while alerts are visible.
If the user leaves the guide open, it shows the completion message once the
alerts are gone.

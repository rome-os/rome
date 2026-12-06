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
`--self-test` and runs test sockets with desktop access disabled, simulated
consent, and an in-memory substitute for the Keychain calls.

`verify` requires a valid Apple signature. `verify --self-test-build` checks
the bundle structure without requiring a signature. `verify --release`
requires a Developer ID Application signature and a stapled notarization ticket.

Build a production bundle with `build --identity 'Apple signing identity'`.
For persistent controller grants, also pass `--provisioning-profile PATH` with a macOS
provisioning profile for the explicit App ID of `com.rome.computer-use`.
For local development, a macOS wildcard profile that covers the bundle ID
also works. The script embeds the profile and signs the helper with a
concrete application identifier. The macOS data protection Keychain uses it
to restrict access to the key store. Sign with the same App ID across releases
to retain the keys. A build without the profile supports `session_only` approval
with or without a controller. Persistent consent modes and key management
commands return `key_store_unavailable` when the Keychain cannot grant access.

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
   For unattended launches that already have a trusted key, add `-g` or
   set the native launch configuration's `activates` property to false.
   If macOS keeps another app active, click the consent window and wait for the
   approval buttons to become enabled before selecting one.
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
`hello`. Each controller challenge expires after 60 seconds. The consent dialog
counts down from 180 seconds by default. The host can shorten that deadline
with `hello.params.consentTimeoutMs` (1 through 180000). Deny returns
`consent_denied`, a dialog timeout returns `consent_expired`, and an
interrupted consent returns `cancelled` while the socket can carry the reply.

A socket or directory replacement, peer identity change or transport loss
seals admission and ends the helper. The helper samples the kernel process
unique ID and PID version every 100 ms and before window operations. A
same-path exec can preserve the PID, start time and socket descriptor. A
changed PID version still invalidates that connection. Start a fresh instance
to reconnect. Remove the per-launch state directory after the helper exits.

`scripts/computer-use.swift test` runs the native handshake tests against
`--self-test-server STATE_DIR ALLOW_MODE`. A separate launcher starts the helper so
the tests cover the same bootstrap and socket flow with a non-parent host.
The test server checks kernel peer identity and HMAC with desktop access disabled
and uses an injected consent decision. A Node 24 client verifies the wire
contract using the helper PID from the response.
The self-test also checks the frames, proofs and state shapes in
`fixtures/wire-protocol.json`. The TypeScript fake helper in
`packages/core/src/test/computer-use/` checks the same file, so a change to the
wire format updates the fixture and both implementations together.

### Authorization modes

`hello` accepts optional `locale`, `consentMode`, and `controller` fields.
With no controller, the helper asks for permission to start a single
session. Its successful reply includes `auth: "session"` and the resolved
`locale` alongside the helper proof.

The helper ignores the legacy `hello.source` field. To supply a display
label such as `Rome Node CLI` or `Rome App`, set `controller.label` and
complete the controller's signed challenge. The label is a claim by the
requester and carries no verified identity.

The helper accepts these fields on a controller.

| Field | Value |
| --- | --- |
| `publicKey` | Canonical standard Base64 of the raw 32-byte Ed25519 public key |
| `label` | A display name for the source. The helper removes control and direction markers, collapses whitespace, and keeps up to 64 characters. |
| `scope` | `remote` or `local`, according to where the caller keeps the private key |
| `certificateChain` | Optional array of 1 to 4 X.509 certificates, leaf first, followed by its issuers in order. Use canonical standard Base64 of DER, up to 16 KiB per decoded certificate. |
| `nodeId` | With a certificate chain, the host supplies its own device ID. |
| `peerId` | With a certificate chain, the host supplies the requesting peer ID from the authenticated gateway session. |

A certified controller requires `remote` scope. Each ID must contain 1 to 128 printable ASCII bytes from `!` through `~`.

The helper rejects an invalid controller, an empty sanitized label, an
unknown mode, or a mode that requires a missing controller with
`invalid_request`.

| `consentMode` | Controller required | Dialog choices |
| --- | --- | --- |
| `session_only` (default) | No | Deny, Allow This Session |
| `persistent_only` | Yes | Deny, Always Allow This Source |
| `session_or_persistent` | Yes | Deny, Allow This Session, Always Allow This Source |

AppKit lays out the native response buttons according to the localized labels.

With a controller, the successful `hello` reply contains
`status: "challenge_required"`, `instance`, `helperPid`, `helperProof`,
`challenge`, `fingerprint`, and `locale`. The challenge is 32 random bytes in
standard Base64. Send `authorize` with a `signature` field containing a
64-byte Ed25519 signature in standard Base64. Without a certificate chain, sign these fields in UTF-8,
joined by one LF byte with no final newline.

```text
rome-computer-use-auth-v1
<instance>
<decimal helperPid>
<decimal hostPid>
<challengeBase64>
<publicKeyBase64>
<scope>
<consentMode>
```

Use the literal `session_only` in the signature when the request omits the
mode. The helper keeps the sanitized label and resolved locale with the
challenge for the same connection. It consumes the challenge on the first
`authorize` and closes the connection on an invalid or repeated signature.
An unused challenge expires and closes the connection. Before
authorization succeeds, the helper accepts only `authorize` and `stop`.
All other methods return `auth_required`. Wait for each reply before
sending the next request.

In `persistent_only` and `session_or_persistent` modes, a valid signature
from a key already authorized for the same controller scope starts a persistent
session without a dialog. In `session_only` mode the helper always asks for
local approval and skips the Keychain grant lookup.
For an uncertified controller, the grant reply uses the stored label unless it names Rome Cloud.
A new key or a scope change requires a
dialog with the choices for the requested mode. Session approval leaves
the Keychain untouched. Persistent approval saves the key and scope before
granting access. It stores the source name shown at consent. A Keychain
write failure ends the session.

The `authorize` reply includes `auth` (`session` or `persistent`),
`fingerprint`, `enrolled`, `label`, `scope`, and `locale`. The
`enrolled` field is true when the helper saves a new or changed grant.

### Chat-scoped consent

Before sending a scoped `hello`, the host sends `scope_info` with the same
nonce and host proof used for `hello`. The helper answers with its instance
UUID, PID, helper proof and `scopedConsent: true` before displaying consent.
The host verifies the proof and requires the same instance in the subsequent
`hello` reply. A helper that lacks this capability produces
`upgrade_required` on the host. Legacy hosts can still start with `hello`.

A scoped `hello` carries `params.scope` with a required `scopeId` and optional
`chatName`, `instanceId` and `instanceName`. It requires `session_only`.
The prompt and menu bar show the chat and instance, followed by a note that the
requester supplied the names and the helper did not verify them.
It sanitizes names, omits claims to the reserved Rome Cloud name, and adds a
short ID to distinguish names. For each chat or instance ID, the helper displays
the first eight hexadecimal digits of its SHA-256 digest over the full UTF-8 ID.
The verified-source row still requires a valid
controller certificate chain and proof of possession.

The Mac host advertises `computerUseScopeVersion: 1` in `system.info`.
The host issues a `requestToken` for status and one-time grant redemption.
Window operations require the `grantToken`. Either token can cancel the session
or reopen its guide without starting a new request. Neither token crosses the helper
socket. If the helper reports permission loss after authorization and before
redemption, the host closes the helper. The caller can still poll for the
`cancelled` outcome with the request token. After redemption, if permission
returns before the original deadline, the caller can bind windows again with
the same grant.

Repeated scoped requests and requests from a competing scope on the
same peer return `busy`. Legacy clients still share one peer-level session until
Core adopts scopes. See the [host protocol](../../../docs/rome-node.md#chat-scoped-computer-use)
and the [host isolation issue](https://github.com/rome-os/rome/issues/2195).

### Rome Cloud certificates

The helper verifies `certificateChain` with Apple's basic X.509 policy against
the dedicated public roots in [RomeCloudTrust.swift](RomeCloudTrust.swift).
It checks the supplied path offline, including signatures and validity dates.
The leaf must be an end-entity certificate with a lifetime of at most seven days.
Its Subject Alternative Name must
include a URI with this exact prefix followed by the raw 32-byte controller
public key in unpadded Base64url.

```text
urn:rome:computer-use:origin:rome-cloud:ed25519:<controller public key>
```

The production `productionRoots` array is empty. A helper with no pins rejects
every presented chain. To enable issuance, the maintainers of
`amantru/rome-cloud` supply the public root certificate. Add its DER as one
canonical Base64 string in that array. For a PEM certificate, use the Base64
body with the line breaks removed. The signed helper carries the pins.
Only the self-test build includes the fixture certificates. Its test server trusts the fixture roots only with `--trust-fixture-roots`.

Rome Cloud can renew leaves and intermediates under the same root. To rotate a
root, first release helpers with both pins. Continue issuing chains under the old
root until the targeted helpers have the new pin. Then switch issuers. Remove
the retired pin in a later helper release after its chains have expired.

For a valid chain, the challenge carries `authVersion: 2`, `verifiedOrigin: "rome_cloud"`, `certificateDigest`, `nodeId`, and `peerId`.
The digest is the lowercase hex SHA-256 digest of the leaf DER.
The helper echoes both IDs from `hello.controller`. Sign these UTF-8 fields with one LF between fields and no final newline.

```text
rome-computer-use-auth-v2
<instance>
<decimal helperPid>
<decimal hostPid>
<challenge>
<publicKey>
<scope>
<consentMode>
<verifiedOrigin>
<certificateDigest>
<nodeId>
<peerId>
```

After the signature arrives, the helper checks the chain again before consent.
The successful grant includes `verifiedOrigin: "rome_cloud"`.
The helper rejects a bad chain with `invalid_certificate` and a bad signature
with `auth_failed` before opening the dialog.

### Remote controller handshake

In `system.info`, the `computer_use` capability advertises `controllerAuthVersions: [1]` while `productionRoots` is empty.
When the helper ships production roots, change the advertised versions to `[1, 2]`.
On that host, call `computer.request_access` with
`{controller: {publicKey, label?, certificateChain?}}`. The host sets
`scope` to `remote` and `consentMode` to `session_only`. A
`challenge_required` response contains `challengeId`, `instance`, `helperPid`,
`hostPid`, `challenge` and `authVersion`. For v2 it also contains the
verified origin, leaf digest, and both IDs.
Before signing, Rome Cloud checks that `nodeId` matches the device it addressed and `peerId` matches its own gateway peer ID.
Pass both expected IDs from the outgoing request context in the controller argument to `authorizationPayload` from `@rome-os/node-core`.
The function rejects either mismatch before producing the bytes to sign.
These checks prevent another node from relaying a challenge for a different device or requesting peer.
From the same peer, send
`{challengeId, signature}` to the same action within 60 seconds. A challenge
accepts one signature attempt. A wrong peer, unknown challenge ID, or invalid
signature returns `auth_failed`. Malformed action arguments return `invalid_request`. Poll `computer.status` with the returned
`requestId` for the consent outcome. Calling `computer.request_access` with
`{}` returns the current snapshot, including a pending challenge. For an
authorized session, it rechecks the grants and returns the same `requestId`.
After a `{controller}` request, `computer.request_access({})` returns `busy` until the helper issues its challenge.
With no active request, it starts session consent. A second controller request
returns `busy` while the peer has an active request.

Each peer can launch the helper up to 64 times in ten minutes. A certificate
rejection counts toward that limit and releases the active slot. Further
launch requests return `busy` until a launch falls outside the window.

### System permission after approval

With `hello.params.includeAccess` set to true, the helper checks Accessibility
and Screen Recording and returns the permission snapshot in `result.access`.
A missing grant blocks window operations for up to five minutes. If a grant
is missing when the user approves the connection in the local dialog, the helper opens
`--setup-permissions all` and reports the result in `guideOpened`. A connection
that reused a Keychain grant reports `guideOpened: false` and cannot open or
refocus the guide. Clients that omit `includeAccess` receive permission errors
from individual window operations.

| Method | Parameters | Result |
| --- | --- | --- |
| `access_status` | Omit for a snapshot. Pass `{afterRevision}` to wait for a change, including after authorization. | `{status: "authorized", revision}` or `{status: "needs_system_permission", revision, missing, guideOpened}` |
| `open_permission_guide` | Omit | Rechecks the grants and returns the snapshot. Opens or focuses the guide if a grant is missing and local approval permits it. |

`missing` contains `accessibility`, `screen_recording`, or both. Each helper
connection accepts one outstanding watch. Revoking a grant releases all
bindings and starts a new five-minute deadline on the same connection.
After the grant returns, bind the window again. When the permission deadline
expires, the helper sends a terminal `permissions_expired` error with a null
ID and closes the socket. Locking the Mac, putting it to sleep, or stopping
the session locally seals input. An opted-in host immediately receives a
`cancel_requested` error with a null ID. The helper sends
`session_stopped` once cleanup is confirmed and closes the socket.

A fresh Screen Recording probe can see a grant before the serving process.
In that case the approved helper starts another instance through LaunchServices.
The two instances check each other's kernel socket peer, process generation,
signing requirement, team and code hash. The fresh instance verifies its own
grants before it accepts window operations. It exits when the approved
helper closes the private socket or exits.

### Language and source identity

The helper uses built-in text for the consent dialog and menu bar. It
accepts English (`en`), Japanese (`ja`), simplified Chinese (`zh-Hans`),
and traditional Chinese (`zh-Hant`). It matches language tags without
regard to case. It maps `zh`, `zh-CN`, `zh-SG`, and `zh-Hans` tags to
`zh-Hans`. It maps `zh-TW`, `zh-HK`, `zh-MO`, and `zh-Hant` tags to
`zh-Hant`. It also accepts regional tags such as `en-US` and `ja-JP`.
If the requested tag has no match, the helper tries system preferred
languages in order, then uses `en`. The helper writes the warnings and
computes the fingerprint.

The alert shows the verified host process and PID, the full canonical
executable path, and available code-signing information. If a controller
proved possession of its key, the alert shows its fingerprint alongside
those fields. A certified controller shows a seal and **Verified source: Rome Cloud**.
An uncertified controller shows its display name under **Claimed by requester** unless the name matches Rome Cloud regardless of case.
All fields appear directly in
the alert without scrolling or expanding a section.

The fingerprint is the first 16 bytes of SHA-256 of the raw public key.
It uses eight groups of four uppercase hexadecimal digits, such as
`21FE-31DF-A154-A261-626B-F854-046F-D227`. The alert shows four groups on
each line. The menu, protocol, and commands use the full hyphenated form.
The helper matches grants by the full public key.

### Manage trusted keys

The helper checks for a limit of 32 grants at enrollment. Each public key
has its own item in the macOS data protection Keychain. The item uses
service `com.rome.computer-use.authorized-keys` and the full Base64 public
key as its account. The item stays on the device and becomes available
after the first unlock. The controller keeps its private key.

During a session, open the menu bar item to stop computer use, revoke the
current persistent source and stop, or revoke all stored keys. Revoking all
keys leaves a session-only grant active. A persistent session ends when its
grant disappears or changes. The helper checks the grant once a second
while idle and before window operations. If revocation fails, the menu
action shows an error. Window controls for a persistent session stay stopped.

Run these commands on the executable inside the signed app bundle.

```sh
helper="/path/to/Rome Computer Use.app/Contents/MacOS/RomeComputerUse"
"$helper" --list-keys
"$helper" --revoke-key 21FE-31DF-A154-A261-626B-F854-046F-D227
"$helper" --revoke-keys
```

`--list-keys` prints JSON with `fingerprint`, `label`, `scope`, and
`enrolledAt` in Unix seconds. `--revoke-key` takes the eight-group uppercase
fingerprint and refuses an ambiguous match. `--revoke-keys` removes every
grant in one Keychain operation. On failure, either revoke command writes
an error code to standard error and exits with a nonzero status. New
persistent grants require approval in the consent dialog.

## Threat model

macOS grants Accessibility and Screen Recording to the helper as a separate
TCC responsible process. A generic `node` binary can run arbitrary JavaScript,
including package install scripts. Rome's Electron app disables library
validation to load native modules. A valid process signature does not
identify the code making the request, and a process running as the same user
can create bootstrap files of its own.

The per-launch secret and HMAC bind the Unix socket handshake to its host.
The Ed25519 signature proves possession of the controller key. The scope is
the caller's claim about where it keeps that key. For `remote`, compare the
fingerprint with the one on the remote host before approving. For `local`,
any process running as the same user that can read the private key can
control the Mac unattended until the grant is revoked.

**Deny** is the default and shows the remaining seconds until the
consent deadline. The approval buttons unlock when the dialog stays
focused and clear for 0.5 seconds. Approval requires a fresh gesture. A
left mouse press or key press during the wait restarts it. Overlapping
windows and system overlays such as screenshot selection pause confirmation.
System shields and unknown owners at shield level or higher block desktop
access. The authenticated Window Server cursor is exempt.

The remote-overlay allowlist currently contains UU Remote's server. The
helper requires a verified Apple Developer ID signature with the exact
Team ID and signing identifier, Hardened Runtime, a layer at or above the
screen saver, and `kCGWindowSharingState == 0`. A matching overlay leaves
the console available. Approval also requires AppKit to hit the alert at
the dialog and button centers. For window input, AppKit must hit the bound
window at the pointer location or at a point within the overlap for keyboard
input. Untrusted intersecting overlays block these actions even if they
accept no clicks. AppKit can route an alert hit to its verified backing
window while rendering the alert in a child window.

Window input can also exempt the system Dock at the `.dockWindow` level.
The helper checks the canonical `/System/Library/CoreServices/Dock.app/Contents/MacOS/Dock`
path and requires an `anchor apple` signature with the `com.apple.dock` identifier.
At the pointer location or per-display keyboard probes, AppKit must hit
the bound window, a normal window below the Dock, or—for keyboard input—an
allowed window owned by the target app below the screen-saver level.
After hit-testing, the helper refreshes the stack and rechecks the process
identity if the Dock window remains present.

Once clear, the dialog waits for a full 0.5 seconds of focus again. The
helper checks focus, visibility, and eligibility again before approving.
Periodic window visibility checks run in the background.

An authorized host can list eligible open windows and their titles.
The authenticated host can hold bindings to several distinct windows at once.
Each binding limits observation and actions to its own window. The helper
checks the Accessibility root and element membership before dispatch.
The **Rome Computer Use** menu shows the number of bound windows.
For a controller, the menu and its revoke action show the key fingerprint.
Both identify Rome Cloud as verified only when this connection proves its
origin. Otherwise, both mark the controller’s enrolled or claimed name as
unverified.
**Stop Computer Use** clears every binding and ends the session.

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
| `scope_info` | `nonce`, `proof`; optional, at most once, before `hello` | `instance`, `helperPid`, `helperProof`, `scopedConsent:true` |
| `hello` | `nonce`, `proof`, optional `locale`, `consentMode`, `controller`, `scope` | `instance`, `helperPid`, `helperProof`, and a session grant or controller challenge |
| `authorize` | `signature` | Session or persistent grant |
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
Each dimension is at most 2048 pixels, with at most 3145728 pixels in total.
`observe(screenshot: true)` takes a separate single-frame screenshot at up to
the wire size limit. Its desktop-independent filter covers the requested
binding's window.

## Stop and failures

One serial window worker serves `windows`, `bind`, `unbind`, `observe` and
`act`. An overlapping request for that slot gets `busy` even when the
requests target different windows. `status`, `stop` and `cancel` use the
socket reader and can reply out of order while a window operation is busy.
`kill -USR1 HELPER_PID` provides a local stop, and `SIGTERM` seals admission
and exits. **Stop Computer Use** also seals admission and exits. Locking the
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
| `invalid_certificate` | The helper could not verify the controller certificate chain or its key binding. |
| `auth_required`, `auth_failed` | Controller authorization is pending, or proof failed and the connection closes |
| `consent_denied`, `consent_expired`, `cancelled` | Local rejection, consent timeout, or interruption, respectively |
| `needs_system_permission`, `permissions_expired` | System grants are missing, or the permission deadline expired |
| `key_store_unavailable`, `trusted_key_limit` | Keychain access failed or the grant list is full |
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
the host can report `on` from a live, authorized legacy session. An explicit
cancel or confirmed local menu stop in the legacy session keeps the peer `off`
until that session ends. Scoped sessions do not change the public capability or
advertised actions.

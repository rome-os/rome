# Rome for iOS

A native SwiftUI app for Rome. Chat (the Concierge) is the home screen. The mascot in a chat's header opens the Agent page, whose Tasks tab lists what runs for that chat and whose Outputs tab lists the files its agent wrote or showed; a task's question or approval is answered at its card in the chat. Sign-in goes through Rome Cloud, and the app opens an instance on its own: the one this device used last, else the only running one, else the first running one.

## Build and run

Open `Rome.xcodeproj` in Xcode and run the `Rome` scheme on an iPhone simulator, or from the command line:

```bash
xcodebuild -project Rome.xcodeproj -scheme Rome -destination 'platform=iOS Simulator,name=iPhone 17' build
```

Chat cards are drawn with Google's A2UI Swift package, which runs a build plugin and uses Swift macros. Xcode asks once to trust them. On the command line, add `-skipPackagePluginValidation -skipMacroValidation` to any `xcodebuild` command, or it fails before compiling.

If Xcode reports that CoreSimulator is out of date, finish Xcode's first launch once: `sudo xcodebuild -runFirstLaunch`, then `xcodebuild -downloadPlatform iOS` if no iOS runtime is installed.

Device builds need a team: copy `Config/Local.xcconfig.example` to `Config/Local.xcconfig`, which sets `DEVELOPMENT_TEAM` to Rome's own team, Amantru, Inc (`4YWXB26F39`). Debug and Release both sign with it, because pushes are sent with that team's APNs key and reach only apps it signed. Debug builds use the bundle id `cc.romeos.mobile.dev` and the name "Rome Dev"; Release builds are the TestFlight app (see "Release to TestFlight").

### On a physical iPhone

Signing is automatic and authenticates with the team's App Store Connect API key, so it works without an Apple ID in Xcode. Command-line builds often cannot see Xcode's signed-in account, even right after signing in, and then fail with "No Accounts". Keep the key's arguments in a shell array (see "Signing with the API key"). `xcrun devicectl list devices` gives the phone's identifier; the phone needs Developer Mode on.

```bash
xcodebuild -project Rome.xcodeproj -scheme Rome -configuration Debug -destination 'id=<device-id>' -derivedDataPath /tmp/rome-device -allowProvisioningUpdates -allowProvisioningDeviceRegistration "${ASC_KEY[@]}" build
```

```bash
xcrun devicectl device install app --device <device-id> /tmp/rome-device/Build/Products/Debug-iphoneos/Rome.app
```

```bash
xcrun devicectl device process launch --device <device-id> --terminate-existing cc.romeos.mobile.dev
```

Installing works on a locked phone, but launching does not: it fails with "Locked", so unlock the phone first.

A phone keeps an installed app's team. A build signed by another team is refused with "MismatchedApplicationIdentifierEntitlement", so delete the app from the phone first; that also deletes its sign-in. The first launch right after installing from a new team can fail with "Application failed preflight checks"; launch again.

### On an iPad

The app runs on iPhone and iPad. A phone stays in portrait except while playing a full-screen video; an iPad turns to every orientation and works in Split View, Slide Over and Stage Manager windows. Layout goes by width, never by device: on a regular width the drawer is pinned beside the page, and the header's drawer button slides it away and back; on a compact width, such as a narrow iPad window, the drawer slides out as on a phone. Both are one view tree in `MainShell` that only changes frames and offsets, so a window resized across the two keeps the open page and its state. Conversations keep one centered column of `Metrics.readableWidth` (720 pt) at most. Check a screen change on an iPad simulator too, for example `name=iPad Pro 13-inch (M5)`.

## Release to TestFlight

Release builds are the TestFlight app: bundle id `cc.romeos.mobile`, name "Rome", HTTPS to `https://romeos.cc` only, and no demo data, snapshot runner, debug environment variables or Mac Catalyst. Debug builds are `cc.romeos.mobile.dev`, named "Rome Dev", so both can sit on one phone. `MARKETING_VERSION` is in `Config/Base.xcconfig`.

TestFlight ships under Rome's own Apple Developer team, not a personal one. The archive command passes that team on the command line, so it signs with it whatever `Config/Local.xcconfig` says. The build number is the archive time in UTC, `YYYYMMDDHHMM`. It always increases whatever branch you archive from, so no upload needs a manual edit.

1. Raise the minimum instance versions from `Config/pending-minimum.json`, from the repository root:

   ```bash
   node ios/Tools/bump-minimum.mjs
   ```

   It fetches the tags and takes the newest published server release: a `v1.*` tag whose GitHub release exists and is neither a draft nor a prerelease, asked through `gh`. A tag is pushed before its image builds, so a tag alone is not a release. When `gh` cannot say, it stops and raises nothing. It then checks that the release contains the server change of every entry. If one is missing it stops with "Release the server first" and changes nothing: release the server, then run it again. Otherwise it sets `minimumInstanceVersion` to that release, and `blockingMinimumInstanceVersion` too when an entry is `blocking`. It never lowers either, and it empties the pending file. It commits nothing: review the two files and commit them with the build. With no entries it says so and changes nothing.

   The archive in step 2 checks this: while the pending file has entries, the Rome target's "Check pending minimums" build phase fails it with "Run node ios/Tools/bump-minimum.mjs first" and lists them. The phase runs `bump-minimum.mjs --check` only when archiving the Release configuration, so builds, tests and CI's Release build are not affected. It needs `node`: Xcode's own PATH has none, so the phase also looks in the usual install folders (fnm's default, Homebrew, Nix).

2. Archive (local only, safe to run):

   ```bash
   xcodebuild -project Rome.xcodeproj -scheme Rome -configuration Release -destination 'generic/platform=iOS' -archivePath /tmp/rome-archive/Rome.xcarchive -allowProvisioningUpdates "${ASC_KEY[@]}" DEVELOPMENT_TEAM=<ROME_TEAM_ID> CURRENT_PROJECT_VERSION=$(date -u +%Y%m%d%H%M) archive
   ```

3. Upload to App Store Connect. **This publishes a build: run it only with the lead's go.** `Config/ExportOptions.plist` uses the `app-store-connect` method with the `upload` destination, so exporting is the upload:

   ```bash
   xcodebuild -exportArchive -archivePath /tmp/rome-archive/Rome.xcarchive -exportOptionsPlist Config/ExportOptions.plist -exportPath /tmp/rome-archive/export -allowProvisioningUpdates "${ASC_KEY[@]}"
   ```

   The App Store Connect app record for `cc.romeos.mobile` must exist first.

   No certificate needs to be on the Mac beforehand. The first archive creates an Apple Development certificate for the team in the keychain, and the export signs with the team's Apple Distribution certificate, which Xcode keeps in the cloud. The upload ends with "Uploaded package is processing"; App Store Connect then processes the build before TestFlight lists it.

   The archive is signed with the development profile, so its app reads `aps-environment` = `development` even in Release. The export re-signs it with `production`. To check that before uploading, export once with `destination` set to `export` in a copy of `ExportOptions.plist`, then read the entitlements of the app in the `.ipa`.

4. Once App Store Connect shows the build as VALID, tag the commit you archived, and publish a GitHub prerelease for it:

   ```bash
   git tag -a ios-v<MARKETING_VERSION>-<build> <archived commit> -m "iOS TestFlight build <build> (<MARKETING_VERSION>)"
   git push origin ios-v<MARKETING_VERSION>-<build>
   gh release create ios-v<MARKETING_VERSION>-<build> --verify-tag --prerelease --latest=false --title "iOS <MARKETING_VERSION> (<build>) — TestFlight" --notes-file <notes>
   ```

   The archived commit is the one that carries the raised minimums. A squash merge gives main a different commit, so tag the archived one. The tag keeps it reachable after its branch is deleted. The notes say what changed for a tester: one line per PR since the previous `ios-v*` tag, grouped under New and Fixes, with the PR number. They also give the minimum instance versions before and after the bump. The `ios-` prefix keeps these tags out of `bump-minimum.mjs`, which reads only `v1.*`, and out of the server image build, which runs on `v*`. A prerelease never becomes the repository's latest release.

5. Merge the archived commit's branch into main.

6. Delete `/tmp/rome-archive` when the build shows up in App Store Connect.

### Signing with the API key

Every signed build passes a team App Store Connect API key. Keep its arguments in a shell array, so zsh hands each one to `xcodebuild` as a separate argument:

```bash
ASC_KEY=(-authenticationKeyPath "$HOME/.appstoreconnect/private_keys/AuthKey_<KEY_ID>.p8" -authenticationKeyID <KEY_ID> -authenticationKeyIssuerID <ISSUER_ID>)
```

A path with `~` inside quotes is not expanded, and the arguments joined into one string reach `xcodebuild` as one; both fail with "Authentication failed". The key needs the Admin role, because the export creates or uses the cloud-managed distribution certificate. Its `.p8` stays outside every repository, at that path with mode 600. App Store Connect offers the file for download only once. A build with `ASC_KEY` unset in the shell signs with Xcode's account instead, so a personal Apple ID still works wherever `xcodebuild` can see it, and the Admin key is needed only on the Mac that ships builds.

The key registers bundle ids, devices (with `-allowProvisioningDeviceRegistration`, as in the phone build) and profiles, but cannot create an App Group. A new group is made once on the Apple Developer site (Identifiers → App Groups) and ticked under App Groups on each App ID that uses it. `group.cc.romeos.mobile` and `group.cc.romeos.mobile.dev` already exist, on the app's and the widget's App IDs.

To check a Release build without signing: `xcodebuild -project Rome.xcodeproj -scheme Rome -configuration Release -destination 'generic/platform=iOS' -derivedDataPath /tmp/rome-release CODE_SIGNING_ALLOWED=NO build`.

### App Store screenshots

The store posters put a headline over a raw screenshot in a plain device frame. Their copy lives at the top of `Tools/app-store-posters.swift`, and they come out at the raw shots' sizes, without an alpha channel, which App Store Connect refuses:

```bash
swift Tools/app-store-posters.swift <shots dir>
```

It reads `<shots dir>/<name>.png`, for the names listed in the script, and writes `<shots dir>/posters/<name>.png`. The raw shots are iPhone 17 Pro Max (1320x2868) and iPad Pro 13-inch (2064x2752) screens in light mode, running the demo with `ROME_DEMO_STORE=1` and `-AppleLanguages "(en)"`, after `xcrun simctl status_bar <udid> override --time 9:41` with full bars and battery. Take them with `xcrun simctl io <udid> screenshot`, not from a snapshot run: snapshot images have no status bar, and they draw sheets over a black stand-in. Set the iPad's Multitasking to Full Screen Apps first, so no window-resize mark shows.

## Push notifications

The Push Notifications capability is on for both builds: `Config/Rome.entitlements` sets `aps-environment` from `ROME_APS_ENVIRONMENT` in `Config/Base.xcconfig`, `development` for Debug and `production` for Release. The same value tells Rome Cloud whether the token is for the APNs sandbox or production. Mac Catalyst builds sign without it, so the ad-hoc signed test and snapshot runs still launch.

The app asks for permission from a card in Chat, never at launch, and registers its token with Rome Cloud (`POST /api/devices`) on every launch while signed in. On a simulator, send a push to the Debug build with a payload file:

```bash
xcrun simctl push booted cc.romeos.mobile.dev push.json
```

```json
{"aps": {"alert": {"title": "Rome", "body": "Your report is ready"}}, "rome": {"instanceId": "<instance id>", "chatId": "<chat id>"}}
```

While the app is open the push shows no banner; the chat updates from live events. A tap opens the instance named in `rome.instanceId`, then its Concierge.

## Apps widget

`RomeWidget` is a small home-screen widget: a 2×2 grid of the open instance's apps. The app writes the apps list and small icons to the App Group (`group.<bundle id>`, `ROME_APP_GROUP` in `Config/Base.xcconfig`) whenever it loads the list, and records each app it opens. The widget only reads that copy. It never calls the network or holds the session. A tap opens `rome://app/<instanceId>/<appId>` (`rome-dev://` for Debug), and the app switches instance first when it has to, as a tapped push does.

Device and TestFlight builds sign the widget as `<bundle id>.widget` with the App Group on both IDs, so both must exist on Rome's team. The Simulator needs neither. To try it there, run with `ROME_DEMO=1`, go home, long-press, then choose Edit → Add Widget → Rome Dev.

## Sharing to Rome

`RomeShare` puts Rome in other apps' share sheets, for files, photos, links and text. It has no page of its own: it copies what is shared into the App Group (`ShareInbox`), opens the app at `rome://share` (`rome-dev://` for Debug) and closes. The app takes the share out of the App Group and shows **Send to** (`SendToScreen`): a new chat, Chat, or a topic chat. The picked chat opens with the share in its message field, unsent. Cancel drops it. The link carries nothing, and does nothing when no share is waiting. A share that arrives before sign-in waits for it.

iOS gives share extensions no supported way to open their app. `ShareViewController` finds the `UIApplication` in the extension's process and calls `open(_:options:completionHandler:)`, which works on iOS 27; the older `openURL:` does nothing there. After an iOS update, check it again on a device.

Device and TestFlight builds sign the extension as `<bundle id>.share` with the App Group on its App ID, as for the widget. To try it in the Simulator, share a file from the Files app.

## Voice conversation Live Activity

While a voice conversation runs, the Lock Screen and the Dynamic Island show Rome's mascot on an ember circle, the time since it started, and buttons to mute and end it (`RomeWidget/VoiceConversationLiveActivity.swift`). It says only that a conversation runs, for how long and whether the microphone is muted: it holds no words and does not follow the voice. The system counts the time up each second, as on a call, from the start time in its attributes. The app updates the activity only when the microphone is muted or unmuted, from either place. The compact Dynamic Island shows the mascot and the time, the minimal one the mascot, and the expanded one the buttons below. The app starts it as the conversation starts and ends it as the conversation ends, however it ends (`VoiceConversationLiveActivityPresence`). One left by an app killed or crashed mid-conversation ends when the app next launches. A tap outside the buttons opens Rome. Its attributes are in `Shared/`, beside the mascot's paths, which the app and the widget both draw.

A conversation belongs to the open instance, not to a message field (`Workspace.voiceConversation`): it ends only by its end button, the Lock Screen's, an error, or the instance closing. Leaving its chat, opening a thread or Settings, or pulling out the drawer keeps it going, and any other page shows `VoiceConversationReturnSlot` in its own banner column, below its header and status, to go back or end it. Archiving or deleting the conversation's topic chat ends it. Only the conversation's own chat shows mute and end in its field; another chat's field keeps Send, and voice input hides while a conversation runs, since both would use the microphone.

The buttons are `LiveActivityIntent`s (`Shared/VoiceConversationRemote.swift`), which iOS runs in the app's own process, where the conversation runs, even with the screen locked. The running `VoiceConversationController` registers with `VoiceConversationRemote` and lets go when it ends, so a tap with no conversation running does nothing. The mute button carries the state it offers rather than a toggle, so a second tap before the card redraws, or a tap on a card that has not caught up, still does what the button showed. The intents are hidden from Shortcuts.

It lives in the existing widget extension, so a TestFlight build needs nothing new on the Apple Developer site: no capability, entitlement, App ID or App Group. Both Info plists set `NSSupportsLiveActivities`. It is started from the app, never by a push, so it needs no push token and no APNs change. The guardian can turn it off under Settings → Rome → Live Activities, and the conversation runs the same without it. Mac Catalyst has no Live Activities, and builds none. To see it in the Simulator, pick an iPhone with a Dynamic Island, start a voice conversation, then lock the screen (⌘L) or go home.

## Debug modes

Debug builds read these environment variables (set them in the scheme's Run options):

| Variable | Effect |
|---|---|
| `ROME_DEMO=1` | Opens built-in demo data: every task state, an approval, a question, a failed task. Also available by long-pressing "Rome" on the sign-in screen. |
| `ROME_DEMO=update` | Opens the demo data on a Rome below the app's minimum version, so the update page covers the app; "Update now" finishes after a few seconds. |
| `ROME_DEMO=update-offered` | Opens the demo data on a Rome behind its latest release but new enough for the app: the drawer's upgrade row offers the update. |
| `ROME_DEMO=visitor` | Opens the demo data as a dashboard admin of a shared Rome. |
| `ROME_DEMO=older-topics` | A short topic list with recent, pinned, unread and older chats for drawer checks. |
| `ROME_DEMO_STORE=1` | With the full demo data (`ROME_DEMO=1` or a snapshot run): the cut the App Store screenshots use, with no error-state chats in the drawer, an idle header, and the trip and main chats starting below the header. |
| `ROME_DEMO=many-apps` | Opens the demo data with a screenful of apps, for the Apps grid and the widget. |
| `ROME_PERF=<scenario>` | With `ROME_DEMO=long-chat` (`ROME_DEMO=1` for `threadfocus`): runs one scenario for about 20 s and logs frame hitches and how often rows, screens and parses ran (`PerfProbe`). Scenarios: `idle`, `idle-apps`, `stream`, `stream-apps`, `taskstream`, `sections`, `settings`, `scroll`, `chats`, `paging`, twelve flings up through older pages, and `threadfocus`, eight reply-chain open/close cycles, and `pagingdown`, ten flings back down after paging past 520 messages (add `ROME_DEMO_PAIRS=300`, a deeper chat with pictures and cards). Both report `holdDriftPt`, how far a row mid-screen moved while each fling rested, and the time each older page took to go in. The result is in the log (category `Perf`) and in `tmp/perf-<scenario>.txt` in the app's container. |
| `ROME_LOCAL_ORIGIN`, `ROME_LOCAL_USER`, `ROME_LOCAL_PASSWORD` | Signs in to a Rome on this Mac with a local test guardian instead of Rome Cloud. |

**A chat with every card state.** To look at the app's cards and lines against a dev stack, fill a chat with copies of the main Chat's cards (tasks, questions and approvals in every state the stack holds, forwarded results, a connect card, model switches and stored model errors). Test data only, on a dev stack, never a real instance. Make a chat (`POST /api/concierge/chats` with a name such as `zz-all-card-states`), then run the script inside the dev container, never from the host:

```bash
docker exec -i rome-rome-1 python3 - <chat id> < ios/Tools/card-states-chat.py
```

Lines that come from a turn's trace (a renewal, a failed turn) are not copied: for those, read the demo data (`ROME_DEMO=1`) or the main Chat.

The stacking game ("Build Rome") opens from the update page while a Rome upgrades, or with ten quick taps on the big mascot of the Agent page (a tap on a chat header's mascot opens it). To reach the update entry without a real upgrade, launch with `ROME_DEMO=update` and tap "Update now": the demo upgrade runs for about 8 seconds, and "Play a game" shows under its status line. The best score stays on the device, across sign-out.

To run a local Rome for this, start core with its own profile so it does not touch `~/.rome/default`:

```bash
ROME_PROFILE=ios-test pnpm --filter @rome/core start
```

The API listens on `http://127.0.0.1:4141`. Create the guardian once with `POST /api/onboard/create-account` and turn on Concierge with `PUT /api/settings {"experimentalConcierge":true}`.


### Against a local Rome Cloud

To test Cloud sign-in, instance listing and visitors against a Rome Cloud on this Mac, build Debug with its origin on the command line, never in a committed file:

```bash
xcodebuild -project Rome.xcodeproj -scheme Rome -destination 'platform=iOS Simulator,name=iPhone 17' -derivedDataPath /tmp/rome-sim ROME_CLOUD_ORIGIN=http://cloud.rome.localhost:3000 build
```

Debug allows plain HTTP to names under `localhost`. The app opens an `http://` instance only while Rome Cloud itself is on `http://`, which is only ever a Cloud on this Mac: Release always signs in with `https://romeos.cc`.

## Apple Health and device connections

Each capability of the phone is a device connection under Settings → Connections → This iPhone: Apple Health and Device. A connection is declared once in `Rome/Node/Capabilities` (its id, prefix, operations, `personal`, the source it syncs into) and listed by `NodeCapabilityRegistry`, which answers `system.info` and builds the report `DeviceConnections` sends to the open Rome (`PUT /api/device-connections`). Connecting Health asks iOS, then turns on its Live access and Sync for the open Rome. Apple Health reaches Rome two ways:

- **Sync** (`Rome/PersonalData`): the app backfills the Health history once, up to 6 months, or as much as the guardian allows in the Health sheet (iOS 27 offers "Past 30 days"), then pushes what changed to the personal-data store of the Rome open now, if that Rome's own switch is on (each Rome has its own switch, anchors, history and Delete; another Rome waits until it is open again) (`POST /api/personal-data/ingest`, see [`docs/personal-data.md`](../docs/personal-data.md)): on HealthKit background delivery, on return to the front (at most every 15 minutes) and on Sync now. Anchors per type move only once the Rome has the batch. It reads nothing while the phone is locked or sync is off, and an expired session stops it until the guardian signs in again. Background delivery needs the `com.apple.developer.healthkit.background-delivery` entitlement, which the App ID must have too. Sync now sits on the Sync status line of Health's connection page; Sync history, with Delete uploaded data, is under it. Turning sync off pauses the Rome's source and keeps what the Rome has; turning it on again goes on from the anchors.
- **Live** (`Rome/Node`): while any connection's **Live access** is on (one switch per capability per phone, off until connected), the app connects the phone as a rome-node device while it is in front, and an agent can run `health.stats` and `health.samples`. A live Health answer starts a catch-up sync; live results are never stored. The wire protocol, arguments and audit log are in [`docs/rome-node.md`](../docs/rome-node.md#iphone).

HealthKit needs the `com.apple.developer.healthkit` entitlement in `Config/Rome.entitlements` and `NSHealthShareUsageDescription` in both Info plists. Both builds read only. `NSHealthUpdateUsageDescription` is in `Config/Info-Debug.plist` alone, for the Debug seeding below. A build on a physical iPhone or TestFlight also needs the HealthKit capability on the App ID `cc.romeos.mobile` (and `.dev`) in the Apple Developer portal, and the App Store privacy answers need Health and Fitness data (the privacy manifest lists both).

The Simulator's Health is empty. Launch a Debug build with the argument `-RomeSeedHealth` and it writes a week of steps, heart rate, sleep (with overlapping records) and three runs, once per install:

```bash
xcrun simctl launch booted cc.romeos.mobile.dev -RomeSeedHealth
```

It asks for Health access in one system sheet (tap "Turn On All", then "Allow"). To try the actions, sign in on the Simulator, then from a Rome with rome-node run `rome-node device describe <iphone>` and `rome-node device run <iphone> health.stats --args '{"type":"stepCount","interval":"day","start":"2026-11-03","end":"2026-11-09"}'`. The phone must be unlocked and the app in front.

## Instance versions

The app has two minimum instance versions, both in `UpdateGate` (`Rome/Features/Update/InstanceUpdater.swift`). `blockingMinimumInstanceVersion` is the oldest release whose API Chat itself works with. An instance below it gets the update page over the whole app, with no way past it but updating, and the page says the app cannot be used meanwhile. `minimumInstanceVersion` is the oldest release with every API the app calls. An instance below it, but at or above the blocking one, gets the update page once, with one button, Update in background: the page closes and the upgrade runs as one started from the drawer, below. The page does not come back for that release on that instance, a failure or a relaunch included. An instance at or above both that is behind its latest release only gets an offer, a row in the drawer. A tap asks to confirm, then the upgrade runs in the background: the row shows its progress, and a failure with Retry. Once the instance answers on the new release, the app refreshes in place and says "{Agent} updated to X" once above the composer. Rome Cloud reporting the instance as no longer upgrading while it still answers on its old release ends the wait as failed, before the 40-minute timeout. Visitors get the same update flow as the guardian, the update itself included. When Rome Cloud cannot answer the check, as for a Rome it does not run, the app reads the instance's own `/build-info`: below the blocking minimum the page covers the app with only Try again, since only the owner can update that Rome.

Nobody edits the two constants by hand. A PR that starts calling an API the latest server release lacks adds an entry to `Config/pending-minimum.json`, and `Tools/bump-minimum.mjs` applies the entries before a TestFlight build (see "Release to TestFlight"). An entry is `blocking` only when Chat itself (sending, reading, streaming) needs the API; most new APIs belong to one feature, so most entries are `background`, and the rest of the app keeps working while the instance updates. Anything else the app reads from an older supported instance is optional and degrades quietly. The one exception is a cleanup that drops the paths kept for older instances: it raises both constants together by hand to a published release, as 1.1.247 did (#3103), so an instance the deleted paths served gets the blocking page instead.

## Tests

Unit tests use Swift Testing. They run on a simulator, or on Mac Catalyst when no simulator is available:

```bash
xcodebuild test -project Rome.xcodeproj -scheme Rome -destination 'platform=macOS,variant=Mac Catalyst' CODE_SIGN_IDENTITY=- CODE_SIGN_STYLE=Manual
```

The `Rome` scheme runs them one at a time. They share one app and its main thread, and in parallel all of them started at once and starved each other for minutes on CI, so tests that wait for a page or a frame timed out. Keep the scheme's setting: a run with `-parallel-testing-enabled YES` also clones the simulator into `~/Library/Developer/XCTestDevices`, and an interrupted run leaves its clones there; they once reached 57 copies. When nothing is testing, clear the leftovers with `xcrun simctl --set ~/Library/Developer/XCTestDevices delete all`.

The scheme runs tests in English (US region), whatever the Mac's language. `LocalizationTests` checks that every key in `Rome/Localizable.xcstrings` has Simplified Chinese text.

`LiveIntegrationTests` runs only when `TEST_RUNNER_ROME_LOCAL_ORIGIN`, `TEST_RUNNER_ROME_LOCAL_USER` and `TEST_RUNNER_ROME_LOCAL_PASSWORD` are set. It reads every surface the app reads and sends one real message to the Concierge.

## Snapshots

With `ROME_SNAPSHOT_DIR` set, a debug build opens the demo data, walks every screen in light and dark, writes one PNG per screen, and quits. Run it on Mac Catalyst:

```bash
xcodebuild -project Rome.xcodeproj -scheme Rome -destination 'platform=macOS,variant=Mac Catalyst' -derivedDataPath /tmp/rome-cat CODE_SIGN_IDENTITY=- CODE_SIGN_STYLE=Manual build
ROME_SNAPSHOT_DIR=/tmp/rome-shots /tmp/rome-cat/Build/Products/Debug-maccatalyst/Rome.app/Contents/MacOS/Rome
```

The app follows the system language: English, or Simplified Chinese on a Chinese system. To capture one language, pass it to the app:

```bash
ROME_SNAPSHOT_DIR=/tmp/rome-shots-zh /tmp/rome-cat/Build/Products/Debug-maccatalyst/Rome.app/Contents/MacOS/Rome -AppleLanguages "(zh-Hans)"
```

`ROME_SNAPSHOT_ONLY=04-chat,06-tasks` limits the run to some screens, and `ROME_SNAPSHOT_STYLE=light` (or `dark`) to one style. When every PNG of a style comes out the same image, the window stopped redrawing while hidden behind other windows (App Nap): run it again with `-NSAppSleepDisabled YES` after the binary's path, which turns App Nap off for that launch only. A step that stops the app for a minute (a hang) is named on stderr and in `HUNG` in the snapshot folder; a fresh copy of the app goes on after it, so the run still ends, and it exits with status 1. A hang that comes back before the copy reaches a new step stops the run there. The steps it skips to get there leave out their own setup, as `ROME_SNAPSHOT_ONLY` does. With the local Rome variables and `ROME_SNAPSHOT_LIVE=1`, it instead sends a real request and captures the Concierge starting and finishing a task.

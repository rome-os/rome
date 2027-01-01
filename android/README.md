# Rome for Android

A native Jetpack Compose app for Rome, drawn with Material 3. It signs in through Rome Cloud and opens the instance's Chat: the main Chat and the topic chats, and the task chats their task cards open. The drawer lists them as the iOS drawer does: pinned chats first, app chats with their app's icon, unread counts, Older and Archived groups, and a long press to pin, rename, archive, unarchive or delete, which goes on as a drag to move a pinned chat among the pinned ones. Search opens from the drawer and finds messages in Chat, topic chats and task chats, including archived chats. Pull down to search again. New chat opens a blank page, as on iOS: the topic chat is made by its first message, so a New chat left without one leaves nothing behind. The blank page greets whoever is signed in by name, and picks the new chat's working folders (a Rome Cloud project or a folder on a computer) and, with Choose app, the app it is an app chat with; the first message starts the chat with them. The blank page of an app's main chat shows the app's icon in place of the mascot and asks what to do with the app. A chat shows replies in bubbles, task cards with their state, approvals and questions answered in place, cards described as data (`show_card`, A2UI), reply quotes and the Chat's reactions. A long press on a reply offers Reply, Copy and Select text, and Report apart below them: a sheet sends the reply and an optional note to the Rome team through the instance's feedback channel, the one Settings' Send feedback uses. A tap on a photo or a reply's picture opens it full screen: pinch or double-tap to zoom, swipe between the message's pictures, swipe down to close, and share the original. Reading above the newest message, a round arrow over the composer brings the chat back down, with a dot once something new arrived below. A chat opened with unread replies marks where they start with a "New messages" line, and a "N new messages" pill takes the chat up to it while the line is out of sight above. A tap on a reply's quote opens its reply chain over the chat: the tapped bubble stays where it was, the chain's other bubbles glide into place, and a send goes to the chain until it closes. The composer floats over the chat, as on iOS: messages scroll on under it, blurred through its glass on Android 12 and later. It sends photos (from the library, the camera, or pasted) and files, replies to a message, and takes dictation when the instance offers voice input. A hold on the microphone, or on the empty field with the keyboard down, talks until the finger lifts, which sends the words; a wide arc under the field shows it, with Cancel to the left and Edit to the right. The field grows to six lines; past them, Expand lets it grow to twelve. The top app bar shows the mascot, the Concierge's name and what it does now; the mascot and the overflow menu's Tasks and Outputs open the Agent page, which grows out of the mascot as on iOS (a back gesture shrinks it back) and lists the chat's tasks and the files its agent wrote or showed. The menu also holds the chat's Settings, Share and what its row in the drawer offers. A blank page has the phone alone. Notifications of new replies are not in this version.

Sign-in follows the iOS app (`ios/Rome/Auth/CloudAuth.swift`): Rome Cloud signs the phone in once in a Custom Tab (PKCE, client `rome-mobile-android`), and the app then trades a Cloud authorization for a `rome_session` on the instance. The app opens the instance it used last, else the only running one, else it lists them.

## Opening files

A tap on a text file in [Outputs](../docs/domains/chats.md#outputs), a chat link or a sent attachment opens a read-only sheet. Markdown opens formatted. Show source reveals the original text, and Show preview switches back. Share sends the original file in either view.

Rome previews UTF-8 text up to 1 MiB. Markdown longer than 131,072 UTF-16 code units opens as plain text to limit the memory needed for parsing. Larger text files open in another app.

Pictures open in the picture viewer. A picture from Outputs opens among the pictures the list shows, in its order and under its filter, so a swipe sideways goes to the one before or after it; documents, SVGs, missing files and pictures the phone cannot draw (AVIF before Android 12, which opens as any other file) are left out, and the last picture does not wrap to the first. The top shows the picture's file name as a file's sheet does, and it changes with each swipe; a chat message's pictures show no name. Each shows its original whatever its size: the viewer does not yet ask for the smaller copy the instance makes of an output's picture. A written file can change in place, so each opening reads the pictures anew. Swipe sideways through PDF pages and pinch or double-tap to zoom. Audio and video stream from the instance. A video or audio file written as an image in a reply shows a play button, which opens it as a link to it does. Sharing a stream downloads the original first.

If Rome cannot preview a picture or PDF, or the device cannot play an audio or video track, choose Open in another app. Word and Excel files go straight to Android to open in another app. If no app can open the file, Android offers to share it. HTML and SVG go straight to the share sheet. Downloads are limited to 100 MiB.

Each download gets its own folder so opening a new revision leaves shared copies unchanged. When the workspace opens, Rome clears downloads older than 24 hours. Signing out clears them all.

## Photos and videos

Add photos or videos in the composer's + takes up to four from the phone's library. A photo of up to 20 MiB goes as it is, a JPEG without its location. A video goes as an MP4 file without its location (`ui/LibraryVideo.kt`): one of up to 20 MiB keeps its picture and sound, and a larger one is compressed to fit, at 720p or 480p. One longer than 4 minutes and 45 seconds that is over 20 MiB does not fit even so, and is refused. Send waits until each is ready. A video picked with Files, or shared from another app, goes as the file it is, up to 80 MiB.

## Sharing to Rome

Rome is in the system share sheet for files, photos, links and text (`chat/IncomingShare.kt`). The app opens on a list of the chats a message can go to (`ui/SendToPage.kt`), and the one picked opens with the files and text in its composer after its draft, unsent. New chat makes its chat with the first message, as from the drawer. The list is a window of its own over whatever Rome has open. Close and Back drop the share and return to the other app, with everything under the list as it was. Picking a chat closes what was open over the chats.

A share waits for the sign-in, the AI data consent and the Rome's open. A newer one takes its place, and signing out drops it. The files are read once a chat takes them, under the composer's own limits, so a share dropped or lost with the process leaves nothing on the phone. Rome takes only `content://` files of other apps, never one of its own, and leaves itself out of its own share sheets.

## Apps

The guardian's drawer has an Apps row under Chat (`ui/AppsPage.kt`). It opens the apps the guardian made or installed as a home screen: rows of four icons, more on a wide window, with the apps last opened on this phone under Recent and "New app" at the end, whose ideas put a prompt in Chat's composer. With no apps yet, a short guide offers the same ideas. A long press opens the web's app menu (Upgrade, View details, Pin to sidebar, Disable or Enable, Uninstall), and the entries whose dialog only the dashboard has (Remix, Access, Publish) open the app's details page (`apps/AppActionsStore.kt`).

The drawer's pages (Chat, the topic chats, Search and Apps) are peers: one takes another's place without moving, and the drawer's slide is the only motion, as on iOS. Back from Search or Apps returns to the chat (`ui/ScreenMotion.kt`). Everything else opens on top of the page it was opened from, task chats, apps, dashboard pages and an app's chat, and only Back takes a page off, so Back walks through every page opened. A chat or app already on the stack opens on top again, the same chat's store, unless it is right under the page on screen: then it is Back (`chat/Workspace.kt`).

An app opens full screen in a web view (`ui/AppWebScreen.kt`). The web view holds only the open Rome's `rome_session` cookie, sets the dashboard's theme and language before the page runs, and ends its user agent with `RomeAndroid/<version>`. A link to another site opens in the browser. Back goes back in the page, then closes it. The header's chat button opens the app's main chat over the app, and Back returns to the app as it was. An app chat's header shows its app's icon and name in place of the mascot, and a tap on it opens the app, or the Agent page while the app has no page. Text selected in an app offers Ask Rome first in its menu, which opens that chat with the selection quoted in the composer. A chat's link to an app, or to another page of the Rome (a routine, a chat on the dashboard), opens in the same view, as does Open on a card that only the web shows. A link to Settings → Connections, or to a service or account there, opens the app's own page in Settings' sheet instead, as the sheet's first page, so Close or one Back returns to the chat.

## Voice conversation

Where the instance offers one, the phone in the header of Chat or a topic chat starts a voice conversation, as on iOS. The phone only records and plays: the instance listens, sends each turn to the chat, speaks the reply, and hangs up when no one speaks. The open Rome has one conversation at a time, held by `Workspace.calls`, and it goes on in every page, with the screen locked and with another app in front. Its chat's header shows it as a card: the avatar draws out into a bar as long as the message field, with the agent standing on it between the header's buttons, the name and time in the middle, Mute at one end and End at the other. The card shows from the tap on the phone, so also behind the system's question about the microphone. It folds back into the avatar on a tap in the middle, and by itself once the keyboard comes up, and puts the keyboard away as it opens again: folded, the avatar opens it, the time takes the name's place, and End the phone's. Where the phone calls Rome again after a lost connection, both say Reconnecting. The other pages show a line that goes back to the conversation, and an ongoing call notification mutes and ends it, in place of iOS's Live Activity. Words typed, photos and files sent there meanwhile join the turn Rome is answering or wait for it, and never cut off what Rome says. Settings › Voice picks the microphone, and the voice and speed Rome speaks with.

The emulator covers everything but the sound: check echo, talking over Rome and headsets on a phone. `adb emu gsm call 5551234` rings the emulator, which pauses the conversation, and `adb emu gsm cancel 5551234` hangs up, which resumes it.

## This phone's connections

The app connects the phone as a rome-node device (`node/`), as the iOS app does (`ios/Rome/Node`), so an agent can use what the guardian allows. Settings → Connections lists the phone's capabilities under This phone (This tablet on a tablet). There are two: Calendar (`calendar.*`) hands the agent Android's own calendar API, and Device (`device.status`) answers with the battery and network. Each has a page with Connect, then its Live access switch, whether the Rome can reach the phone now, and its recent live reads. A chat's connect card opens the same Connect in a sheet (`ui/PhoneConnections.kt`).

`PhoneSession` is the one place that starts and stops this. `AppModel` gives it who is signed in and which Rome is open, or none while the AI data consent is missing, and everything below runs inside that session and ends with it. A request that is still running then is lost, and the agent asks again. The next session waits until the last one's requests are over.

- `NodeHost` holds one WebSocket to the Rome Cloud Gateway with the app's own sign-in, while a Live access is on. After a drop it tries again by itself, at once when the phone gets a network or the app comes to the front. One replaced by a newer connection comes back after a minute, twice as long each time that repeats, up to 30 minutes, as the desktop app does. A phone removed from the account says so and tries again only at the front or on a new network.
- `PhoneService` keeps the app running in the background and behind the lock screen while that socket is up or on its way back, and shows "Rome is connected to this phone". There is no switch of its own: it stops with the last Live access, a sign-out or another Rome, and with the app.
- `DeviceConnections` tells the open Rome what this phone offers and what is on (`PUT /api/device-connections`), at the start of a session and at each change.
- `NodeAuditLog` writes each request down before it runs, never an answer, and keeps 30 days on the phone.
- `CalendarSync` (`personaldata/`) sends the events around now to the open Rome's personal data, while the calendar's Sync with Rome is on. That switch is the user's: the first connect turns it on, Delete uploaded data turns it off, and nothing else moves it. It sends when the app opens or comes to the front (at most every 15 minutes), after an agent changes an event, and on Sync now. A failed one is tried again in the same session. What it asks of the Rome goes one after the other, so no upload lands after Delete uploaded data. There is no sync of its own in the background yet.

What the service does on Android:

- Its type is `specialUse`. No other type fits a lasting connection to a server, and Android 15 stops `dataSync` after six hours a day. Google Play reviews this type; the app comes from its GitHub releases.
- Swiping the app out of Recents, or Stop in the system's list of active apps, ends the service and the connection, and Android does not start it again. The next connection is when the app is opened.
- In Doze a foreground service keeps its network. Rome never keeps the phone from sleeping (no wake lock). A sleeping phone may answer late, and one whose connection dropped in its sleep comes back when it next wakes or gets another network.
- Connect asks nothing for it: running in the background is the default. The notification shows only once the app may show notifications, which a voice conversation asks for. Without it the connection is the same, and from Android 13 the app is still in the system's list of active apps. Some phones end an app in the background by battery rules of their own, and then the next connection is when the app is opened.

Signing out turns every Live access off, clears the log and ends the session, and then clears the sync's history and takes the phone's connections off the Rome.

`CalendarCapability` passes a call on to the `ContentResolver` as it is: what an edit means is the agent's to put together, and `HOW` in its usage says what Android's reference leaves out. Keep it that way: a rule about calendars belongs in `HOW`, with a test in `CalendarProviderTest`, not in code around the API. Robolectric has no calendar store, so that test, and `PhoneEventsTest` for what the sync reads, run on an emulator or a phone, and CI does not run them. They keep to calendars of their own:

```bash
./gradlew connectedDebugAndroidTest
```

To add a capability, implement `NodeCapability` and list it where `AppModel` makes its `NodeHost`. The protocol, the actions and their errors are in [`docs/rome-node.md`](../docs/rome-node.md#android-phone).

## Updating the Rome

The app updates the Rome it opens (`romeupdate/`), by the iOS app's rules (`ios/README.md`, "Instance versions"). `UpdateGate` holds two minimum releases, the iOS app's: below `BLOCKING_MINIMUM` the update page covers the app until the Rome is updated, with Switch instance and Sign out still there. Below `MINIMUM` only, the page asks once and the upgrade runs in the background. A Rome at or above both that is behind its latest release gets one row in the drawer: a tap asks to confirm, the upgrade runs in the background, the row shows its progress and offers Retry on a failure, and "{Agent} updated to X" shows once above the composer when it lands. An upgrade this phone started is remembered per Rome, so a relaunch goes back to waiting. When the iOS app raises its minimums, raise these with it. The app's own update from its GitHub releases is apart from this (`update/`, see Release).

## Layout

| Path | What it holds |
|---|---|
| `app/src/main/java/cc/romeos/mobile/auth` | Rome Cloud sign-in and the instance session (`CloudAuth`), secrets sealed with an Android Keystore key (`SecretStore`) |
| `app/src/main/java/cc/romeos/mobile/net` | Wire models, the `/api` client (`InstanceApi`) and the live-events socket (`LiveEvents`) |
| `app/src/main/java/cc/romeos/mobile/chat` | The open Rome (`Workspace`), one chat's transcript (`ChatStore`), its message parts (`Parts`) and rows (`Transcript`), each chat's draft (`DraftStore`) |
| `app/src/main/java/cc/romeos/mobile/apps` | The Rome's apps: links to their pages and the app menu's rules (`AppLinks`), the menu's writes (`AppActionsStore`) |
| `app/src/main/java/cc/romeos/mobile/agent` | The Agent page's data: the chat's task list (`TaskListStore`), its task links' live names and statuses (`TaskLinkStore`), its outputs (`OutputsStore`), the Concierge's status line and row rules (`AgentModel`) |
| `app/src/main/java/cc/romeos/mobile/widget` | Cards described as data: the A2UI data model and rules (`WidgetModel`), drawn with Material 3 (`WidgetCard`) |
| `app/src/main/java/cc/romeos/mobile/voice` | Dictation over `/ws/voice-input` (`Dictation`, `VoiceWire`); a voice conversation over `/ws/voice-conversation` (`ConversationController`, `Conversation`), its sound (`SpeakerphoneAudio`), notification (`ConversationService`) and voice (`ConversationVoice`) |
| `app/src/main/java/cc/romeos/mobile/node` | This phone as a device: when it runs (`PhoneSession`), in the background too (`PhoneService`), the Gateway socket (`NodeHost`, `NodeProtocol`), what it can do (`NodeCapability`, `DeviceCapability`, `CalendarCapability`), its audit log (`NodeAuditLog`) and the report to the open Rome (`DeviceConnections`) |
| `app/src/main/java/cc/romeos/mobile/romeupdate` | Updating the open Rome (the server): the minimum releases and rules (`UpdateGate`), and the upgrade through Rome Cloud (`InstanceUpdater`) |
| `app/src/main/java/cc/romeos/mobile/update` | Updating this app from its GitHub releases (`AppUpdater`, `ReleaseFeed`) |
| `app/src/main/java/cc/romeos/mobile/ui` | Compose screens, bubbles, cards, the composer and the theme |

## Build and test

Needs JDK 17 and the Android SDK (platform 37.2, build tools 36). Point `local.properties` at the SDK (`sdk.dir=...`) or set `ANDROID_HOME`.

```bash
./gradlew assembleDebug assembleRelease testDebugUnitTest lintDebug
```

The debug APK is `app/build/outputs/apk/debug/app-debug.apk`, with the application id `cc.romeos.mobile.dev` and the name "Rome Dev". CI (`.github/workflows/android-ci.yml`) runs the same command on each PR that touches `android/`, and keeps the APK as an artifact.

## Release

A pushed `android-vX.Y.Z` tag publishes the app on a GitHub release (`.github/workflows/android-release.yml`): `Rome-X.Y.Z.apk`, signed with the release key, and its `SHA256SUMS`. The tag sets the version name, and the version code is `X*1000000 + Y*1000 + Z`, so each part stays under 1000 and a newer tag always installs over an older APK. Running the workflow by hand builds and signs the same APK as an artifact, without a release.

The release key is a PKCS12 keystore with the key `rome`, kept in the secrets `ANDROID_KEYSTORE_BASE64` and `ANDROID_KEYSTORE_PASSWORD` (the store and key password) of the repository environment `android-release`, which the workflow needs. That environment lets only `main` and `android-v*` tags deploy, so a run from another branch never reaches the key. Gradle signs a release build only when `ROME_ANDROID_KEYSTORE` and `ROME_ANDROID_KEYSTORE_PASSWORD` are set, so a local `assembleRelease` comes out unsigned.

The release app updates itself from these releases (`update/`). At each start it reads the `android-v*` tags from the GitHub API, takes the newest above its version code whose release has a `SHA256SUMS`, and offers it in a sheet, once per version. Settings › Version looks again on a tap. Update streams the APK into a `PackageInstaller` session, commits it only when it matches `SHA256SUMS`, and Android installs it over the app only when it carries the same signature. A phone that does not let Rome install apps yet opens that setting first, and the update goes on when the guardian comes back with it on. With `UPDATE_PACKAGES_WITHOUT_USER_ACTION`, Android 12 and later install the update without asking: on Android 16 that held for the first update of an APK a browser installed and for the updates after it. Android 11 and older show Android's confirm page for each update. Debug builds never look: they are a different app.

The release app is `cc.romeos.mobile`, named "Rome". The debug app `cc.romeos.mobile.dev`, "Rome Dev", stays installed next to it, signed in on its own. Both take the sign-in callback `cc.romeos.mobile:/oauth/callback`, so with both installed Android asks which app opens it: pick the app that started the sign-in.

## On a foldable or a tablet

A flat window pins the chat list from 840 dp wide and 480 dp tall. The menu button hides it or brings it back. Smaller windows use the drawer. Phones and both screens of a foldable follow system rotation.

When Android reports a fold that separates the window or blocks pixels, the list and the open page each take one side. In book posture the list goes at the start. In tabletop posture the page stays above the fold so the keyboard can open below the composer. Settings opens on the same side as the page. The chat stays in one place in the Compose tree as the window changes, keeping the draft and keyboard focus.

Check the drawer and pinned list on a Pixel Tablet emulator. On an English Pixel 9 Pro Fold emulator (API 36, default size, auto-rotate and software keyboard on), start unfolded in portrait with the debug APK installed. Run `ANDROID_SERIAL=emulator-5592 python3 Tools/test_foldable.py` with its serial. Also type a draft and switch screens with `adb emu fold` and `adb emu unfold` to check that the editor keeps its text and focus.

## Run on an emulator

```bash
emulator -avd <avd> -no-window -no-audio &
adb install -r app/build/outputs/apk/debug/app-debug.apk
adb shell am start -n cc.romeos.mobile.dev/cc.romeos.mobile.MainActivity
```

To check the task chat composer and Back in a reply chain, install the debug APK on a dedicated English phone emulator with the software keyboard enabled. Run `ANDROID_SERIAL=emulator-5554 python3 Tools/test_chat_navigation.py` from `android/` with the emulator's serial from `adb devices`. The tests restart Rome Dev against a local test server. Run them with gesture navigation and again with three buttons.

## A local Rome

Debug builds open a Rome with a local test guardian instead of Rome Cloud, as the iOS app's `ROME_LOCAL_*` variables do. Android resolves `*.localhost` to the phone itself, so forward the `pnpm dev:all` port to the host and pass the stack's origin. Debug builds allow plain HTTP to `localhost` names only; release builds allow HTTPS only.

```bash
adb reverse tcp:3000 tcp:3000
adb shell am start -n cc.romeos.mobile.dev/cc.romeos.mobile.MainActivity \
  --es localOrigin http://main.rome.localhost:3000 --es localUser dev --es localPassword rome-dev-default
```

The test guardian starts agreed to the AI data consent page that a signed-in account sees once before Chat. Add `--es aiConsent ask` to see that page. Release builds ignore these extras.

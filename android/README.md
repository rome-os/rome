# Rome for Android

A native Jetpack Compose app for Rome, drawn with Material 3. This version signs in through Rome Cloud and opens the instance's Chat: the main Chat and the topic chats, their history, sending, live replies and Stop. Everything else a chat can hold (task cards, approvals, questions, widgets) shows as one line that points to the web.

Sign-in follows the iOS app (`ios/Rome/Auth/CloudAuth.swift`): Rome Cloud signs the phone in once in a Custom Tab (PKCE, client `rome-mobile-android`), and the app then trades a Cloud authorization for a `rome_session` on the instance. The app opens the instance it used last, else the only running one, else it lists them.

## Layout

| Path | What it holds |
|---|---|
| `app/src/main/java/cc/romeos/mobile/auth` | Rome Cloud sign-in and the instance session (`CloudAuth`), secrets sealed with an Android Keystore key (`SecretStore`) |
| `app/src/main/java/cc/romeos/mobile/net` | Wire models, the `/api` client (`InstanceApi`) and the live-events socket (`LiveEvents`) |
| `app/src/main/java/cc/romeos/mobile/chat` | The open Rome (`Workspace`), one chat's transcript (`ChatStore`) and its rows (`Transcript`) |
| `app/src/main/java/cc/romeos/mobile/ui` | Compose screens and the theme |

## Build and test

Needs JDK 17 and the Android SDK (platform 37.2, build tools 36). Point `local.properties` at the SDK (`sdk.dir=...`) or set `ANDROID_HOME`.

```bash
./gradlew assembleDebug testDebugUnitTest lintDebug
```

The debug APK is `app/build/outputs/apk/debug/app-debug.apk`, with the application id `cc.romeos.mobile.dev` and the name "Rome Dev". CI (`.github/workflows/android-ci.yml`) runs the same command on each PR that touches `android/`, and keeps the APK as an artifact.

## Run on an emulator

```bash
emulator -avd <avd> -no-window -no-audio &
adb install -r app/build/outputs/apk/debug/app-debug.apk
adb shell am start -n cc.romeos.mobile.dev/cc.romeos.mobile.MainActivity
```

## A local Rome

Debug builds open a Rome with a local test guardian instead of Rome Cloud, as the iOS app's `ROME_LOCAL_*` variables do. Android resolves `*.localhost` to the phone itself, so forward the `pnpm dev:all` port to the host and pass the stack's origin. Debug builds allow plain HTTP to `localhost` names only; release builds allow HTTPS only.

```bash
adb reverse tcp:3000 tcp:3000
adb shell am start -n cc.romeos.mobile.dev/cc.romeos.mobile.MainActivity \
  --es localOrigin http://main.rome.localhost:3000 --es localUser dev --es localPassword rome-dev-default
```

Release builds ignore these extras.

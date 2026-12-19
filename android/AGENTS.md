# android/

The native Android app (Kotlin, Jetpack Compose, Material 3). It is a Gradle project, not a pnpm workspace member, so `pnpm typecheck` and `pnpm test:unit` never touch it. Sign-in lives in `auth/`, the API client and wire models in `net/`, chat state in `chat/`, and screens in `ui/`.

## Playbook

- Before building, testing or running the app, read [`README.md`](README.md).
- When porting a flow from the iOS app, read its Swift source and its traps in [`../ios/AGENTS.md`](../ios/AGENTS.md) first: the server behaves the same for both apps.
- When reading a new wire field, add it to `net/Models.kt` with a default, so an older server keeps decoding. `RomeJson` ignores unknown fields.
- When adding text, put it in `res/values/strings.xml` in English, following [`docs/ui/VOICE.md`](../docs/ui/VOICE.md), and its Simplified Chinese in `res/values-b+zh+Hans/strings.xml`. Call the main conversation Chat, never Concierge, in zh-Hans too.
- When adding a color, add it to `packages/design-tokens/tokens/native.tokens.json`, light and dark, aliasing a step of the shared palette, and run `pnpm tokens`; it arrives in `ui/RomeColors.kt`, which `ui/Theme.kt` lays on Material's roles and on `StatusColors`, `SurfaceColors` and `DrawerColors`. Never edit the generated file. See [`docs/ui/semantic-token/app-surfaces.md`](../docs/ui/semantic-token/app-surfaces.md).
- When painting a surface raised off the page (a card, a disc, a capsule), read `surfaceColors().elevated`; a control floating over the page reads `glass()` with `surfaceColors().glassEdge`. Never paint one with `surfaceContainerLowest`: it is white in light but the darkest role in the dark, so the surface sinks below the page.
- When opening a `ModalBottomSheet`, pass `containerColor = LocalRomeColors.current.sheet` and `scrimColor = LocalRomeColors.current.sheetScrim` (a drawer, `scrim`): Material's default is `surfaceContainerLow`, Rome's recessed layer, which a field or a quote inside the sheet would match.
- When drawing accent text, a checkmark or a text or outlined button, read `colorScheme.tertiary` (`primaryText`) or use `RomeTextButton` and `RomeOutlinedButton`; a text field passes `focusedLabelColor` and `cursorColor` in `tertiary`, and a tab its `selectedContentColor`. A card or surface on `surfaceColors().elevated` names `contentColor = onSurface`: in the dark it matches `surfaceVariant`, so Material would hand it the muted ink. `colorScheme.primary` is the fill (the sent bubble, a filled button, a switch track), and Material's `TextButton`, `OutlinedButton` and a focused text field's label draw in it by default, which reads under 4:1 on the dark page and on a dialog.
- When adding a dependency, add it to `gradle/libs.versions.toml`.
- When adding an icon, download its Material Symbols Rounded 24 dp vector (`symbols/android/<name>/materialsymbolsrounded/<name>_24px.xml` in google/material-design-icons) into `res/drawable/ic_<name>.xml` without its `android:tint`, and name it in `RomeIcons`. The one exception is `ic_square_mouse_pointer.xml`, Lucide's icon for a Point and Chat pick as the web shows it, which carries Lucide's ISC notice in the file.
- When adding a list that the server can change, wrap it in `Refreshable` so a pull reads it again.
- When adding a screen, make it read the width it gets, never the device: a conversation's content goes in `readableColumn()` (or, for a list that scrolls, `Layout.side` as its side padding), and anything that differs on a wide window reads `LocalWide`. See "On a foldable or a tablet" in [`README.md`](README.md).
- When adding a menu, use `RomeMenu` (`ui/RomeMenu.kt`), Material 3 Expressive's grouped menu; a long-press menu uses `PressMenu`, which opens where the finger went down.
- When drawing Markdown in a message, hand `Markdown` the styles in `ui/ChatMarkdown.kt` (colors, typography, padding, dimens, components and `ChatMarkdownBlocks`), which follow iOS's chat type; the library's defaults draw `#` at display size.
- When telling the guardian something short (a file that would not open, an action that failed), show it through `LocalNotices` as a Snackbar, never a `Toast`.

## Traps

**Every request to the instance carries its own origin as `Origin`.** The server takes a cookie on the live socket, and a change on guarded routes, only from its own origin, and a native client sends none. `InstanceApi.signed` sets it; keep it.

**The server never announces the guardian's own message on `chat.session:<id>`.** A pending bubble waits for a fetch. `ChatStore.send` reloads the newest page when the POST returns, and the stored message, whose id is the send's `inputId`, replaces the bubble. Send again on a pending send posts the same `inputId`: the server answers a second send of an id it holds with the first, so a send whose answer was lost does not show twice (as on iOS). A message another device sent comes the same way: every `session_running`, a turn's start as well as its end, reloads the newest page (as on iOS).

**`GET /concierge/chats` lists the topic chats in the drawer's order: pinned first, then by activity, each marked `older` as the server decides.** `Workspace` keeps that order and never sorts. A pin made here moves the row ahead of the next read (`TopicList.repinned`).

**The server sends every message list in its final order.** `ChatStore` never sorts: a page is held as it came, an older page goes above, and a live message goes last or replaces the held one with its id (`Transcript.mergeLatest`, `mergeLive`, `prepend`).

**An `approval_card` message changes as its action runs.** Use its non-pending status on a live edit or a page read. Older instances can leave a settled card marked `pending`, so read `GET /approvals/:id` before offering a decision. For `system:vault_apply`, send the PIN, names and duration to `POST /vault/grants`. Open the dashboard if the preview lacks the scope. Reject needs no PIN.

**A task's question or approval in the Chat comes from its `task_chat` part's `card`, which the server fills on each read.** Only the newest card of a task takes an answer, and `chat_card_settled` makes the chat read its page again.

**Every press on a card goes to core, by the message that holds the card** (`POST /chat/widgets/<messageId>/events`), never by its `toolUseId` and never straight to an app's API. Core checks the card declares the event and calls the app; only a card's `bind` reads the app's API itself. A card locks only when core's reply says `answered`; a reply with `open` (Connect) leaves it open.

**The task list writes its times as epoch milliseconds, the outputs list as ISO strings.** Read a task row's times with `millisOf`, which takes either; a row that fails to read drops alone, so a wrong type empties the list quietly.

**A turn that fails in the middle leaves no reply, only its trace.** `Transcript.rows` draws the failure from the trace's `turnStatus: "error"` and its `terminalErrorCode`, `terminalErrorProvider` and `terminalErrorReason`, unless a stored error part of the same turn already says it or a later turn answered. A stored error that a model switch (`quota_switch`) follows draws nothing: the switch's line says it.

**A provider failure card (`provider_failure`) stands for its turn.** The error part written beside it, the turn's failed-trace line and the failed mark on the guardian's message draw nothing; the card, its buttons and its settled line are the server's to decide (`chat/ProviderFailure.kt`). A press goes to `/ai-tools/provider-failures/<messageId>/…` and the card waits for the server to settle it.

**A chat that does not follow the default ends with its hint** (`Row.PinnedHint`, "On ChatGPT · Back to default"). `ChatStore` adds it after the transcript's rows, so a list index still names one row; code that looks for the newest row skips it.

**Android blurs nothing behind a view.** A see-through surface over the chat shows the chat sharp and, under it, its own shadow as a pale box. A control that floats over a page is a `GlassSurface` (`ui/Backdrop.kt`) inside `LocalBackdrop`, with the page a `backdropSource`: the page draws itself into a layer once more, and the control draws that layer blurred inside its shape. Android 11 and older cannot blur a layer, so there the control is opaque.

**A send stays in the chat's draft until the server takes it.** `ChatStore` hands each send to `DraftStore` and removes it only when its POST returns. A failed send comes back into the composer once its bubble leaves the screen (the chat closes, or the app is killed), so never drop its slot on failure.

**A reply's Markdown is parsed a few frames after its bubble first composes.** Until then the bubble draws empty and short, and grows when the words come. A chat's first rows and a reply chain's rows pass `parseNow`, which parses at once, so neither opens on empty bubbles that then push the rows apart.

**Release builds go through R8.** It drops code nothing calls and resources nothing names, and keeps class names. Code reached only by name (reflection, `ServiceLoader`, a resource looked up with `getIdentifier`) needs a rule in `app/proguard-rules.pro`; CI builds the release APK on each PR, so a missing class fails there.

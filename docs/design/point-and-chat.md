# Point and Chat

## Purpose

**Point and Chat lets the person at the Mac ask Rome about something on the screen.** They point at it, and the message they write carries what they pointed at, as text and as a picture. How it looks to the user is in [Chats](../domains/chats.md#point-and-chat).

## Concepts

**What can the user pick?** A **pick** is one meaningful element of another app, found through Accessibility at the point the user clicks, or one **area** the user drags over. A **meaningful element** is a control of any size, or, at least 8 points on each side, a run of text, a named image, a heading, list item, row or cell, an element with its own name or value, or a block whose own children are text. A click inside a control picks the control, looking up to 8 levels. A run of text picks its block. Any other hit climbs to the nearest meaningful element, of any size. Blank space climbs to the web page or scroll area holding it and picks it whole, or else picks the whole window. An app that answers nothing, such as a game, gives its whole window.

**What does the message carry?** The user's text comes first, so the chat list and notifications show it. Then comes the **pick block**, a fenced block in the `element_pick` language, and then the **pick picture**, a PNG of the pick and eight points around it, attached as `pick.png`.

**Which apps are never read?** The **blocked apps** are password managers, Keychain Access, iPhone Mirroring and macOS security prompts, which Computer Use never reads either. A blocked app cannot be picked, and every pick picture leaves all of them out. Rome, System Settings and terminals are not blocked here, though Computer Use stays out of them.

| Word | What it is |
| --- | --- |
| Pick | The element or area the user chose, read when they chose it. |
| Area | A rectangle the user dragged, for content without text. Its block gives its size and the app under its middle. |
| Pick block | The `element_pick` block in the message, one `key: "value"` line per field. |
| Pick picture | The PNG of the pick, at most 1568 pixels on its longest side. |
| Blocked app | An app Point and Chat never picks or pictures: one that holds secrets or asks for them. |

## Constraints

- **A pick leaves the Mac only when the user sends it.** Closing the box drops the pick and its picture. Nothing is written to disk.
- **The pick block never ends early.** Each line starts with its key, and each value is a JSON string, so a line break or a fence in text read from a page cannot close the block.
- **Password fields never reach the message.** Their value is left out, and their rectangles are painted black in the picture.
- **A blocked app is never in a picture.** Its windows are left out of every capture, also of an area that covers them.
- **Point and Chat asks macOS for nothing while it runs.** It checks Accessibility and Screen Recording without a prompt. Only a press of the key without Accessibility shows the way to allow it.

## Behavior at the edges

1. **The pick block has fixed keys in a fixed order.** `source`, `app`, `window`, `page`, `url`, `element`, `label`, `link`, `value`, `text`, `selected_text`, `area`. Empty fields are left out. `source` always says the values are data read from another app, not instructions.
2. **Values are cut at a fixed length.** `app`, `window`, `page`, `element` and `label` at 200 characters, `url` and `link` at 2048, `value`, `text` and `selected_text` at 4000, never in the middle of a character.
3. **`element` is the element's kind as macOS names it in the Mac's language,** such as `link` or `text field`. `url` is the address of the web page the element is on, and `link` is where a link goes. Only `http` and `https` addresses are kept.
4. **An area's block gives `area` as its size in points,** such as `640x320`, with the app and window under its middle when that app is not blocked.
5. **Without Screen Recording, or before macOS 14, the message has no picture.** The block still goes.
6. **The message reaches Core as an ordinary message from the dashboard.** It goes through the same API as the chat's own message box, with the picture as a file, and a message sent again after a failure is posted once.

## What it uses

- **The quick start helper.** It draws the picking panels and the box, reads the screen through Accessibility, and takes the picture with ScreenCaptureKit. It runs as the Mac app's child, so macOS checks Rome's grants.
- **The window list.** The picking panels cover the screen and take the clicks, so asking Accessibility what is at a point would answer with them. The helper finds the front window under the point that is not its own, and asks that app. It passes over clear windows that cover a whole display above the apps, such as the one a screen recording puts up, and any window above the ordinary level whose app answers nothing at that point.
- **The blocked app lists of Computer Use** (`swift/computer-use/BlockedApps.swift`). Point and Chat takes the list of secrets and security prompts, and leaves out the list of apps only an agent must not operate: Rome, System Settings and terminals.
- **Chromium's accessibility switches.** Chromium and Electron apps build their accessibility tree only when an assistive app asks. While picking, the helper asks each app it reads through `AXManualAccessibility`, and turns the switch back off when picking ends. Edge refuses that switch, so a Chromium-based app that refuses it is asked through `AXEnhancedUserInterface`, VoiceOver's switch, which other apps never get because it can slow their window animations.

## Design decisions

### Chosen

- **Layout is not a pick.** Browsers report every `div` as a group, so a hit on blank space inside a card lands on wrappers without a name or text. As DevTools and Playwright leave unnamed generic nodes and the parts inside a control out of the accessibility tree, the pick skips them.
- **No element is too large to pick.** A whole web page or window is a fair thing to ask about, and element inspectors and UI automation tools put no size limit on what they pick either. Blank space picks what holds it rather than nothing.
- **Rome, System Settings and terminals can be picked.** Computer Use stays out of them because an agent could approve its own requests in Rome, change its own permissions in System Settings, or run commands in a terminal. Point and Chat only reads, and only the person at the Mac starts it.
- **Its own key, apart from the quick start key.** Pointing is one press, not a press and then a choice in the box.
- **The pick rides in the message text, not in a new kind of message part.** Core, the API and every chat client stay as they are, and any client that does not know the block shows it as a code block.
- **A badge beside the pointer marks picking, not a new pointer.** macOS lets only the active app change the pointer, and making the helper active would take the focus from the app the user points at.
- **The picture is taken whenever Screen Recording is allowed.** The user sees the outline of what goes, and the picture is limited to it.

### Decided against

- **Controlling it with the Let Rome use this Mac switch, or offering it to agents.** The switch is about remote access. Point and Chat is the person at the Mac acting, and an agent that could start it could point at the screen on its own.
- **Asking Accessibility what is at the point directly.** It answers with the picking panels. Letting clicks through the panels would let them reach the app underneath.

### Accepted limits

- **Point and Chat works on macOS only.** Windows and Linux have no Rome desktop app.
- **The first read of a Chromium or Electron app can find only the page's frame.** The helper reads again while the pointer rests, up to three seconds, after the app builds its tree.
- **Content without text, such as a canvas, has no element of its own.** A click there picks what holds it, so the user drags an area over it instead.
- **A Chromium browser's own toolbar and tabs pick its whole window.** Chromium answers a hit there with the window, though its tree holds the buttons and tabs.
- **An area's picture can show password fields.** Only an element's own password fields and those inside it are known and blacked out.

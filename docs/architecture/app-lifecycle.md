# App Lifecycle

How install, uninstall, and boot are decomposed inside the daemon: which component owns each state transition, and the ordering rules that keep a crash or a reload from corrupting the running registry. The contracts callers observe — operation outcomes, lockfile states, store guarantees — live on the [app concepts](../concepts/apps.md) and are not restated here.

## Store Remix entry

Web accepts `/remix-app?listingId=%40alice%2Fcalendar&version=1.2.3` or a Store iframe
message `{ type: "rome:remix-request", listingId: "@alice/calendar", version: "1.2.3" }`.
Only the open Store iframe at the configured Cloud origin can send the message. Web resolves
the exact live version through `/api/app-store/listings`, requires `sourceAvailable: true`,
and validates its SHA-256 before offering confirmation. Cancel dismisses the intent. Confirmation
opens an unsent `coding:app_remix` draft containing only the app ID, exact version, and requested
changes in the user's language. Neither action installs an app.
An unauthenticated link keeps only the validated listing/version in tab-scoped session storage
for up to 15 minutes, then returns to confirmation after login. It is consumed on arrival and
never used as an arbitrary redirect URL.

The skill accepts an installed app reference or a Store reference with listing and version.
For the latter it reads and pins the hash from Store metadata, checking any supplied hash.
Both branches call `create` with a new app id and scoped name:

- `from: { appId, expectedSource? }` copies the installed code locally without a Store download.
  An optional `expectedSource` rejects a changed installed pin.
- `from: { listingId, version, contentHash }` reuses an identical installed Store pin or downloads
  and verifies the bundle, extracts it into temporary storage, and copies its complete root.
  A different installed version is untouched. Temporary extraction files are removed on success
  and failure.

Creation writes only the new authoring directory, never source installation state or user data.
Local copies exclude dependencies, caches, and secret files. Unsupported links are rejected.
Both paths validate `includeSource`, preserve Remix provenance, and isolate declared identities.
The skill finishes identity and data isolation before building and installing the derived app.

## Ownership

The domain is imperative: each operation is a blocking call that runs to a terminal [lockfile state](../concepts/apps.md#lockfile). There is no reconcile loop and no file watcher.

```
caller ──install / uninstall / enable──► manager ──uses──► installer ──writes──► bundle store
                                            │ refresh
                                            ▼
                                         catalog ──ordered events──► runtime subscribers
```

### Invariants

- The manager owns every state transition: it is the sole lockfile writer and the sole trigger of catalog refresh.
- The installer is pure materialization: source in, content-addressed bundle out. It knows nothing about the lockfile or the catalog, and it only ever receives packed bundles — the build step for a source install runs above it.
- The catalog is the only read surface. Subscribers fire in registration order, sequentially, and must be idempotent: boot replays one event per app, and a re-install fires a second event for the same bundle.
- A reinstall keeps the app's previous bundle loaded until the install ends. The catalog keeps the previous bundle in the resolved set, in state `installing`, until the terminal refresh. The manager removes old bundle directories only after that refresh. A first install has no previous bundle, so its app joins the resolved set at the terminal refresh.
- Subscriber order is load-bearing: agents load before the actions that reference them, and actions register before the hooks that depend on them.
- Settled listeners run after every subscriber has handled an event, whatever order they registered in. They observe the runtime after the whole change has been absorbed.

## App start

An [app start](../concepts/apps.md#hooks) calls the app's `app-started` hook. The app-started dispatcher subscribes to the catalog and decides which app starts are new.

### Invariants

- When the catalog disables, removes, or replaces a bundle, the dispatcher aborts its signal before the first subscriber runs. A reinstall keeps the signal active while the old bundle still serves requests.
- The dispatcher subscribes after the action loader and the other hook loaders, so an app's actions are registered before its app-started hook loads. Its subscriber only loads and queues hooks.
- A settled listener calls the queued hooks, so a hook runs after every subscriber has handled the event that started its app. In particular, the warm action workers have been recycled, and an action the hook runs reaches a worker that knows the new bundle.
- Boot loads app-started hooks with the other hook kinds and calls none until boot finishes. The API already serves requests by then, so boot opens the dispatcher between catalog refreshes, never during one.
- A flush calls a queued hook only while its app is resolved on the bundle the hook was queued for. A start whose app is mid-install stays queued for the flush that follows the install.
- The installed content hash identifies an app start. An app that leaves the resolved set by a disable, an uninstall, a failed install, or a broken resolve is forgotten, so its next resolve is a new start.
- An install in progress keeps the app's start. A reinstall keeps the app in the resolved set on its previous bundle until the install finishes, and a re-install of identical content is not a new start.
- An app-keys change reloads the other hook kinds but not app-started hooks.
- A hook call carries the [hook invocation chain](../adrs/hook-recursion-chain-crosses-queue-boundaries.md) of the work that caused the app start. An install, uninstall, or enable that an action worker requests over `apps.*` RPC sends the chain with the request, and the main process restores it before the catalog refreshes. A boot call starts a new chain.

## Crash model

### Invariants

- The live symlink swaps before the lockfile records the new hash. A crash between the two writes is caught by the next boot probe, which marks the app [broken](../concepts/apps.md#lockfile).
- A failed boot probe marks the app broken and boot continues. The system app is the exception: its failed probe is fatal.
- A single corrupt lockfile entry is salvaged as broken and boot continues. Only whole-file corruption is fatal.
- Staging residue from an interrupted install is swept at the next boot, never reused.

## Boot convergence

### Invariants

- Boot converges first-party apps from the packed artifacts shipped with the build: a missing app installs, a drifted content hash reinstalls with the enabled flag preserved, and an app dropped from the distribution uninstalls without purging data.
- First-party upgrades happen only at boot, so first-party apps never appear as update candidates.
- Boot installs, never packs. Packing is a [build step](build.md#first-party-app-pre-packing).
- Boot fails loudly when no packed first-party artifacts exist, or when a core agent references an app with no packed artifact.

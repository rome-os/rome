# Rome Apps

Apps are the extension system. An app bundles related [agents](agents.md), [actions](actions.md), [skills](skills.md), [hooks](#hooks), web UIs, APIs, and database migrations into a single package. A manifest declares the app's identity (id, version, description) and the artifacts it contains.

**Contracts:**

- Only manifest-declared artifacts are loaded. An artifact not listed in the manifest does not exist as far as the runtime is concerned.
- Disabling an app removes its artifacts (agents, actions, skills, hooks) from the running registries. Enabling it puts them back.
- First-party apps (shipped with Rome) are required and immutable to users: they cannot be uninstalled or replaced, and enable/disable is the only user control — except the system app, which cannot be disabled either ([boot convergence](../architecture/app-lifecycle.md#boot-convergence)).
- `app.yaml#hideInLauncher: true` keeps an app off the launcher surfaces: the Apps page, the sidebar, search, and the app picker. So does being `user-skills`, the app the import-skill skill installs skills into. The app still loads, and its pages still open by URL or from a chat link.
- Core answers whether an app shows on the launcher, whether its menu offers Remix, and whether it offers Pin, as `isInLauncher`, `canRemix` and `canPin` on the app card, next to `canToggle`, `canUninstall` and `canPublish`. The dashboard and the iOS app draw those answers and repeat none of the rules.
- Core holds the dashboard sidebar's pins in order. `GET /api/sidebar` lists them. Pinning an app or a dashboard page, or unpinning it, is one write, `PUT` or `DELETE /api/sidebar/pins/:type/:id`, that keeps every other pin in its place and answers the new list. Core refuses to pin an app the sidebar cannot hold: one off the launcher, without a page, or not running.

**Not to be confused with:**

- **[Action](actions.md) / [Skill](skills.md)** — these are artifacts an app owns, not apps themselves.
- **[Listing](#app-store)** — the store identity of a published app. The app is the installed package.

## App ids

An app id is the runtime identity declared by `app.yaml#id`. A local app may use an unscoped lowercase slug of at most 64 characters — letters, digits, and hyphens, starting with a letter. An app published under a scoped App Store listing uses the complete `@<handle>/<slug>` listing id as its app id. The lifecycle, the [lockfile](#lockfile), the dashboard, and artifact namespaces all key on this exact value.

Apps published on the [app store](#app-store) are also identified by a **listing id**, which takes one of two forms. Both are acceptable wherever a store listing is referenced (installing from the store, publishing, store URLs):

- **Unscoped** `<name>` — follows the handle grammar: 2–32 characters of lowercase letters, digits, and hyphens, starting and ending with a letter or digit.
- **Scoped** `@<handle>/<slug>` — the handle follows the same grammar. The slug is 2–64 characters of lowercase letters, digits, hyphens, and underscores, starting and ending with a letter or digit.

**Contracts:**

- An App Store listing's canonical listing id is also its installed app id. The bundle manifest must declare that exact id. `@foo/bar` never collapses to `bar`.
- The install appId is derived from the source, never caller-supplied.
- A scoped app id is encoded when it crosses a filesystem or URL path-segment boundary. The logical id in the manifest, lockfile, APIs, and registries remains unchanged.
- The app ids `core` and `self` are reserved. Packaged apps cannot declare them. `self` is not a reference shorthand. Keeping it reserved prevents historical `self:<local-name>` values from becoming valid canonical ids.
- The two store namespaces are independent: owning the unscoped name `foo` grants no rights over `@foo/*`, and vice versa. A scoped id whose slug equals its handle (`@foo/foo`) is forbidden, so every listing has exactly one canonical id.
- The handle `rome` is reserved for first-party apps shipped with the platform — the reservation covers both the scoped `@rome/*` namespace and the unscoped name `rome`.

**Not to be confused with:**

- **Listing id** — identifies a store listing. For a store install it is also the app id, cross-checked against the bundle manifest. Local-only apps can use an unscoped app id without a listing.
- **[Handle](#handle)** — the publisher namespace inside a scoped listing id, not an identifier of any single app.

## Artifact names and references

Every agent, action, and skill has a local name inside its owning app. The app
id and local name form its canonical artifact id:

```text
<app-id>:<local-name>
```

For example, the `app_creation` skill in the `coding` app has the canonical id
`coding:app_creation`.

A scoped app keeps its complete namespace. The `baz` agent in `@foo/bar` has
the canonical id `@foo/bar:baz`.

New format version 2 local names match `^[a-z][a-z0-9_-]{0,63}$`. Every format
version rejects `:` in a local name. The separator belongs to reference syntax,
so `coding:app_creation` is a reference, not a valid definition name. Format
version 1 remains readable for legacy bundles. New apps write format version 2
and use qualified references.

**Contracts:**

- Agent, action, and skill definitions declare only their local name. A definition such as `name: example:foo` is invalid.
- The Agent local name `main` is reserved for Rome Core. Apps must choose another Agent name. This restriction does not apply to Action or Skill local names.
- Every format version 2 reference uses `<app-id>:<local-name>`, including references to another artifact in the same app.
- Runtime registries, authorization checks, and new durable references use canonical artifact ids.
- A bare name is a legacy input. The compatibility resolver maps it to one stable canonical artifact id. New app definitions and references do not create bare-name behavior.
- The complete manifest app id owns the namespace. For a scoped Store app, that includes its `@handle/slug` scope.

**Not to be confused with:**

- **Local name** — the unqualified name declared by one artifact, such as `app_creation`.
- **Canonical artifact id** — the runtime identity, such as `coding:app_creation`.

## App-author SDKs

Apps consume three supported packages published under the `@rome-os/` scope: `@rome-os/app-runtime` (server-side), `@rome-os/app-web-sdk` (web bundles), and `@rome-os/ui` (the shared component kit, web only).

**Contracts:**

- These three packages are the entire supported app-author surface. Rome also publishes internal packages for its own cross-repository use. Apps must not depend on them.
- Apps defines what an app receives from `@rome-os/app-runtime` and runs the app, without depending on the contexts that supply it. The app host builds each part of that surface from Chats, Identity, Routines, Connections and the other contexts. It may depend on any of them, and none of them depends on it.

**Not to be confused with:**

- **Internal `@rome-os` packages** — published for Rome's own cross-repository use, not part of the supported app-author surface.

## Caller identity

The caller is the request identity an app observes: the [guardian](../design/access.md), a [visitor](../design/access.md), or anonymous. The host resolves it before an app handler runs and hands the same shape to server code and web code.

**Contracts:**

- The host derives the caller from primary session material and strips identity headers arriving from outside before a handler runs — an external caller cannot forge an identity ([access control](../design/access.md)).
- The platform gates access at the edge regardless of what the app does with the caller. In-app checks refine the platform gate, never replace it.
- The web-side caller is advisory, for UI gating only. Enforcement lives server-side.
- The SDKs ship the standard visitor gate, so apps do not re-implement it. An anonymous caller receives the wire-stable `visitor_auth_required` error, and app frontends key on that code to start visitor sign-in.
- A caller holding both a guardian and a visitor session resolves as the guardian.
- What an agent does in a turn the app starts is what the app gave it, whoever the caller is. An app whose visitors can reach an agent chooses that agent's tools and actions with them in mind. `actions: ["*"]` includes Rome's own read tools, such as the people and routine lists. The device list answers only the guardian's turns.
- A visitor session may carry a favor credential. It stays host-side — app code can cause the runtime to spend it, never read it.

**Not to be confused with:**

- **[Actor](actions.md#actor)** — the actor is stamped on every action execution in the chain. The caller is what one app observes for the request it handles.

## Connection access

An app uses an existing [Connection](../design/connections.md) through
`ctx.connections`. Core brokers the call. The app never receives the provider
credential, client, or unrestricted transport. Provider grants say what the guardian
has let Rome access. App access says which installed app may use one granted
identity for one operation.

**Contracts:**

- Access defaults to denied. A Core-owned policy names the app, Connection, identity,
  operation, side-effect classification, approval mode, and any stored input constraints.
  Policies granted from Settings or chat stay active until revoked or replaced by a new
  grant epoch (Core still honors an existing stored expiry if present). A descriptor change
  from read to write requires a new policy. Disabling
  or removing the app revokes its policies. The policy is bound to the provider
  grant's current epoch. Reconnecting the Connection creates a new epoch and requires
  new App access. Fixing or otherwise giving its grant again does the same. Automatic
  renewal keeps the current epoch. Guardian policy listings label a replaced grant
  instead of presenting its policy as current.
- A provider operation is invisible until its Connection descriptor explicitly opts it
  into app access. A policy cannot expose an arbitrary HTTP request, provider client,
  credential read, or global Connection mutation.
- `list`, `describe`, and `operations` reveal only Connections and identities covered by
  the app's active policies. Their pages and payloads are bounded. `operations`
  distinguishes provider support from permission to invoke. Each `list` summary names
  the identity the App passes to the other calls.
- The host worker runtime stamps the executing Action from Core-owned execution context,
  and Core maps that registered Action to its owning App. App request fields cannot
  select an App id. In a cross-app Action call, the callee runs with the callee App's
  access. Caller fields do not transfer the caller's access or let it claim the callee's
  id. A system Action has no App connection access unless Core built a context for a
  concrete App entry point. This binding assumes the trusted-plugin model described
  below, not a hostile worker process.
- Core validates the operation schema and every policy constraint before execution. A
  resource constraint that cannot be resolved from the input denies the call instead of
  broadening it.
- Invocation uses the Action engine for approval and execution. A write requires a
  stable request id. Request ids on reads are ignored. Write operations declare the
  bounded, non-secret fields Core may show in an approval preview. Core persists that
  safe preview with the approval and delivers it to the originating conversation when
  one exists. Reusing a request id within the seven-day retention
  window never repeats the effect, and an interrupted write whose provider outcome is
  unknown is not retried automatically. Records become eligible for pruning after that
  window and are removed by Core's periodic cleanup even when the App is idle. Disabling
  or removing an App also rejects its pending invocations and clears their stored input.
  Startup preserves a pending invocation only when its durable approval exists. A duplicate
  of a failed invocation includes the original structured error code.
- Read operations default to `approvalMode: "not_required"` (**Allow**) and execute
  synchronously. If the guardian sets a read operation to `approvalMode: "required"`
  (**Ask every time**), `ctx.connections.invoke` returns `pending_approval` and queues a
  `core:app_connection_read_with_approval` approval request. Once approved, Core replays
  that action and returns the provider output to the replayed action result and
  originating agent turn rather than to the earlier `invoke` call. Because read
  invocations do not deduplicate by `requestId`, apps should treat `pending_approval` on a
  read as terminal for the current call instead of retrying automatically.
- Write operations default to `approvalMode: "required"` (**Ask every time**) and return
  `pending_approval`. Their later provider output is not delivered to the App, so
  providers should expose a follow-up read when the App needs to resolve the created
  resource. A guardian can switch an individual write operation to **Allow**
  (`approvalMode: "not_required"`) in Settings to skip per-call approval.
- Core rechecks the policy revision and the provider grant immediately before calling
  the live capability. Revocation, expiry, degradation, or replacement cannot leave a
  captured authority usable. Startup reconciles persisted policies against the current
  App catalog before the broker accepts work.
- The audit trail records attribution, authorization and approval outcomes, an execution
  id, and a hash of the request id. It does not record credentials, operation input, or
  provider output. This first version retains audit rows for the same bounded seven-day
  window as invocation records.
- This boundary governs supported runtime paths in the trusted-plugin model. It is not
  a sandbox against arbitrary code already executing in the Core process.

**Not to be confused with:**

- **Provider grant** — the guardian's authorization for Rome to reach an external
  identity. App access neither duplicates nor owns that credential.
- **Connection setup** — the guardian flow that creates or repairs a provider grant.
  Apps cannot start setup through `ctx.connections`.

### App access in connection details

Settings → Connections shows **App Access** in the details of each connection
that offers operations to apps. It lists the operations by identity and shows
which installed apps have grants. The guardian can set each operation to
**Deny**, **Allow**, or **Ask every time**, apply a preset template (read-only,
read-only with ask on writes, or docs & wiki read-only), or revoke all grants
for one app on the connection.

Where the provider offers a scope check, the dashboard compares its result
with the scopes required by the selected app's grants. The check reads the
provider's scope status. An administrator manages scopes in the provider
console and gives the bot access to individual resources as needed. The app
access modal also lists recent audit entries newest first.

### Feishu bot operations

Feishu operations run as the connected bot with identity `app`.

| Area | Operations |
| --- | --- |
| Documents | Read plain text, create a document, and update a document |
| Drive | Inspect a file or folder |
| Wiki | List spaces, get a node, and list child nodes |
| Base | Read Base details, tables, fields, and records |
| Sheets | Read spreadsheet details and cell values |
| Calendar | List, get, search, and create events |
| Chats | List messages in a chat |
| Scopes | List the bot's tenant scope grants |

Creating or updating a document and creating a calendar event ask for guardian
approval by default (`approvalMode: "required"`), and the guardian can switch
individual operations to **Allow** in Settings. For `feishu.document.read`, the bot needs a scope that covers
`docx:document:readonly` and permission to open the document. The SDK input
`{ documentId }` takes a Docx ID of at most 128 ASCII letters and digits.
The output contains the ID, `content`, `format: "plain_text"`, and
`complete: true`. The operation rejects content above 128 KiB.

Feishu API requests time out after 15 seconds and accept responses up to 256 KiB.
An app with a grant calls the operation through the SDK.

```typescript
const result = await ctx.connections.invoke({
  connectionId,
  identity: "app",
  operation: "feishu.document.read",
  input: { documentId },
});
```

The gateway compares the canonical ID against the app's resource constraint.
Read results are discarded when app access expires or is revoked during provider
I/O, or when the provider grant changes. Provider failures expose only fixed
reasons such as `provider_scope_required`, `provider_resource_denied` and
`provider_not_found` in the optional SDK error `reason`, with code `provider_error`.
Apps branch on `reason`, not the human-readable `message`. Provider messages,
headers and credentials are not forwarded. The audit keeps no document content.

The local Lark app uses this operation for managed `docs.fetch` calls. An error
from the managed connection ends the call.

## Lockfile

Durable state for every applied app lives in a single per-profile lockfile. Each entry records the app's source, enabled flag, terminal state, installed hash and version, and last error. See [`architecture/app-lifecycle.md`](../architecture/app-lifecycle.md) for the components that maintain it.

**Contracts:**

- The lockfile is the single source of truth for durable app state — there is no per-app deployment record and no reconcile loop.
- An entry's state is terminal — installed, failed, or broken. Installing and uninstalling exist only as runtime overlays surfaced through the catalog while an operation is in flight. They are never written to disk.
- A broken state means the on-disk bundle drifted from what the lockfile expects (failed probe at boot, or a corrupted entry that the salvager recovered).
- There is exactly one lockfile writer, and lockfile writes are atomic ([ownership](../architecture/app-lifecycle.md#ownership)).

**Not to be confused with:**

- **The app catalog** — the in-memory resolved view the runtime reads. The lockfile is the durable record it is rebuilt from.

## Install sources

The source names where an app's bytes come from. Three kinds exist:

- **Source** — a local app repository. The daemon builds it, packs it, and installs the packed artifact. This is the dev flow.
- **Bundle** — an already-packed artifact, installed as-is. First-party apps shipped with Rome install this way.
- **App store** — a published bundle on [Rome Cloud](rome-cloud.md), named by listing id, version, and content hash. The installer downloads the bundle, verifies the hash, and extracts it.

**Contracts:**

- The source determines provenance and *how* the bytes arrive. It does not affect runtime semantics: once the installer activates a bundle, all kinds converge on the same activation point, and provenance is invisible at runtime.
- The runtime reads an app's files only through its single live-bundle activation point. Activation is swapped atomically, and identical sources are content-addressed so they cache-hit on re-install (crash ordering in [`architecture/app-lifecycle.md`](../architecture/app-lifecycle.md#crash-model)).

**Not to be confused with:**

- **[Lockfile states](#lockfile)** — the source says where the bytes come from. The lockfile state says what happened when they were applied.

## Lifecycle operations

The lifecycle operations apply apps to a profile: install, uninstall, and enable/disable. Each is a blocking call that runs to a terminal state recorded in the [lockfile](#lockfile). Component ownership and crash ordering live in [`architecture/app-lifecycle.md`](../architecture/app-lifecycle.md).

**Contracts:**

- Install is a completion barrier: when the call returns success, the new bundle is live and the runtime has finished reloading it. The caller never polls.
- A reinstall keeps the previous bundle live until the install ends. The app's agents, actions, skills, hooks, web pages and API answer while the new bundle materializes. A failed reinstall unloads the app until a later install succeeds, because only installed entries load.
- An invalid local source is rejected before any state is written. The declared install mode must agree with the observed directory shape, and a bundle missing a manifest-declared output is rejected up front. A healthy installed app cannot be flipped to failed by a bad install attempt.
- A failed install keeps the recorded hash and version, and the previous bundle stays on disk. Only the state and the failure fields move.
- Uninstall always drops the lockfile entry, even when disk cleanup fails part-way. A later install of the same id recovers the disk state.
- Dependency installation applies no minimum release age, so a bundle can consume an SDK published in the same release window.

**Not to be confused with:**

- **[Install sources](#install-sources)** — the source says where the bytes come from. The lifecycle operations apply them.
- **[Lockfile](#lockfile)** — the lockfile records the terminal outcome. The operations produce it.

## App store

The app store is a Rome Cloud-hosted directory of publicly available apps. Two objects are kept deliberately separate:

- **Listing** — the store identity of an app: its [listing id](#app-ids) (`<slug>` or `@<handle>/<slug>`), owned by a handle, survives across versions. Listings have lifecycle states published and taken-down.
- **Version** — one immutable bundle: a frozen content hash, a SemVer string, a publication timestamp. Versions have lifecycle states live, superseded, and revoked.

Listings give an app its durable name. Versions give a specific bundle its address. Splitting them lets a listing be taken down without losing version history and lets versions be revoked without affecting the listing.

**Contracts:**

- Published versions are immutable, SemVer is monotonic per listing, and superseded/revoked versions are retained indefinitely.
- Updates are opt-in: the consumer never polls the store in the background.
- A published bundle is self-contained but not pre-installed: it declares its dependencies without workspace references, and dependency installation runs after extraction.
- A version with `app.yaml#includeSource: true` carries its root `src/` directory in the same bundle. That manifest field is the version's source-availability signal.

## Remix

A remix is a new project directory populated with code from an App Store app, whether installed or not.

**Contracts:**

- Core offers Remix for an installed Store app whose installed `app.yaml#includeSource` is true. The Store entry checks `sourceAvailable`. Core still requires `includeSource` in the downloaded bundle.
- A remix always receives a new app id and a new authoring directory. It never updates or overwrites the installed source app.
- A scoped remix name maps to a path-safe local app id. For example, `@ray/calendar` maps to `ray-calendar`.
- Core copies installed code locally. For a Store pin not installed locally, it downloads, verifies, and extracts the bundle without installing the source. Both paths copy the complete code root without assuming a `src/` layout. Creation does not install the new app either.
- The derived `app.yaml#remix` block records the source listing and version. The lockfile and Rome Cloud do not store a second lineage record.
- Declared action, agent, and skill names are qualified with the derived app id before installation.
  Structured references follow the same mapping.
  The authoring pass updates semantic references in free-form code.
- A database-backed remix receives a table prefix derived from its new app id and generates a fresh initial migration. Copied source migrations cannot be installed while they still address the source app's tables.

**Not to be confused with:**

- **[Rome Cloud](rome-cloud.md)** — the service hosting the store. The store is one of its surfaces.

## Handle

A handle is the publisher namespace in a scoped [listing id](#app-ids) (`@<handle>/<slug>`). An unscoped name occupies a handle namespace of its own.

**Contracts:**

- Handles are first-class objects on the app store: each handle has its own ownership and an authorized-publisher set, separate from any single user account.
- The `rome` handle is reserved for first-party apps shipped with the platform — in both namespaces, as described in [app ids](#app-ids).

**Not to be confused with:**

- **[Listing id](#app-ids)** — a handle names a publisher namespace. A listing id names one published app within it.

## App data

Each app gets a persistent data directory for files outside the database, plus database tables namespaced by a per-app prefix.

**Contracts:**

- Both the data directory and the app's tables survive an install→uninstall→re-install round-trip. Only an explicit purge at uninstall wipes them.
- The routines an app manages do not survive an uninstall. Uninstall deletes them with their run history, and the app recreates them after a reinstall. See [Routines](data.md#routines).
- A database-backed scoped app must declare `db.tablePrefix`. The scoped app id itself is not a SQL identifier.

**Not to be confused with:**

- **[Memory](data.md#memory)** — memory is the guardian's knowledge, git-tracked and agent-readable. App data is an app's private state.

## Hooks

Hooks are event handlers that trigger behavior in response to system events. An app declares its hooks in its manifest.

A **channel-message** hook hears every message that arrives through any of Rome's [accounts](../domains/chats.md#account). It is deprecated: Rome answers those messages itself ([channels](../architecture/channels.md)), so no app needs one. The host counts each hook it loads ([deprecated app SDK symbols](../observability/schema.md#deprecated-app-sdk-symbols)), and a later breaking release removes it once no app declares one. Its `createHook(deps)` receives `ChannelMessageHookDeps` from `@rome-os/app-runtime`, and the hook hears messages through `deps.channels`, one subscription per channel that can receive.

Apps can also observe the agent turn lifecycle with the **agent-turn-started** and **agent-turn-finished** hooks. Lifecycle payloads carry stable session and turn ids, agent name, channel thread context, timing, metrics, status, and final output text where available. The agent context tells Rome a turn started or ended through the `TurnLifecycle` port in [`packages/core/src/agent/domain/turn-lifecycle.ts`](../../packages/core/src/agent/domain/turn-lifecycle.ts), and `AppTurnHooks` in [`packages/core/src/app-host/app-turn-hooks.ts`](../../packages/core/src/app-host/app-turn-hooks.ts) delivers it to these hooks.

An app sets up the state it depends on, such as a routine it must always have, with the **app-started** hook. An *app start* is one installed bundle of one enabled app becoming active in the daemon. Boot starts every enabled app, and an install, an upgrade, or a re-enable starts that app again. A re-install of identical content is not a new start. Rome calls the hook's `onAppStarted(event)` once per app start, and `event` carries the app id and its manifest version.

**Contracts:**

- Every app that declares a channel-message hook gets its own, created with the same deps, and each hears every message of someone [let in](../domains/participation.md#entry). One app's hook that fails to load or to register marks that app failed and leaves the others live. Installing, removing, enabling or disabling an app starts or stops that app's hook alone. Rome answers connection messages itself, beside these hooks ([channels](../architecture/channels.md)), so an app's hook hears a message Rome may also answer. Each subscriber hears a chat's messages one at a time, so a handler that never settles stops that chat for every hook.
- A channel-message hook subscribes in `register`, through `deps.channels`. The host calls `register` once per activation, and again only after `unregister`, so a hook handles `register`, `unregister`, then `register` again. When the host adds a channel to `deps.channels` while the hook is active, it calls the hook's optional `addChannels` with the new channels. On a hook without one, the host calls `unregister` then `register` at once, which drops events still waiting on the hook's existing subscriptions. A hook with neither hears them only after the next restart. It never calls the hook per Connection, because a channel's subscription follows whatever backs it. A hook written against the removed `registerConnection` hears nothing until it subscribes this way. Its deps carry no `talkRouter`: a hook hears through `channel.inbound` and answers through `channel.send`. Through the 0.7 release, reading `deps.talkRouter` throws an error that says so.
- Lifecycle hooks are best-effort and non-blocking: Rome schedules every loaded app hook for the event, logs failures, and does not delay or fail the agent turn when a hook throws.
- Lifecycle payloads never include the prompt text (start metrics carry only its length).
- Lifecycle hooks fire for root agent turns and subagent turns. Subagent events carry a parent reference (parent session, turn, and agent). Apps that only care about root turns filter for events without one.
- An app-started hook runs after boot finishes, so the actions, routines, and agents of every app are available to it. Its deps always carry `appContext`.
- An app-started hook is best-effort and non-blocking. Neither boot nor the install waits for it. Rome logs a throw and does not call the hook again until the next app start.
- Every boot is a new app start, so an app-started hook must be idempotent. It checks that its state exists before it creates the state.
- An app-started module that does not export `createHook`, or whose hook has no `onAppStarted`, marks the app failed in its runtime status.

**Not to be confused with:**

- **[Action](actions.md)** — a hook reacts to a system event and routes into an action. The action is what runs.
- **[Routine](data.md#routines)** — a routine is a guardian- or agent-authored trigger→action binding managed as data. A hook is app-owned code declared in the app's manifest.

## Share targets

A share target is an app's declaration, under `web.shareTarget` in its manifest, that its web page takes text the user sends to it from elsewhere. It is the [Web Share Target](https://developer.mozilla.org/en-US/docs/Web/Manifest/share_target) member of the app's web manifest, declared once in `app.yaml`.

```yaml
web:
  manifest: web/manifest.json
  shareTarget:
    path: /quick   # app route; optional, defaults to the app's own page
    width: 380     # optional: window size the page is designed for, in points
    height: 460
```

Rome opens `/full/apps/<appId><path>?text=<the text>`. The page reads `text` from the query, starts its work with it, and treats a missing `text` as an ordinary open.

A surface that shows the page in a window of its own owns that window, and the app owns what is inside it. The app shapes the window two ways:

- **`path`** points the window at a page built for it, such as a compact view of the answer, separate from the app's full page.
- **`width` and `height`** give the size that page is designed for, between 280 and 720 points wide and 200 and 900 points tall. Rome publishes them as `rome_share_panel` in the app's web manifest. They are a starting size: the surface keeps the window on screen, and the user can resize it.

Surfaces that send text:

- **The Mac app's share shortcut.** The guardian picks the app with **Open with ⌥D** in its app menu. Pressing ⌥D anywhere reads the selection in the frontmost app and shows the page in a floating panel. See [The Mac app's floating panel](#the-mac-apps-floating-panel).
- **A phone's share sheet**, for an app installed to the home screen from a browser that honors `share_target`.

**Contracts:**

- `path` is plain `/segments` of letters, digits, `-` and `_`, with no dot segments, query or fragment, so the target stays inside the app's route. Rome adds `text` itself.
- The target is always the app's full-screen route, on the same Rome.
- The app does not set the window's frame, position, transparency or stacking. A borderless page from an untrusted app could pass for another app or a system dialog.
- The installed-apps list marks such an app with `acceptsSharedText`, so surfaces offer only apps that take text.

### The Mac app's floating panel

The panel is a macOS panel window the Mac app owns. It shows the app's share page and nothing of the app runs outside that page.

| Behavior | What happens |
|---|---|
| Opening | ⌥D reads the selection: Accessibility first, then a ⌘C with every clipboard item and type put back. A copied password (`org.nspasteboard.ConcealedType`) is left alone and the panel opens without text. |
| Text | Cut to 2,000 characters and 6,000 percent-encoded bytes, never inside a character, because it travels in the URL. |
| Size | The app's `width` and `height`, within the limits above, else 420 × 560; never larger than the display. The user can resize it down to 280 × 200. |
| Position | Beside the pointer, kept inside the display's work area. |
| Frame | A standard macOS title bar with the app's name and a close button. |
| Focus | Shown without taking focus, so the app being read stays in front. Clicking into the page focuses it for typing. |
| Stacking | Floats above other windows and follows the user across Spaces and full-screen apps. |
| Again | ⌥D with new text loads it into the open panel. ⌥D with nothing new selected, Esc, or the close button hides it and returns focus. |
| Loading | Waits until the Rome is reachable; a failed load loads again on the next press. |
| Off | Settings → General → Shortcuts shows the key and the app it opens, and ✕ turns it off, whichever Rome the app is on. The key also turns off when the Rome answers that it has no such app. One app holds the key at a time. |

The page runs sandboxed with no preload, the same as an app on the Desktop, and links that open a new window go to the system browser.

## Event sources

Deprecated: events of a connection come from Connections, and no app shipped with Rome declares `eventSources` ([ADR](../adrs/act-and-watch-live-in-core.md)). An app made outside Rome may still declare it. Not yet true: the connector app still declares `provider:event:github.*`, and Rome reads event sources only from app manifests, until rome-os/rome#3552 moves them.

An event source is an app's declaration, under `eventSources` in its manifest, that it delivers a family of event-bus events and can subscribe to them at the provider. Each entry names the event-name glob (`events`, one `*`), the event `types` that fill the `*`, the filter fields that pick the subscription target (`keys`), and the action that checks or creates the subscription (`ensureAction`). The connector app declares `provider:event:github.*`, keyed by `repository.full_name` or `organization.login`.

**Contracts:**

- A `defer` on a declared event calls the `ensureAction` before it creates the wait, and fails with the action's reason when the subscription cannot be made. The filter must cover every field of one `keys` entry.
- A `defer` on an event that neither Connections nor an app declares always creates the wait. When nothing has emitted the event since Rome started, the result carries a warning, because the event catalog starts empty on every start and cannot tell a misspelled name from an event that has not happened yet.
- Rome runs one subscribing call per event source at a time, because a provider subscription can be shared state that two concurrent calls would overwrite.
- Rome never removes a subscription that a wait created, because other routines may depend on it.
- `search_event_catalog` lists every declared type, even one not yet emitted, with `subscribable` and `keys`. Its `match` input calls the `ensureAction` in check-only mode (`dryRun`) and reports `active` per type. Without `match` it makes no provider calls.
- The `ensureAction` takes `{ eventName, filter, dryRun }` and returns `subscription`: `existing` or `created`, or with `dryRun`, `active` or `inactive`.

**Not to be confused with:**

- **[Hook](#hooks)** — a hook is app code that reacts to a Rome event. An event source tells Rome which provider events an app can deliver onto the bus.

## Watch providers

Deprecated: Rome's connections are what the Concierge follows ([ADR](../adrs/act-and-watch-live-in-core.md)). An app made outside Rome may still declare `watchProvider` in its manifest: the four actions (`sources`, `ensure`, `normalize`, `release`) that let the Concierge follow a service through it. Core follows such an app only if it owns all four actions it names, since they run as the Concierge ([Following](../architecture/concierge-following.md)). Not yet true: the connector app still declares `watchProvider` until rome-os/rome#3552 moves its watch into Connections.

`watchProvider` and [event sources](#event-sources) are separate: a watch provider serves the Concierge's follows, and an event source serves `defer` and the event catalog.

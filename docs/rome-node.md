# Rome Node

[`@rome-os/node`](../packages/rome-node-cli/README.md) provides the `rome-node`
command. [`@rome-os/node-core`](../packages/rome-node-core/README.md) provides the
JavaScript client, caller daemon, authorization, and embedded computer host.
The CLI works without Rome Core. Rome Core depends on the library and prepares
caller credentials after the instance binds to Cloud.
The production image and local development stack install the CLI explicitly.

## JavaScript clients and process ownership

The caller daemon owns one Gateway connection and matches pending requests.
CLI commands and JavaScript clients using the same configuration directory and
port share that daemon. The CLI owns terminal interaction and exit codes.
A Web Server can use `createNodeClient(config)` from `@rome-os/node-core/client`
to list devices, describe them, run actions, and query caller connection status.
`runBinary()` runs an action with raw input and output bytes, as described in
[Binary frames](#binary-frames). `copy()` copies a file to or from a device, as
described in [Copying files](#copying-files).

`getConnectionStatus()` does not start the daemon. It returns `null` when no
service runs, or `{ pid, protocolVersion, connection }`. The connection status
belongs to the caller-to-Gateway connection. It does not report whether each
remote device is online. Device listing returns authorization records.

Device operations start the daemon from the core package when needed. The
library does not depend on a CLI executable or the embedding process entry point.
Concurrent starts use the same OS listener bind. A client disconnect leaves
other clients and the shared daemon running. Explicit stop affects all clients.
Protocol version mismatch requires an explicit stop and restart.

The target computer host runs separately, in `rome-node connect` or an embedding
application such as an Electron main process. `connectHost()` accepts a credential
store, authorization callback, event callback, and abort signal. It does not
print terminal output or install process signal handlers.
See the [library examples](../packages/rome-node-core/README.md) for both APIs.

On a terminal, `rome-node connect` shows a status screen once sign-in is done: the
connection, request counts from the audit log, and the latest requests. Without a
terminal (a service, a redirect, CI) it prints one `Connection: <status>` line per change
to stderr instead.

## Devices in Rome

A device is a phone or a computer that the guardian signed in to their Rome
Cloud account. An **ability** is one thing a device lets Rome do, such as
Calendar, with one switch on the device and one or more tools. The Rome app
labels the switch **Live access**. An ability is on when it is switched on there
and the device does not report that its system denies it. Apple Health cannot tell,
so it counts as allowed. When it is off, `offBecause` says why, if the device tells:
`not_allowed` when its system refuses, also with the switch off, and `switched_off`
otherwise. Every text about an ability that is off names the one step that helps: the
device's own settings for the first, the Rome app there for the second, and both when
the device does not tell. `personal` says whether an ability reads the person's own
data, as the device reports it. It only informs, and is absent when the device does
not say. A computer has two abilities under its one switch:
**Commands and files**, and **App windows**, which macOS must allow too.

Core reaches devices through one module, `Devices`
([`devices/devices.ts`](../packages/core/src/devices/devices.ts)): list them, list
their tools, call a tool, rename, remove, and take a device's report. Devices are a
source of tools beside [connections](design/connections.md), and neither imports
the other. `pnpm lint:imports` checks both. No code that uses a device asks for its
platform, which `pnpm lint:devices` checks.

- **Rome Cloud says which devices there are, and each device says what it lets
  Rome do.** While Rome Cloud is out of reach, the last list stands. After a restart
  of Rome, the devices that have reported stand in for it. A device id is
  never given to another device, and a new sign-in gives the device a new one. The
  app install keeps its own id, by which synced data is kept and by which Rome
  knows the ids that the same phone had before. A call does not take a former id,
  and Rome moves the saved routines to the new one once the phone has reported.
  After a removal through Rome the phone is a new device.
- **Each tool of a device is an action, `device:<tool>`,** for agents, routines and
  apps, whatever number of devices have it. A tool of an ability that is off is not
  offered. These actions run for the guardian, for the members of this Rome and for
  work that acts for no one person, and refuse everyone else, which
  [`device-actions.ts`](../packages/core/src/app-host/device-actions.ts) checks. It
  does not check the `rome-node` command in a shell.
- **A call names its device,** by id, in the slot where a connected service's tool
  has its account. Without one it does not run, and the answer lists the devices
  that have the tool. Rome never picks a device or uses another in its place. The
  agent is told which device the guardian writes from.
- **An outcome is true.** A call that did not run says why, with the reason of
  `NotRun` in front, such as `offline: …`. A call that may have reached the device
  without an answer says `no_answer: …`, that its outcome is unknown. A failure of the
  device itself comes in its own words. When Rome Node itself cannot be used, the
  answer says whether it is not set up, not running or another version, and
  `system:read_devices` says the same as `deviceService`, beside the last known devices. An
  answer names its device by id, and by name when Rome knows it without asking. Rome
  sends nothing twice and keeps nothing for later, so the agent says so and the
  guardian asks again.
- **Removing a device needs the guardian's approval when an agent asks for it.** It
  turns off the synced data of an app install that no other device has.
- **The older names still answer.** `system:run_on_device` and `core:device_run` run
  only on a device the call names, and `core:device_describe` answers as
  `system:read_devices` does. A routine on one of the first two is saved as one on
  `device:<tool>`, and must name its device. At its start Rome moves the routines
  saved before. Such a routine without a device gets the only device that has
  the tool and reached Rome or Rome Cloud in the last 7 days. With none or several it does nothing,
  and for an enabled routine of the guardian Rome asks which device to use. When the
  list of devices does not come in time, such a routine waits for the next start.
- **Rome sends one intro for an ability,** once it first works on any device.

### What a computer lets Rome do

A phone reports its abilities by itself. A computer does not know which Rome to
report to, so `Devices` asks it with `system.info` and keeps the answer as its
report. It asks when Rome starts, each time the devices are listed, behind an agent's
turn when the last list is older than five minutes, and before a call for a tool that
the computer is not known to have on.

The answer describes the computer's abilities under `abilities`, each with its state
and its tools, and `Devices` takes them as they are. A later version can therefore
bring a new tool without a change to Rome. An ability that the answer leaves out
stays as last known, turned off, and a computer whose switch is off leaves out all:
they are then `switched_off`.

Older versions give only the names of their actions. For those Rome uses its own copy
of the descriptions,
[`computer-abilities.ts`](../packages/rome-node-core/src/computer-abilities.ts), so they
need no update. App windows are on when the `computer_use` capability has the state
`on`, not allowed in the state `needs_permission`, and switched off in `not_set_up`. A Mac app from before version 1.1.273 gives the same action names other
arguments, so it gets no app window tools until it is updated.

A computer that runs actions but lacks a tool of that copy has `needsUpdate` in
`Devices.list()`, kept with its report. No version number or platform is compared. Its
card on the Devices page then asks to update Rome on that computer. While an older
version is switched off, its answer does not show what it lacks, so the last known
value stays.

Bytes never pass through a call's arguments or an answer's text. They are files on
Rome's disk, and the description of a tool says how they travel:

- `fs.read` and `fs.write` copy one file of any size, as `rome-node cp` does, with
  the same checks of size and SHA-256. No computer names them as actions: an older one has them
  when `system.info` reports `transferVersion: 1`.
- `computer.refresh` and `computer.act` go as binary frames, and the PNG that
  `screenshot: true` asks for is the answer's body.

A file that comes back is in a new folder under the system's temporary folder, which
only Rome's user can open. The result names it in a `resource_link` block, and agents
get its path in `files`. Rome does not delete it. A copy has no time limit while bytes
move, but an app stops waiting for it after an hour. One that loses the computer has an unknown outcome, because the file can be in
place before the last message is lost.

## Device status in Settings

Settings → Devices shows the caller connection, connected device count, and each
device's name, platform, and status. The status is the dot on the device's icon,
with no words beside it. A device that is not connected also shows when it was
last active: the later of its last report to Rome and the `last_used_at` of Cloud's
device list, which moves each time the device signs in to Cloud. It tells apart
devices with the same name.
A line above the cards says that the devices belong to the account and every Rome on it
shares them. The remove dialog says that a removal takes the device from all of them.
**Link device** sits under the cards and opens a menu of platforms. macOS, iOS
and Windows open the Rome download page, Linux opens the
[Rome Node guide](https://romeos.cc/docs/rome/rome-node) on romeos.cc, and Android
shows as coming soon. Each card's menu renames the device or removes
it. Removing a device is one step. Cloud ends its token at once, the Gateway
disconnects it, and Cloud deletes the record. A removed device returns only as a
new device, after `rome-node connect` and a new approval. The dashboard
refreshes every 15 seconds while open.

Learning who is online takes up to about four seconds. Until that first answer, an
opened page shows the devices and statuses of the last read, from
`GET /api/devices/last`. When Rome has none, it shows placeholder cards.

The devices come from `Devices.list()`. Whether the service itself works, and
**Start service**, are about no device, so they are in
[`rome-node-service.ts`](../packages/core/src/desktops/rome-node-service.ts).
Reading either connects only to an existing daemon. Opening the page, polling, and
refreshing never start or restart it. Without one, the HTTP API reports
`not_running`, and the page says so in place of the devices. **Start service** explicitly starts the daemon on the Rome instance
through `POST /api/devices/start`. It does not authorize a computer, replace
credentials, or restart an incompatible service. Device commands can also start it.
Rome starts the daemon at instance startup or enrollment when caller credentials
are available.
After an explicit stop, the next startup or enrollment starts it again.

A running daemon without a Gateway connection appears as **Idle**, not as a
stopped service. The connection opens when a linked computer needs a reachability
check or a remote action. An empty authorized-device list does not require it.

With no linked device, the **Connect a device** section shows the same platforms as
cards. It stays visible even when the service is stopped, since linking a computer
is separate from starting the service on the Rome instance.

Cloud's device list records authorization, not live presence. The daemon sends
read-only `system.info` requests: a successful reply confirms a connected device,
`target_unavailable` means not connected, and a timeout or other failure means
unknown.
When checks are incomplete, the count is a lower bound. A failed list query or
local service failure displays an unavailable count, never a fabricated zero.

The daemon shares concurrent checks, caches completed snapshots for 10 seconds,
and invalidates the cache when its Gateway connection changes. At most four
probes run concurrently, each waiting three seconds for a reply after submission.
A refresh starts probes for at most 15 seconds after listing devices. Any devices
not checked within that budget remain unknown. Gateway connection setup has its
own existing wait limits. No history, remote actions with side effects, or new
Gateway presence protocol is involved.

## Run Rome Node with Docker

The [Rome Node image](../infra/rome-node/Dockerfile) packages the `rome-node`
CLI together with its lightweight Web UI (`@rome-os/node-web`, built with
Rsbuild) and runs `rome-node web --host 0.0.0.0` as an unprivileged container
user. The standalone `@rome-os/node` npm package does not bundle Web UI assets,
so `rome-node web` runs out of the box in the Docker image or a monorepo
checkout (or with `--assets-dir` pointing to a built asset directory). State
lives in `/var/lib/rome-node` (`ROME_NODE_CONFIG_DIR`), so mounting one Docker
volume keeps the device credential, Web UI preferences, and the
[device audit log](#device-audit-log) across container replacements.

The [Rome Node guide](https://romeos.cc/docs/rome/rome-node) on romeos.cc, which **Settings → Devices** links for Linux, shows the same Compose configuration.

On a host with a public IPv4 address, the default mapping can make port 4310
reachable from the internet. On Linux, Docker routes published traffic before
ufw rules apply and adds its own forwarding policy when firewalld is enabled.
For host-only access, use the loopback mapping below. See
[Docker's firewall documentation](https://docs.docker.com/engine/network/packet-filtering-firewalls/).

```yaml
services:
  rome-node:
    image: ghcr.io/rome-os/rome-node:latest
    # container_name: rome-node
    restart: unless-stopped
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    ports:
      - "0.0.0.0:4310:4310"
      # For access from the Docker host only, replace the mapping above.
      # - "127.0.0.1:4310:4310"
    environment:
      ROME_NODE_UI_PASSWORD: "${ROME_NODE_UI_PASSWORD:?Set ROME_NODE_UI_PASSWORD before starting Rome Node}"
      # ROME_NODE_NAME: "My Container"
      # TZ: "UTC"
    entrypoint:
      - /bin/sh
      - -ec
      - |
        # Compose accepts whitespace-only values. Reject them before starting the Web UI.
        node -e 'if (!process.env.ROME_NODE_UI_PASSWORD?.trim()) {
          console.error("ROME_NODE_UI_PASSWORD must contain a non-whitespace character.")
          process.exit(1)
        }'
        exec rome-node "$$@"
      - rome-node
    command: ["web", "--host", "0.0.0.0"]
    volumes:
      - rome-node:/var/lib/rome-node
      # Optional: mount a host directory into the container.
      # - ./workspace:/home/node/workspace
volumes:
  rome-node: {}
```

1. Set a unique `ROME_NODE_UI_PASSWORD` in a `.env` file next to `compose.yaml` or in your Docker Compose UI's environment settings. This Compose configuration requires a password at startup.
2. Start the container with `docker compose up -d` or a Docker Compose UI (pin a release tag such as `ghcr.io/rome-os/rome-node:0.1.12` or an immutable `@sha256:<manifest-digest>` if you want fixed updates).
3. Open `http://127.0.0.1:4310` on the Docker host or `http://<docker-host-ip>:4310` from another machine. Sign in with `ROME_NODE_UI_PASSWORD`.
4. Click **Authorize device**, open the Rome Cloud verification link, confirm the user code, and approve the container with the same Rome Cloud account.

To change the Web UI password, update `ROME_NODE_UI_PASSWORD` and recreate the container.

When running `rome-node web` directly on a loopback bind (`127.0.0.1`), local access stays passwordless until you set a password. Choose **Set password** in the **Node actions** menu in **Host status** to set one.

If you run `rome-node web` on a non-loopback address without a password, anyone
who can reach an allowed host can claim the first password during the 10-minute
setup window. That password lets them sign in and authorize the device. Remote
execution is on by default. The Web UI stores a browser-set password as an
`scrypt` hash in `web-auth.json` in its configuration directory.

First-run browser setup accepts `localhost`, names ending in `.localhost`, and IP addresses by default. To block DNS rebinding, the Web UI rejects other hostnames during setup unless you list them in `ROME_NODE_UI_SETUP_HOSTS`. For a reverse proxy with custom domains, set this variable to a comma-separated list such as `rome.example.com,rome.lan` before starting Rome Node. Include any custom hostnames the proxy forwards in `X-Forwarded-Host`. Once you set a password, the Web UI accepts reverse-proxy domains without this list.

A reverse proxy on the same host must forward the client address in `X-Forwarded-For`, `Forwarded`, or `X-Real-IP`.
If the proxy omits the client address and sends a local Host header over loopback, its requests look local and can turn the device switch on.
If a container bridge presents a non-loopback peer, run `docker compose exec rome-node rome-node execution on` from the Compose directory. With the optional `container_name: rome-node` above, use `docker exec rome-node rome-node execution on`.

After approval, the container connects to the account Gateway and appears on
**Settings → Devices** and in `rome-node device`. From the Web UI you can:

- Connect or disconnect from **Node actions** while keeping the stored credential.
- View **Allow remote execution** in **Host status** and turn it off from any authenticated Web session. To turn it on, use a loopback Web session on the machine running Rome Node or run `rome-node execution on` there.
- Inspect the local **Audit log** (`/log`) directly in the Web UI —
  including the 24-hour activity chart, status filters, command/folder search,
  request metadata, and bounded `stdin`/`stdout`/`stderr`/file previews — or
  jump to Rome **Settings → Devices** (or run `rome-node audit` inside the container).
- Choose **Reset credential** from **Node actions** to re-authorize under another identity.

Recreating the container with the same volume keeps the device identity and
audit log. The container reconnects without another approval. If the device is
removed from the account, the container stays up so you can re-authorize from
the Web UI.

For a headless deployment, remove the `ports` and `entrypoint` blocks and the
`ROME_NODE_UI_PASSWORD` entry. Set the container command below.

```yaml
command: ["connect", "--device-code", "--name", "My Container"]
```

Both `rome-node connect` and the Web UI host read the device switch from `web-config.json` on the shared volume.
Rome Node offers remote execution for commands and files. Window control runs in the Rome Mac app.
Turning remote execution off stops active work. While off, the host answers `system.info` with an empty action list and refuses other actions with `computer_use_off`.
Turning it on restores service without a restart.
Run `rome-node execution` to read the switch and `rome-node execution off` to turn it off. An unreadable file or invalid switch value disables remote execution. Run `rome-node execution on` to repair the saved switch and allow remote execution.

To take this computer off your account, choose **Remove** on its device card, then stop
the container with `docker compose down`.

### Build the image

Build the [Rome Node image](../infra/rome-node/Dockerfile) for the local Docker host.

```sh
docker buildx build --file infra/rome-node/Dockerfile \
  --tag rome-node:local --load .
```

To run the local build with Compose, set `image: rome-node:local` and pass
`--pull never` to `docker compose up -d`.

### Release the image

Whenever `@rome-os/node` (`packages/rome-node-cli`) releases via the
[Release workflow](../.github/workflows/release.yml) (automatically when a
`release-please` PR merges on `main`, or manually via `workflow_dispatch` with
`package: packages/rome-node-cli` or `all`), the workflow invokes the
[Rome Node package workflow](../.github/workflows/rome-node.yml) to verify
`linux/amd64` and `linux/arm64` and publish the multi-platform image to
`ghcr.io/rome-os/rome-node` with:

- `<version>` matching `packages/rome-node-cli/package.json` (immutable, so the workflow refuses to overwrite an already-published version tag)
- `latest` (moved only for stable semver releases without a prerelease suffix)
- `<commit-sha>`

For an ad-hoc build outside a `@rome-os/node` release (for example, changes
that only touch `packages/rome-node-web` or `infra/rome-node`), run the
[Rome Node package workflow](../.github/workflows/rome-node.yml) on `main` with
**Publish the Docker image to GitHub Container Registry** selected. Ad-hoc runs
publish only the `<commit-sha>` tag without moving `latest`. A package admin
sets the GHCR package visibility to public once and verifies anonymous pulls on
both architectures.

## Chat device folders

A new chat can work in a folder on a connected device instead of in a Rome
project. With at least one device that has folders, or would after an update, the
composer's project selector opens on two levels: first Rome Cloud and each device, then Rome Cloud's
projects or that device's folders. The selector reads its projects and devices
in one request, `GET /api/chat/locations`, so the menu draws once. It lists the
[devices](#devices-in-rome) that have the tool `fs.list` on, so a phone is not
offered, nor a computer whose switch is off. A computer that is offline is listed
once it has been online with this Rome, and the menu shows no online status. One that
needs an update before it can list folders comes only with `?needsUpdate=1`, which
the web app asks for and shows disabled. While
Rome Cloud is out of reach, the last list stands. When the list takes longer than 6
seconds, the answer has no devices and the menu keeps one level. In the Mac app, the computer the app
runs on lists first, marked "This device", and opening it shows the system
folder dialog instead of the drawn folder list while the app connects it.
Opening a device lists its folders with
`fs.list`, through `GET /api/devices/:deviceId/files?path=`. An offline device is
marked then.
The route leaves out entries whose name starts with a dot. With
`includeHidden=1` it keeps them and marks each entry `hidden`; the web and iOS
pickers ask for them, hide them, and show one again when a search matches it.
The picker's **New folder** creates one folder in the folder it shows, with
`fs.mkdir`, through `POST /api/devices/:deviceId/folders` with
`{ parent, name }`. A device on an older version answers `upgrade_required`.
A chat holds a project or a device folder, never both, and
`POST /api/chat/sessions` rejects a request that names both.

Rome sets the folder only when it creates the chat. `POST /api/chat/sessions`
takes `deviceFolder: { deviceId, path }`, lists the path once to check it, and
stores the real path with the device's name and platform, and with the folder's
`AGENTS.md`, else its `CLAUDE.md`, which it reads once with `exec`. The
session response returns `deviceFolder`, or `null`.

The agent still runs on Rome, in `projects/default`. Every user message of the
chat starts with a `<device_folder>` block that names the folder and the device,
and tells the agent to work there with the `device:` actions: `device:exec` with
`cwd` set to the folder, `device:fs.read` and `device:fs.write`. The block repeats on every turn so that it stays in
context after compaction. Subagents get it from the turn's thread context. A
fork chat copies the folder into its own session, and
a deferred continuation reads it from its chat, so their later turns keep it.

Limits:

- The agent reaches the folder only through `device:` actions, which run for the
  team alone ([Devices in Rome](#devices-in-rome)). A program has about 60
  seconds to answer, and a timeout does not cancel it. Output is not streamed.
- The folder is the default `cwd` for the agent's commands, not a sandbox. `exec`
  runs as the device's OS user.
- Only webchat chats and their fork chats store a device folder.

## Local client protocol

Clients connect to `ws://127.0.0.1:<port>/rpc` using the private credential from
`daemon.json` in an Authorization header. Browser Origin requests are rejected.
The connection uses JSON-RPC 2.0 and starts with `daemon.hello`, passing
`{ protocolVersion: 4 }`. This local protocol is separate from Gateway envelopes.

| Method | Purpose |
| --- | --- |
| `daemon.hello` | Check protocol version and return a status snapshot |
| `daemon.status` | Read caller status without opening a Gateway connection |
| `daemon.stop` | Explicitly stop the shared daemon |
| `devices.list` | List authorized devices from Cloud |
| `devices.rename` | Rename `{ deviceId, name }` in the account through Cloud |
| `devices.remove` | Remove `{ deviceId }` from the account through Cloud |
| `devices.status` | Check device reachability with read-only `system.info` requests |
| `devices.run` | Forward `{ deviceId, action, args }` to a device |
| `devices.runBinary` | Forward `{ deviceId, action, args }` and input bytes to a device as a binary frame |
| `files.copy` | Copy `{ direction, localPath, deviceId, remotePath }` between the daemon's computer and a device |
| `node.status` | Read the daemon version, start time, and the state of each role |
| `log.query` | Read the [activity log](#activity-log) with a structured query |
| `log.stats` | Count [activity log](#activity-log) actions per device, time bucket, and result |
| `events.subscribe` | Subscribe with `{ topic: "connection" }` or `{ topic: "node" }` |
| `events.unsubscribe` | Remove the connection's subscription to that topic |

Every method except `devices.runBinary` uses text messages. `devices.runBinary`
uses one binary WebSocket message in each direction, so bytes are never JSON or
base64 encoded on the local hop either. The message is a 32-bit big-endian JSON
length, the JSON-RPC message as UTF-8, and then the raw body. The request body
is the action input. A successful reply carries the `ActionResponse` as `result`
and the output bytes as the body. A JSON-RPC error comes back as a text message.

`files.copy` returns `{ bytes, ms, sha256 }` as an `ActionResponse` result, or a
failed `ActionResponse`. While it runs, the daemon sends `events.transfer`
notifications with `{ requestId, bytes, total }` to the requesting client only,
at most about four per second. The request has no total wait limit. If the
requesting client disconnects, the daemon aborts the copy.

The daemon and the client close a local socket with code 1009 when one message
exceeds 64 MiB. Binary input never gets near this limit, because the client
first refuses input that cannot fit in one [Gateway frame](#binary-frames). The
daemon replaces a larger reply with a `message_too_large` failure.

Each client has one full-duplex WebSocket. Responses match request IDs within
that connection. Independent clients can use the same IDs. Events and concurrent
responses share the socket. Neither requires polling or a separate event stream.

Subscription registers the listener and sends an `events.connection` notification
with `{ pid, protocolVersion, connection }` before acknowledging the request.
The JS API wraps snapshots as `{ transport: "connected", daemon: snapshot }`.
Local disconnection emits `{ transport: "disconnected", daemon: null, reason }`,
so consumers can clear stale state. The `node` topic carries the
[activity log](#activity-log) events. Remote device presence events and streaming
action output are not provided. Device reachability snapshots use `devices.status`.

`client.subscribe("connection", listener)` and `rome-node watch` start the daemon
when initially subscribed. After a connection loss they reconnect to an existing
daemon with backoff, restore subscriptions, and receive a fresh snapshot. They do
not restart an explicitly stopped daemon. There is no event history or action replay.
Protocol mismatch stops reconnection and requires an explicit daemon restart.

Ping/pong detects dead connections. A slow observer with more than 1 MiB of
unsent event notifications is disconnected when the next event is sent, without
blocking other clients. Action replies, including large binary replies, do not
count toward this limit. Unsubscribe removes the local listener. Disconnecting a client never
stops the shared daemon. `rome-node watch` writes newline-delimited JSON and
exits on Ctrl+C.

The new daemon does not serve HTTP business routes. Upgrade compatibility is
limited to detecting and explicitly stopping a running HTTP daemon with the
existing private credential. An explicit stop also reaches an RPC daemon with an
older protocol version, using that version for its handshake. A client never
silently replaces an incompatible daemon.

## Activity log

The daemon records each action it sends through `devices.run`,
`devices.runBinary`, or `files.copy` in `<configDir>/observe.db`, a SQLite file
written with Node's built-in `node:sqlite`. The daemon is its only writer. The
file has mode 0600 and uses WAL. It holds history only: the daemon needs nothing
in it to run, and losing it loses only past records.

No storage failure blocks or fails an action. The daemon handles a file it cannot
use by cause:

| Cause | Result |
| --- | --- |
| Corrupt file | Renamed to `observe.db.corrupt-<ms>` and replaced. Only the newest copy is kept. |
| Another schema version | Deleted and replaced |
| Lock, permission error, full disk, or a WAL that cannot be removed | File left as it is. Nothing is recorded until the next start. |

An action row holds the device, the action, the full exec command, arguments, and
working directory, the start and end times, and the outcome: `ok`, `error`,
`aborted`, `unknown_outcome`, or `interrupted`. An action the previous daemon left
running becomes `interrupted` at the next start. The row counts stdin, stdout, and
stderr bytes and never stores their content. `system.info` requests, including
reachability probes, are not recorded. The daemon replaces each occurrence of its
own credentials with `*` of the same length. Rows older than 30 days are deleted,
and the oldest rows go first when the file exceeds 64 MiB. Only that size limit
rebuilds the search index, because the rebuild runs on the daemon's event loop.

`log.query` takes a structured query, never SQL: `{ kind: "actions" }` with the
optional filters `before` (an action id), `limit` (100, at most 500),
`direction`, `peer`, `outcome[]`, `result[]`, `since`, `until`, and `text`. It
returns `{ rows, hasMore }`, newest first. `since` and `until` bound the start
time in milliseconds since the epoch, `since` inclusive and `until` exclusive.

`result` sorts an action into one of four groups that the device pages count and
filter by:

| Result | Actions |
|---|---|
| `running` | Not ended yet |
| `succeeded` | Outcome `ok`, exit code 0 or none, and no signal |
| `failed` | Outcome `error`, or outcome `ok` with a non-zero exit code or a signal |
| `no_result` | Outcome `unknown_outcome`, `aborted`, or `interrupted` |

`log.stats` takes `{ since, until?, bucketMs, direction?, peer? }` and counts the
actions that started in `[since, until)`. `until` defaults to now, `bucketMs` is
at least 1,000, and the range holds at most 1,000 buckets. It returns
`{ since, until, bucketMs, groups }`, where each group is
`{ peer, bucket, result, count }` and `bucket` is the index from `since`. Empty
buckets have no group. A daemon older than `log.stats` answers -32601, and the
device pages then show the lists without counts or charts.

`text` matches a substring of the command, arguments, or working directory and
needs at least three characters. One response stays under 1 MiB, and one action
row carries at most 16 Ki characters of text, with `truncated` set when cut.

Subscribing to the `node` topic sends a `snapshot` event with the `node.status`
result and the running actions before the acknowledgement. Then `events.node`
notifications carry `connection` and `action` (`start` and `end`) events.
There is no replay. After a reconnect, a client fills the gap with `log.query`.

Settings → Devices shows this log for the daemon on the Rome instance. Each
device with commands in the last 24 hours gets a card with its counts, a load
chart of 10-minute buckets, and its latest commands. The card links to the
device's page at `/settings/devices/<id>`, which lists the commands with a result
filter, search, and the detail of the selected command. The dashboard opens
`/ws/node`, and Rome Core forwards the observation methods to the daemon
unchanged through `openConsoleBridge` from `@rome-os/node-core/client`. A browser cannot send the daemon's Authorization
header, so it never connects to the daemon directly. Other methods, such as
`devices.run` and `daemon.stop`, do not pass. The socket admits the
[team](design/access.md), as [access control](design/access.md) describes.

The device pages live in `@rome-os/node-ui` (`packages/rome-node-ui`), separate
from the dashboard. A host mounts `<NodeDevices />` for the overview and
`<NodeDeviceActivity />` for one device, with the WebSocket URL of a forwarding
backend, the device list, and its own routing.

## Device audit log

The activity log above belongs to the caller. A host keeps its own record of the
remote requests it handles: `rome-node connect` in `<configDir>/audit/audit.db`,
and the Rome desktop app in `~/.rome-desktop/audit/audit.db`. The two never share
a file. The folder has mode 0700 and the file 0600. The log is written with
`node:sqlite`, never uploaded, and never sent to Rome Cloud.

The host records each request before it runs, except `system.info`. The `start` record
is committed with WAL and `synchronous=FULL`, and on macOS also `fullfsync`,
before the program starts, the folder is read, or a push creates its part file.
If that commit fails, the host replies `audit_unavailable` for regular actions. The
message tells the caller where to look: `rome-node audit status` for the CLI, and
**Rome → Logs → Computer Use Logs…** for the app. `system.info` changes nothing and answers as
usual, with `audit: { state: "ok" | "unavailable", code?, message? }`, so Settings →
Devices can show why a device refuses requests. The `end` record is written after
the action and before the reply. A failed `end` stays in memory and is written
first by the next request's transaction. If that fails too, the request is refused.
For `computer.*` actions the host records the action
name, outcome, and duration. It omits arguments, input
bytes, window and AX content, and screenshot bytes. The caller activity log also
omits those arguments and payloads.

| Record | Written | Holds |
| --- | --- | --- |
| `host` | The log opens or closes, or the connection status changes | Process id, version, entry (`cli` or `desktop`), working directory, connection status, device id and name |
| `start` | Before a request runs | Request id, `from`, transport, connection generation, action, the arguments as sent, environment variable names (not values), stdin |
| `end` | After a request, before its reply | Outcome, duration, child pid, exit code, signal, error code, reply size, stdout and stderr. `fs.list` adds the path and entries. A transfer adds the direction, path, size, SHA-256, the acknowledged bytes of a pull, and the file a push replaced |
| `prune` | After retention deleted something | Why, and the newest record (`rowsThroughSeq`) and payload (`contentThroughSeq`) this prune deleted, or null when it deleted none of that kind |

The outcome is `ok`, `exit_nonzero`, `error`, or `interrupted`, which means the
connection was replaced and no reply went out. A `start` with no `end` means the
host stopped while the request ran. Each host process writes only its own `end`
records, so several processes on one folder never mislabel each other.

`from` is the sender the Gateway reported. It is recorded for information only
and decides nothing. Before storage, the host's device token is masked in every
field and payload, as in replies. stdout and stderr keep their first 32 MiB, the
most one response frame carries, with the full size and SHA-256. A pushed file
up to 10 MiB is stored. A larger one, and every pull, keeps only its size and
SHA-256. Payloads live in a `content` table written in the same transaction, and
each record carries their sizes and hashes.

The log keeps 30 days or 1 GiB, whichever limit is reached first. Over the
size, the oldest payloads go first while their records stay, then the oldest
records. Each deletion appends a `prune` record. Nothing else deletes data. A
file that cannot be read, or that a newer version wrote, makes the log
unavailable, and is never renamed, deleted, or replaced. The host tries again at
most every 5 seconds when a request arrives. To start over, move the file away.

`rome-node audit status|tail|show|search` read the CLI's log, or any other with
`--db`. `rome-node help audit` lists the options. The app's window previews the
first 256 KiB of a payload. The full stored payload of the app's log can be read
with `rome-node audit show <seq> --content stdout --db ~/.rome-desktop/audit/audit.db`
(`stdin`, `stderr`, and `file` work the same way). The desktop app shows its
log in **Rome → Logs → Computer Use Logs…**, and Settings → Devices in the
Rome it opened offers **Computer use log** in this computer's menu. That window is a
local page of the app with the device pages' layout. The Rome's page can only ask
the app to open it (`device.openAuditLog`). The log is read through channels that
answer the app's own `file:` pages, so remote pages never receive any of it.

The log does not detect tampering: it is plain text protected by file
permissions, and no copy of it exists anywhere else. It does not see what a
program did inside, or background processes that outlive a request.

## Authorization and transport

After startup and either browser enrollment flow, Rome calls `authorizeServer()`
with the current Instance Token and the same configuration as the CLI.
The parent environment and agent environment are unchanged.

The library checks local caller credentials. If credentials are missing, it
exchanges the Instance Token through Cloud and saves the returned communication
token. It does not persist the Instance Token or send it to Gateway.
The CLI invokes the same library API for `auth --server`.

Existing caller credentials for the configured Cloud origin are reused without
a network check or a new token. A different Cloud origin requires manual
configuration.
Transient failures get up to three attempts, with delays of one and five seconds.
An issued token is reused across validation retries. After retries fail, the library
returns an error. Rome logs the failure and retries on the next
startup or enrollment.

After authorization succeeds, Rome starts the caller daemon without blocking
startup or login. Without instance enrollment, Rome starts the daemon when valid
caller credentials were configured manually. A startup failure is logged and can
be retried by the next startup or enrollment, or with **Start service** in Settings.

When the server environment already supplies `ROME_INSTANCE_TOKEN`, run:

```sh
rome-node auth --server --cloud https://romeos.cc
```

When `ROME_SIGNER_SOCKET` is set, the same command writes `caller.json` with the
Cloud origin and the signer's socket path, and no token. The caller asks the signer
for a short-lived token on every Cloud call and Gateway connection, and extends the
Gateway deadline every 60 seconds while it is connected.

For manual configuration, exchange the Instance Token through Cloud and pass
the returned `deviceToken` to the CLI through stdin:

```sh
rome-node auth --cloud https://romeos.cc < /path/to/private-token-file
rome-node auth status
```

The CLI validates the communication token with Cloud and saves it in `caller.json`
inside its private configuration directory. The token has no expiration. It
contains no account or instance claims. Cloud stores its hash in the existing
device-session table. Issuing another token leaves previous tokens valid.
The CLI does not read Rome's database. Only server authorization needs an
Instance Token. Device commands use the stored communication token.
`auth status` reports whether local credentials exist and their Cloud origin.
It does not print the token or check its validity with Cloud. Preserve the CLI
configuration directory across container replacements and use the same directory
for Rome startup and agent commands.

The first device command starts a background CLI daemon. Concurrent commands use
that daemon's connection and receive independently matched responses. Listing
devices only calls Cloud. The daemon opens its Gateway connection on the first
remote action. It stays alive after an individual CLI command exits.

```sh
rome-node daemon start
rome-node daemon status
rome-node daemon stop
```

`start` is idempotent. `status` reports whether the daemon runs and its PID.
`stop` closes its Gateway connection. A subsequent device command starts it again.
A command can also restart a crashed daemon. Interrupted operations are never
replayed. Stop the daemon before replacing credentials with `auth`.
`rome-node daemon serve` runs in the foreground for diagnosis.

The daemon listens on loopback with a private local credential in `daemon.json`.
Its port is derived from the configuration directory. The OS allows one listener,
so concurrent launches cannot establish competing Gateway connections. Set
`ROME_NODE_DAEMON_PORT` consistently for the caller and daemon if the port is occupied.
The daemon owns this local interface. Rome Core exposes the devices and
the state of this service to Settings → Devices as `GET /api/devices`.

On the target computer, `connect` defaults to the `rome-computer` PKCE flow with
a temporary loopback callback listener. Over SSH or on a headless computer, run:

```sh
rome-node connect --device-code --name "Remote Linux" --cloud https://romeos.cc
```

Open the printed verification URL on another device, enter the user code, and approve access.
The complete URL includes the user code. The CLI also prints the authorization lifetime.
This mode opens neither a browser nor a callback listener and requires no SSH tunnel.
The CLI does not detect SSH automatically. `--device-code` is valid only for `connect`.
`--name` defaults to the hostname and `--cloud` defaults to `https://romeos.cc`.

The CLI polls at the interval returned by Cloud. Each `slow_down` response adds
five seconds to subsequent polling intervals.

Network failures, request timeouts, HTTP 429, and HTTP 5xx responses retry with the same device code.
These retries double the interval up to 60 seconds, without reducing a longer interval required by Cloud.
The original expiry still applies. Denial, invalid responses, and other terminal OAuth errors stop authorization.

Ctrl+C cancels authorization requests and timers. Both flows reuse valid stored
credentials and pass the resulting device session to the same Gateway host.

The CLI stores the device credential in a private user directory:

| Platform | Default directory |
| --- | --- |
| macOS and Linux | `$XDG_CONFIG_HOME/rome-node`, or `~/.config/rome-node` |
| Windows | `%LOCALAPPDATA%\RomeNode` |

`ROME_NODE_CONFIG_DIR` overrides the directory. Unix directories use mode 0700
and files use 0600. Windows directories restrict inherited access with the current
user's SID. `--cloud` selects an HTTPS Cloud origin. Plain HTTP is allowed only
for loopback development.

Gateway connections require WSS. Plain WS is allowed only for `localhost`,
`127.0.0.1`, and `[::1]`. Gateway URLs cannot contain credentials, query parameters,
or fragments. The same rules apply when reconnecting.

Startup checks the credential through `GET /v1/gateway/config`. Missing,
malformed, or confirmed-invalid credentials require browser authorization.
Network failures and temporary service errors preserve the credential and retry
with backoff. Runtime revocation stops the process. Run `connect` explicitly to
authorize a new identity. A superseded connection stops without competing to reconnect.

Gateway sends `{ id, to, payload }` and delivers `{ id, from, payload }`.
It derives `from` from the authenticated connection. Requests carry
`{ type: "request", action, args }`. Responses carry either
`{ type: "response", ok: true, result }` or
`{ type: "response", ok: false, error: { code, message } }`.
The CLI daemon accepts a response only from the selected target with the matching request ID.

A socket can stay open, and answer WebSocket pings, after the Gateway has stopped
relaying for it, for example when a newer connection of the same device took its place.
Every message to such a device gets `target_unavailable`. So a connection that has
received nothing from the Gateway for 60 seconds sends it a probe, `{ id, to:
"gateway-probe", payload: null }`. No device has that id, so the Gateway answers
`target_unavailable` on a socket it relays for and closes any other. Any message counts
as the answer. Without one within 15 seconds the client drops the socket and reconnects.

## Rome desktop

The macOS app opens a Rome from Rome Cloud and connects its computer as a device.
It runs `connectHost()` in its main process with the app's own Rome Cloud
sign-in, so the one browser approval that opens the Rome also connects the computer.
Cloud keeps that sign-in and the device as one record. Revoking the device signs
the app out, and signing out of the app disconnects the device. The app never
starts a second authorization: a rejected credential signs it out instead.

Until its Rome is ready, the main window shows the sign-in guide: one card on a
tinted window, with three steps across the top, **Sign in**, **Choose a Rome** and
**This Mac**, in the app's language. With one Rome in the account the second step
takes that Rome's name and passes by itself. Waiting and errors (the browser
approval, a Rome being set up, stopped or unreachable) show on the same card.
A later launch shows nothing for its first second and only the Rome's logo after
that, unless the Rome cannot be reached.

**This Mac** shows once on each Mac until it is finished, and again after a
Rome Cloud sign-out, so a first sign-in, an upgrade from a build without it and
another account all see it. Its switch,
**Let Rome use this Mac**, shows the device switch as it is (on after sign-in).
While it is on, **Use app windows** opens the permission guide beside System
Settings, which asks for Accessibility and Screen Recording for Rome itself.
The step also offers notifications, the microphone, and sending selected text,
which uses the same Accessibility grant. Every row can wait. **Open Rome**
continues to Rome.

In the Mac app, **Settings → Permissions** lists, in this order, notifications,
**Let Rome use this Mac**, **Keep display on**, the microphone and sending selected
text. **Let Rome use this Mac** and **Keep display on** are the same switches as in
the avatar's menu and follow the same rules. **Keep display on** shows while the
device switch is on. Computer Use grants change neither switch: while the device
switch is on and a grant is missing, a yellow **Grant access** shows beside it and
opens the guide. The page reads Computer Use from the device's permission cache. The
notifications row offers **Turn on** if Rome has yet to ask macOS for permission.
After the request it shows **On** and opens System Settings, where macOS decides
whether Rome may show notifications.

The app keeps no settings window of its own. **Settings…** (⌘,) in the app menu
opens the open Rome's Settings page. Before a Rome is open it only shows the main
window. Below it, the app menu holds the rest:

- **Updates**, with **Check for Updates…**, which says what it found. Once an update
  is downloaded it reads **Restart to Install**. The app never asks by itself: the
  open Rome's sidebar offers the update in the row where it offers its own
  (**Update Mac app to …**, after Rome's own update when both wait), and confirming
  restarts the app to install it. An update nobody installs goes in when the app
  quits. **Update Automatically** checks and downloads in the background. Off, the
  app checks only when asked.
- **Logs**, with **Computer Use Logs…**, which opens this computer's log of the
  requests it ran, and **Rome Logs**, which opens the app's log file.
- **Instances**, the account's Romes, with a check on the open one and **Stopped**
  after any that is not running. Choosing another asks first, then opens it: in
  place on the sign-in guide, else by restarting the app. Signed out, the list is
  **Sign In…**, which shows the guide.
- **Log Out…**, which asks first, then logs out of Rome Cloud and disconnects this
  computer.

A native menu cannot wait for the network, so the app reads the account's Romes
ahead: at launch, after sign-in, and each time the menu opens, for the next time it
shows.

The app holds the Rome's session too. It puts the session in its window at launch
and keeps it until the Rome stops accepting it, at the latest when it expires after
30 days. The Rome's sign-in page then asks the app, through `window.rome.account`,
for a new session, and goes back to the page the person was on. Rome Cloud's sign-in
never opens in the window, which holds no browser sign-in to Rome Cloud or its
providers. If Rome Cloud refuses the app's own sign-in, the app signs out. If the
Rome gives no session, the page offers **Try again**. In the Rome's account menu,
**Log out** is **Log Out…** above, with the same question, and **Switch account**
is not offered: another account signs in after signing out.

The connection runs while the app runs, with or without a window, and ends when
the app quits. Programs run as the user who runs the app. Before it connects,
the app adopts the PATH of the user's login shell, because an app opened from
Finder or the Dock gets only the system directories.

While the app runs signed in it is always connected to the Gateway. It disconnects
only when the user signs out, the app quits, the network is lost, or the device is
removed from the account, so the device's connected or offline state is real. When
another connection of the same device replaces it (close code 4002), the app shows
offline and connects again after a minute. The wait doubles each time that repeats, up
to 30 minutes, and starts over once a connection has held for 10 minutes. The app is
the only holder of its sign-in, so what replaced it is most likely its own earlier
handshake that the Gateway finished late. Two independent choices apply on top of the
connection, and both persist across restarts.

- **Let Rome use this Mac** (on by default), the device switch, decides whether Rome may
  run programs, read files and operate windows on this computer. Turning it off ends
  active app sessions, signals active remote command process groups, and switches the
  connection to a limited one. That connection is built without the executor, so no
  program, file or window control code is reachable from it. It answers `system.info` with
  `computerUse: false` and empty `actions` and `abilities` lists. Every other request gets the error
  `computer_use_off` as a normal reply, so a caller does not wait for a timeout.
  Binary requests get an error frame, and `system.info` leaves out `transferVersion`, so
  `rome-node cp` stops early. These refusals are not written to the audit log, because
  nothing ran. Turning the switch on or off reconnects in the other mode.
  An invalid saved value keeps the switch off. When the dashboard inside the app asks to turn it on, the Mac app opens a confirmation dialog. Choose **Turn On** to allow remote execution. Cancel keeps the current setting.
- **Notifications** follow macOS alone: System Settings → Notifications → Rome. The app
  keeps no switch of its own.

Settings → Devices in the Rome the app opened shows
a "This device" card whose menu has Connect or Disconnect, which turn the switch on and off, only inside the app.
The menu cannot remove this computer. It links to Rome Cloud, which can. The app answers the
card's requests only from the top frame of that Rome's origin. Other pages in its
window, and the Rome in a browser, cannot read or change the device.
The same Rome's sidebar shows this computer's state beside the avatar. While the rail
shows names, a few words under the name say it. While it shows icons only, a dot on the
avatar does, and no dot means the switch is off. The avatar's menu holds the **Let Rome use this Mac** switch,
and below it, while that switch is on, **Keep display on**.

**Keep display on** is off until the user turns it on, and only a click changes it. Off, the app
holds nothing, and the display and the computer sleep as macOS settings say. On, while
**Let Rome use this Mac** is on and the computer is connected, the app keeps its display from
sleeping, so Rome can operate windows while nobody is at the computer. macOS does not idle-sleep
while the display stays on. A lost connection keeps
the hold for 30 minutes, because a computer that sleeps during an outage does not
reconnect on its own. After that the app releases the hold and takes it again
once the device reconnects. Turning either switch off, signing out, Rome Cloud
revoking the device, or quitting the app releases it at once. Closing the lid or
choosing Sleep still sleeps the computer.

Rome Cloud can also send the app a notification over the same connection, as one
text message, only from the Gateway to the app:

```json
{"type":"notification","title":"Rome","body":"…","level":"active","instanceId":"…","chatId":"…"}
```

`title`, `body` and `instanceId` are required strings (title up to 200 characters, body
up to 2000, instance id up to 128). `level` is `active` or `passive`, and `chatId` is a
string up to 128 characters. Both are optional. It has no `id` or `from`, which every
relayed peer message has, so it can only come from the Gateway. A client ignores it
without an `onNotification` handler, as `rome-node` does, and ignores any message that
does not match. The app shows it as a system notification, silent unless `level` is
`active`, and skips it while its Rome window is visible and in front or while the
Notifications choice is off. Clicking it shows the window, and opens the chat if the
notification is for the Rome the app has open. The connection is up with the switch
on or off, so both get notifications. macOS only shows them from a signed app.

The app keeps its credential in its own encrypted store and never reads the CLI's
configuration directory. `rome-node connect` on the same computer is a separate
device. Each configuration directory holds one identity, so `ROME_NODE_CONFIG_DIR`
lets one computer connect to several accounts.

## iPhone

The native iOS app (`ios/`) connects the iPhone as a device. What Rome can do
with it is a list of capabilities, which core calls
[abilities](#devices-in-rome): Apple Health, Calendar and Device.
Health also reaches Rome without Live access: the app pushes it to the
personal-data store in the background ([personal-data.md](personal-data.md)), and an agent
reads it there first. It needs no server change: the app's own Rome Cloud
sign-in (a `romemob_` token and its device session) is the device identity,
exactly as for the Mac app. Gateway and Cloud already accept it, and the iPhone
shows up in `rome-node device` and Settings → Devices with `platform: "ios"`.
An iPad works the same way. Only the device word changes: its settings say iPad,
as in **Settings → Connections → This iPad**, and so do the messages an agent
reads.

The phone ports `connectHost()` and `connectGateway()`: `GET /v1/gateway/config`,
then a WSS connection with the token in the `Authorization` header, never in the
URL (WS only to loopback in a Debug build against a local Cloud). The backoff is
1 s to 60 s with jitter. Close code 4001 (revoked) and 4002 (replaced) stop it.
`invalid_device_session` from Cloud signs the app out, as any rejected credential
does. The phone speaks text envelopes only and ignores binary frames, so its
`system.info` has no `frameVersion` or `transferVersion`.

The phone's capabilities, Apple Health, Calendar and Device (`device.status`), each have
their own **Live access** switch under **Settings → Connections → This iPhone**, one per
phone, since a live request does not say which Rome sent it. Each is off until
the user connects the capability or turns it on, and is kept across launches.
The phone connects while any Live access is on, and there is no switch for the
phone as a whole. A capability's actions follow its own Live access, and fail with
`live_off` while it is off. The phone reports its connections to the Rome open on
it, as below, so Rome lists them. Each operation in the report carries its
`usage` as `description`, and an `input` schema and `examples` where the phone
declares them, so an agent runs each as an action of its own, `device:<operation>`,
with the device's id as its account and no shell. `system:read_devices` lists the devices.
Signed in with a Live access on, the phone is a device. It is online only while the app is in front: iOS suspends a background app's sockets, and Health's data is
unreadable while the phone is locked. When the app leaves the front, requests
under way finish their replies, then the connection closes. Signing out
disconnects. A device that is not connected answers `target_unavailable`.

`system.info` returns `{name, platform: "ios", actions, usage, capabilities, audit}`.
`actions` and `usage` are flat across every capability. `usage` holds each
action's argument help, which `rome-node device describe` prints. Agents read the
arguments from the `device:` action instead. `capabilities` lists each one as `{id, prefix, title,
state, personal, actions}`, where `id` is its connection id (`apple_health`,
`device`), `state` is `off`, `needs_permission` or `on`, and `personal` marks the
guardian's personal data (Health is, Device is not). The phone routes an action
by its prefix, the text before the first dot. An action whose Live access is off
fails with `live_off`, and one iOS has not given access to with `not_connected`.
Both are recorded in the audit log, and the message tells the agent that the user
must change it on the phone. Health and Device only read. Calendar
also writes, and its write operations are reported with access `write`:

- `health.stats` — aggregates over a window: `types` (or `type`), `start`, `end`
  (ISO 8601 with or without an offset, where no offset means the phone's time
  zone, or `YYYY-MM-DD` in the phone's time zone, by default today from local
  midnight to now), `interval` (`total`, `hour`, `day`, `week`, `month`, at most
  1000 buckets), `aggregate` (`sum`, `avg`, `min`, `max`, `latest`), `unit`,
  `activity`. HealthKit merges overlapping sources, as the Health app does.
  `sleep` merges stages and sources so no minute counts twice and adds minutes per
  stage. `workouts` gives `count`, `durationMinutes`, `activeEnergyKcal` and
  `distanceMeters`. HealthKit does not sum `sleep`, `mindfulSession` and `workouts`,
  so the phone reads their records one by one, over a window of at most 366 days
  per request. A longer window is `invalid_args`.
- `health.samples` — raw records of one `type`, newest first by default: `limit`
  (1 to 1000, default 100), `order`, `cursor` (the previous reply's `nextCursor`),
  `sources`, `includeMetadata`, `activity`.
- `device.status` — no arguments: `batteryLevel` (0 to 1, left out while iOS
  cannot tell), `batteryState` (`charging`, `unplugged`, `full`, `unknown`),
  `lowPowerMode`, `network` (`wifi`, `cellular`, `wired`, `none`, `other`),
  `expensive`, `constrained`, `thermalState`, `osVersion` and `appVersion`. It
  reads no Wi-Fi name, which would need location access. It needs no iOS
  permission and does not sync.
- `calendar.events`, `calendar.free_busy`, `calendar.calendars` — reads of
  every calendar on the phone, whichever account each comes from: events in a
  window (each occurrence of a repeating one on its own, with its `id` and
  `occurrence`), busy spans merged with the free time between them, and the
  calendars with whether each is writable.
- `calendar.create_event`, `calendar.update_event`, `calendar.delete_event` —
  writes, which an agent runs only when the guardian asked for the change. An
  edit or delete of a repeating event names its `occurrence`, and `future: true`
  takes in the later ones too. A create or an edit can set `alerts` (minutes
  before the start, which the phone's Calendar app shows), `repeat` (an RRULE
  with `FREQ`, `INTERVAL`, `BYDAY` for a weekly rule, and `COUNT` or `UNTIL`) and
  `availability`. `calendar.events` answers with the alerts and the rule of each
  event, and the synced events leave both out. A write answers with the event as
  saved, or as it was before the delete, and the phone then syncs the change to
  the Rome open on it. Calendar asks iOS for full access to calendars.

```sh
# From a shell. An agent calls `device:health.stats` with the same arguments.
rome-node device run <iphone> health.stats --args '{"types":["stepCount","sleep","restingHeartRate","workouts"]}'
rome-node device run <iphone> health.stats --args '{"type":"stepCount","start":"2026-11-03","end":"2026-11-09","interval":"day"}'
rome-node device run <iphone> health.samples --args '{"type":"heartRate","limit":50}'
```

Every reply carries `startISO`, `endISO` and `timeZoneIdentifier`. A metric with
no readable value is omitted, never 0. HealthKit hides whether read access was
denied, so a type the user did not allow looks like a type with no data. The
allow-list has 28 types, which `system.info` names. Any other type is
`unsupported_type`. Errors: `invalid_args`, `unsupported_type`, `health_unavailable`
(no HealthKit on this device), `health_locked` (the phone is locked),
`live_off`, `not_connected` (iOS was never asked), `unsupported_action`, `audit_unavailable`, `busy`, and `health_failed`
for anything else. The phone answers at most 4 requests at once. Another request
gets `busy` before it is recorded or Health is read, and `system.info` is always
answered.

**Settings → Connections** lists the phone's connections under **This iPhone**,
each with Not connected, On, Off or Needs sign-in, and a link to the web's
Connections page for accounts and services. Each opens its own page: what it lets
the Rome do, then either its one authorization or its switches. The
authorization is the same from Settings and from a chat's connect card, whose
link `/connections/device/<capability>` the app routes to it: what it reads, then
iOS's permission where one is needed (none for Device), then Live access on (and
for Health, Sync for the Rome open), then the report below, and the card sends
`check`. iOS is internal, so switches from builds before connections are not
carried over: Health starts not connected, and Device's Live access off.

The connection page shows **Live access** with whether Rome can reach the phone
now and the last few live reads of that capability, with all of them a tap away.
Apple Health's page adds **Sync**: its switch, **Sync with Rome**, belongs to the
Rome open now and is off by default on each Rome. It decides only the background
sync to that Rome. Turning it on or off sets the Rome's source to `active` or
`paused`. A line under the switch says how the sync stands, with Sync now at its
end, and another how new the synced data is. HealthKit hides a revoked
permission, so after three days of syncs with no new data the line says Health
access may be off and where to check it. One line of promises follows: Health
is read only, never sold or used for ads or training, and can be deleted at any
time, with a link to the privacy policy. **Sync history** lists the syncs of the
last 30 days by day, with Delete uploaded data, and the page shows what the Rome
can do with Health as three short chats. A live Health answer starts a catch-up
sync, at most every 15 minutes. Live results are never stored.

The phone reports its connections to the Rome open, if the guardian owns it, with
`PUT /api/device-connections`: at launch, on return to the front, and on any
switch or permission change. The report names the device by its rome-node
device id and lists each capability with its title, prefix, `personal`,
operations, `permission` (Health is always `unknown`, since HealthKit hides it),
`live`, and for Health the source it `feeds`, `apple_health`. The device names
the app install's personal-data origin as `originId`, and signing out reports an
empty list first. Rome keeps an ability with a denied `permission` as off and
`not_allowed`, and one that is only not `live` as `switched_off`, as
[Devices in Rome](#devices-in-rome) says. Each message the guardian sends carries the phone's device id
in `x-rome-device`, so the agent knows which device they write from and can name it.

The system sheet's text (`NSHealthShareUsageDescription`) says the same: the
Health data the user allows is kept up to date on the Rome, and the app never
changes Health data. The app asks only to read, and Release builds
hold no write permission.

The phone is a device only while the app is past its sign-in screen. If the app
shows the sign-in screen while a Cloud credential is still kept, for example after
an instance sign-in failed, the phone disconnects and answers `target_unavailable`
until the user signs in again.

The phone keeps a light audit log like the desktop's, as JSON lines in the app's
Application Support folder: each request is written before it runs (time, sender,
action, args), then its outcome, result count, the window the reply named and the
duration. It keeps 30 days and
never holds a health value. If a record cannot be written the request is refused
with `audit_unavailable`, and `system.info` still answers and reports the log's state.
A connection's live reads list the last 50 of its own in words, by day (what was
read, the window, how many, or why it failed), without ids or JSON. The log keeps
`from`, but Rome Cloud gives a Rome's caller no name the phone could look up, so
the rows do not name the Rome that asked.

Signing out, and a sign-in to Rome Cloud, empty the log, turn every switch off
again and leave every connection not connected, Sync with Rome included, so
nothing of one account carries over to the next. The Health data already on the Rome stays there until Delete uploaded data.

## Android phone

The Android app (`android/`) connects the phone the same way as the
[iPhone](#iphone): the same sign-in, Gateway connection, limits, errors, Live access
switches, audit log and report, with `platform: "android"`. Its settings say
**This phone**, or **This tablet** on a tablet. It has two capabilities, Calendar and Device.

Unlike the iPhone, it stays online in the background and with the screen locked while a Live
access is on, and a notification says so where the app may show one. It goes offline when
the last Live access is turned off, on sign-out, or when the user swipes the app out of
Recents or force stops it, and comes back when the app is opened. Rome does not keep the
phone from sleeping, so a sleeping phone may answer late, and after a drop it may be offline
until it next wakes. Replaced by another connection (4002), it waits and connects again as
the desktop does.

`device.status` answers with the iPhone's fields. Android differs in three values:

- `batteryState` can also be `not_charging`: plugged in, but held at a charge limit.
- `constrained` means that Data Saver holds back a metered network.
- `thermalState` is left out before Android 10, which does not tell it.

Calendar is not the iPhone's. It gives the Agent Android's own calendar API,
[`CalendarContract`](https://developer.android.com/reference/android/provider/CalendarContract),
with its URIs, columns and constants, and adds no meaning of its own:

- `calendar.query` is `ContentResolver.query`: `uri`, `projection`, `selection`,
  `selectionArgs`, `sortOrder`, and `limit` (200 rows by default, 1,000 at most). It answers
  with `rows`, without the columns that are null, `more` when there are others, and the
  phone's `timeZone`.
- `calendar.apply_batch` is `ContentResolver.applyBatch`: `operations`, each an `insert`,
  `update` or `delete` with its `uri`, `values`, `selection`, `selectionArgs`,
  `expectedCount` and `valueBackReferences`. All of them are done or none. It answers with
  `results`, a `uri` or a `count` for each.

A URI outside `content://com.android.calendar` is refused with `invalid_args`. What the
calendar store refuses comes back as `calendar_failed` with Android's own words. Times are
Android's milliseconds in UTC. The description of `apply_batch` tells the Agent how one
occurrence, this and later ones, and a move to another calendar are done, since Android's
reference does not. An event's `_id` belongs to one phone.

Connecting asks for Android's calendar permission. Without it the calendar stays unconnected,
and taking it away later disconnects it.

The calendar syncs with the Rome as the iPhone's does, when the app is opened or comes to the
front and after an Agent changes an event: Android has no background sync of its own yet. A synced event's `id` is its `_id` on the phone that sent it, and
`occurrence` its `begin` there, so the actions can name the same one on that phone.

## Binary frames

Gateway also relays binary WebSocket messages. One binary message is one frame,
and text envelopes are unchanged. Integers are big-endian.

| Offset | Bytes | Field | Meaning |
| --- | --- | --- | --- |
| 0 | 1 | `ver` | Frame version, `1` |
| 1 | 1 | `type` | `1` request, `2` response, `3` route error from Gateway |
| 2 | 2 | `flags` | Reserved, `0` |
| 4 | 16 | `id` | Request ID as raw UUID bytes |
| 20 | 16 | `peer` | Recipient device ID when sent, sender device ID when received |
| 36 | 4 | `metaLen` | Length of `meta` |
| 40 | `metaLen` | `meta` | UTF-8 JSON, opaque to Gateway |
| 40 + `metaLen` | rest | `body` | Raw bytes, opaque to Gateway |

Gateway rewrites `peer` to the sender's device ID. If the recipient is not
connected, Gateway returns type `3` with the same `id`, the requested `peer`, meta
`{"code":"target_unavailable"}`, and an empty body. Gateway closes a socket that
sends a malformed frame with code 1008.

Cloudflare closes a Gateway socket that receives a message over 32 MiB. That
drops every request and copy on the connection, so no client sends such a frame.
The 32 MiB limit covers the whole encoded frame, header and meta included.
`runBinary` fails with `message_too_large` before sending input that cannot fit.
If binary `exec` output cannot fit, the host discards it and replies
`output_too_large` with an empty body. The program has already run by then.

The request format decides the response format. A binary request carries meta
`{ type: "request", action, args }` and the input bytes as the body. The host
replies with a type `2` frame to the sender. Its meta is the same `ActionResponse`
as in text mode, and its body holds the output bytes. Failures have an empty body.

In binary mode, `exec` writes the request body to the program's stdin and then
closes stdin. An empty body gives the program end of file at once. The response
body is the program's raw stdout. The result is `{ exitCode, signal, stderr, truncated }`,
with no `stdout` field. stderr stays text in meta, decoded as in text mode.

The host replaces each occurrence of its communication token in stdout with the
same number of `*` bytes, so byte offsets stay valid. Text-mode output replaces
the token with `[redacted]`. `system.info` reports `frameVersion: 1` on hosts
that handle binary frames, and `transferVersion: 1` on hosts that accept
[file transfers](#file-transfer-protocol). Its `actions` list names the actions a
caller can run. `transfer.open` is internal to `rome-node cp` and is not listed, so
detect it through `transferVersion`. There is no capability handshake with Gateway.
A host version without frame support drops binary frames. The caller then reports
`unknown_outcome` after its wait limit.

## Commands and execution

Run `rome-node help` for the command overview and `rome-node help device run`
for action arguments, examples, and result handling. Each command also accepts
`--help` or `-h`. Help works offline without credentials or a running daemon.

`rome-node device` reads the authorized device list from Cloud. It does not claim
that listed devices are online. `device describe <id>` invokes `system.info`,
which returns the computer's name, platform and supported actions, and from a later
version its [abilities](#what-a-computer-lets-rome-do) with the description of each tool.

Use the selected device's `items[].id`. If the ID is missing in a later turn,
read the list again before building the command. The CLI rejects the literal
IDs `undefined` and `null` locally. Neither means the device is offline.

`device rename <id> <name>` and `device remove <id>` change the account's device
list in Cloud. They do not contact the device, so it can be offline. Cloud trims
names to 1–80 characters without control characters. Names need not be unique.
`remove` is one step. Cloud ends the device's token at once, the Gateway
disconnects the device, and the record is deleted. A removed computer must run
`connect` and be approved again.
Rome Core exposes the same operations as `PATCH /api/devices/:deviceId` with
`{ name }` and `DELETE /api/devices/:deviceId`. Both answer 204, or 404
`device_not_found`, 400 `invalid_device_name`, or 503 `unavailable`.

`device run <id> exec --args <json>` starts a program with an argument vector.
The arguments are `command`, optional `args: string[]`, and optional `cwd`.
The executor does not concatenate a shell command. Invoke a shell explicitly
for redirection, pipelines, or shell builtins.
In text mode the program gets no stdin.

With `--input <file|->` or `--output <file|->`, `device run` sends a
[binary frame](#binary-frames). The input file, or the CLI's stdin for `-`,
becomes the program's stdin. The program's stdout bytes go to the output file,
or to the CLI's stdout for `-`, which is the default. The JSON response goes to
stdout, or to stderr when the output is `-`. A failed action leaves the output
file unchanged.

Examples of action arguments for macOS and Linux:

```json
{"command":"ls","args":["-la","/workspace"]}
{"command":"cat","args":["/workspace/README.md"]}
{"command":"sh","args":["-c","printf '%s' 'Hello' > '/tmp/example.txt'"]}
```

Examples for Windows:

```json
{"command":"powershell.exe","args":["-NoProfile","-Command","Get-ChildItem -LiteralPath 'C:\\Work'"]}
{"command":"powershell.exe","args":["-NoProfile","-Command","Get-Content -Raw -LiteralPath 'C:\\Work\\README.md'"]}
{"command":"powershell.exe","args":["-NoProfile","-Command","Set-Content -LiteralPath 'C:\\Work\\example.txt' -Value 'Hello'"]}
```

`device run <id> fs.list --args '{"path":"/workspace"}'` lists one folder without
starting a program. `path` is optional: no path means the device user's home folder,
and a relative path starts there. `~` is not expanded. The result is:

```json
{"path":"/workspace","parent":"/","entries":[{"name":"src","type":"dir"}],"truncated":false}
```

`path` is the folder's real path, with symlinks resolved. `parent` is `null` at the
filesystem root. Each entry has a `type` of `dir`, `file`, `symlink`, or `other`.
A symlink is reported as `symlink` and is not followed. Folders come first, then
symlinks, files, and others, each sorted by name. A reply carries at most 1000
entries and sets `truncated` when the folder holds more. Failures use the codes
`not_found`, `not_a_directory`, `permission_denied`, and `invalid_args`. A device
on an older version answers `unsupported_action`. Check `system.info` `actions`
for `fs.list` before relying on it.

`device run <id> fs.mkdir --args '{"parent":"/workspace","name":"notes"}'` creates
one folder, `name` inside `parent`. A relative `parent` starts at the home folder,
and it must exist: nothing else is created. `name` is one path segment, with no
`/` or `\`, and not `.` or `..`. The result is `{"path":"/workspace/notes"}`, the
new folder's real path. Failures use the codes `already_exists`, `not_found`,
`not_a_directory`, `permission_denied`, and `invalid_args`. A device on an older
version answers `unsupported_action`.

A text-mode exec result has `exitCode`, `signal`, `stdout`, `stderr`, and
`truncated: { stdout: false, stderr: false }`. Text mode decodes output as UTF-8,
so it cannot carry arbitrary bytes. On Windows, output that is not valid UTF-8 is
decoded with the console code page that `chcp` reports, such as GBK on Chinese
Windows, because console programs such as `cmd` write in that code page. A code
page that Node cannot decode, such as 437, falls back to UTF-8. Output is collected in memory and
returned in full after program exit. Action messages and output use WebSocket library defaults and platform
limits. Local event observers have the send-buffer limit described above. Cloudflare limits received WebSocket messages to 32 MiB,
including the envelope. WebSocket fragmentation does not bypass this limit.
A lost response returns `unknown_outcome` because execution may have occurred.
Never automatically repeat an operation after an unknown outcome.
At most eight programs run concurrently on one executor.

## Copying files

`rome-node cp <src> <dst>` copies one regular file between this computer and a
device. Exactly one side is `<device-id>:<path>`, and the other is a local path.
A device path that is not absolute starts from the working directory of
`rome-node connect`. A destination ending in `/` or `\` receives the source file name.
An existing destination file is replaced.

```sh
rome-node cp ./video.mp4 <device-id>:/tmp/video.mp4
rome-node cp <device-id>:/tmp/video.mp4 ./video.mp4
```

To copy between two devices, run two copies through this computer. The CLI
rejects two device paths with this advice.

```sh
rome-node cp <device-a>:/data/video.mp4 ./video.mp4
rome-node cp ./video.mp4 <device-b>:/data/video.mp4
```

The CLI resolves the local path and sends `files.copy` to the caller daemon. The
daemon reads or writes the local file, and the host reads or writes the device
file. Both sides use Node `fs` streams. No program, shell, or platform-specific
command runs. The host offers no file action to callers. The daemon first checks
that `system.info` reports `transferVersion: 1`, and otherwise fails with
`unsupported_device`.

The source must be a regular file. A directory, FIFO, or device fails with
`not_a_file` and is never read.

Each copy writes to its own part file next to the destination, named
`.<name>.<uuid>.rome-part`. The receiver creates it with `O_EXCL` and mode 0600,
so it never reuses an existing file or follows a symlink. Concurrent copies to
one destination cannot mix their bytes. The rename to `<dst>` is the
only step that touches the destination. It happens only after the size and the
SHA-256 checksum match the sender's, and after the data is flushed to disk.

A replaced file keeps its permission bits. A new file gets the mode a new file
in that directory gets by default. Setuid, setgid, and sticky bits are not
carried over. On Windows, file modes are not changed.

Any failure, abort, or Ctrl+C deletes that copy's part file and leaves `<dst>`
unchanged. A copy that ends with `connection_lost` after the sender finished can
still have replaced `<dst>`. There is no resume and no automatic retry. Run a
failed copy again.

Progress goes to stderr. Success prints `{ bytes, ms, sha256 }` to stdout and
exits 0. A copy failure prints the failed `ActionResponse` to stdout and exits 1.
Argument errors print to stderr and exit 1.

### File transfer protocol

This protocol is internal to the caller daemon and the host. It travels in
[binary frames](#binary-frames), and all frames of one transfer use the frame ID
of its `transfer.open` request as the transfer ID. Meta is UTF-8 JSON, and data
travels raw in the frame body.

| Message | Frame | Meta | Body |
| --- | --- | --- | --- |
| Open | Type 1, caller to host | `{ type: "request", action: "transfer.open", args: { direction, path, size? } }` | Empty |
| Open reply | Type 2, host to caller | `ActionResponse`, with `result.size` for a pull | Empty |
| Data | Sender to receiver | `{ type: "transfer", kind: "data", offset }` | File bytes |
| Ack | Receiver to sender | `{ type: "transfer", kind: "ack", offset }` | Empty |
| End | Sender to receiver | `{ type: "transfer", kind: "end", size, sha256 }` | Empty |
| Done | Receiver to sender | `{ type: "transfer", kind: "done", size, sha256 }` | Empty |
| Abort | Either side | `{ type: "transfer", kind: "abort", code, message }` | Empty |

Frames from the caller are type 1, and frames from the host are type 2.
`direction` is `push` from caller to host or `pull` from host to caller. A push
carries the source `size`. The host refuses a directory as the push destination
and anything other than a regular file as the pull source.

Both sides check a source with `stat` before opening it. Where the platform has
`O_NONBLOCK`, the open uses it, so a path swapped for a FIFO cannot block. The
sender then checks the open descriptor and reads only a regular file.

The sender reads in 4 MiB chunks, so each data frame stays within the frame limit. An ack carries the number of bytes the receiver
has handed to the OS, which it sends only after the write completes. The sender
keeps at most 16 MiB unacknowledged and pauses reading until acks arrive. Gateway
has no backpressure, so this window bounds the memory each side buffers.

Both sides hash the data as it passes. After end, the receiver sets the part
file's mode, flushes it to disk, and closes it. It then checks the size and
checksum, renames the part file, and replies with done. So a done means
the data reached the disk.

Either side aborts after 60 seconds without a message sent or received. Connection loss
aborts every transfer on that side. A host accepts at most four concurrent
transfers and replies `busy` to more. Each transfer accepts frames only from the
peer that opened it. Host frames from an earlier connection never go out on a
replacement connection.

## Screen control on macOS

An agent in Rome calls the `device:computer.*` actions, whose descriptions say how
to use them. This section is for callers of the `rome-node` command.

The Rome Mac app registers the `computer.*` actions for window control. A
`rome-node connect` host offers no window control and answers them with
`unsupported_action`. Any caller runs them like other device actions, with
`rome-node device run`, and nobody approves a call. The
[Computer Use design](design/computer-use.md) describes sessions, capture and
access. The browser extension's `computer_use` connection serves
browser profiles separately.

1. Run `rome-node device` to find the Mac.
2. Run `rome-node device describe <id>` to check its Window Control capability. The reply's `usage` gives each `computer.*` action's arguments, and the capability's `guide` gives the workflow and how to handle refusals.
3. On a Mac with `sessionApi: 8`, call `computer.bind` with the app's `bundleId`. If you need to find an app or choose a document first, call `computer.getApps`. When several instances match, include the chosen entry's `instanceId` in the bind.
4. Keep the `session` from `apps[0]`. Include `windowId` for a single read or action. On a device that lists `computer.observe` with a `windows` parameter, omit `windowId` on refresh to read the selection. Use numbers from that window's latest tree. They expire after 15 seconds.
5. Unbind when done. The session also ends after three minutes idle, app exit or helper shutdown.

For example, discovery shows document A as window 9. Substitute the session ID from bind for `s1`. The agent requests just its tree. Clicking element 3 reports document B as window 12 alongside the updated tree for A. The agent reads B, then returns to A in the same session.

```sh
rome-node device run <id> computer.getApps
rome-node device run <id> computer.bind --args '{"bundleId":"com.example.Editor","windows":[9]}'
rome-node device run <id> computer.act --args '{"session":"s1","windowId":9,"action":"click","element":3}'
rome-node device run <id> computer.refresh --args '{"session":"s1","windowId":12,"screenshot":true}' --output window.png
rome-node device run <id> computer.refresh --args '{"session":"s1","windowId":9}'
rome-node device run <id> computer.unbind --args '{"session":"s1"}'
```

| Operation | Arguments and reply |
| --- | --- |
| `computer.getApps` | Optional `application` filters by name or bundle ID. Returns an array of apps with `appName`, `bundleId`, `instanceId` when needed and window summaries. Discovery omits sessions, selections and trees. |
| `computer.bind` | `{bundleId, instanceId?, windows?}` reserves a running instance. Multiple matches give `ambiguous_app`. A second bind gives `app_in_use`. |
| `computer.observe` | `{session, windows}` replaces the selection with up to 64 distinct IDs. It reads only the additions. Pass `[]` to clear the selection and keep the session. |
| `computer.refresh` | `{session, full?}` reads all listed windows in the selection. `{session, windowId, full?, element?, screenshot?}` reads one window. Use `full: true` for all available lines. Pass an element number to read its subtree. |
| `computer.act` | Pass `session`, `windowId` and either `action` with its fields or `steps` with 1–32 steps. The reply includes `dispatched`, `completedSteps` and `settled`. The helper waits up to five seconds for stability. |
| `computer.unbind` | `{session}` releases the reservation and returns `{apps: [], released: true}`. |

Bind, observe, refresh and act return one entry in `apps`. It holds `session`, `bundleId`, an optional `instanceId` and `windows`. Each window has `windowId`, `title`, `observed` and focus when known. For example, an act on window 9 reports a new document in window 12.

```json
{
  "windowId": 9,
  "dispatched": true,
  "completedSteps": 1,
  "settled": true,
  "apps": [{
    "session": "s1",
    "bundleId": "com.example.Editor",
    "windows": [
      {"windowId": 9, "title": "A", "observed": true, "axTree": {"type": "full", "lines": ["1 AXWindow {}"]}, "truncated": true},
      {"windowId": 12, "title": "B", "observed": false}
    ]
  }]
}
```

Bind selects all listed windows by default, up to 64. Pass `windows: [9, 12]` to select just those windows or `windows: []` for summaries alone. All three forms reserve the whole instance. A missing requested ID fails the bind. A slow or unavailable window can return `readError` instead of a tree. Retry that window with `computer.refresh`.

Suppose window 9 is selected and a click opens 12. Call `computer.observe` with `{"session":"s1","windows":[9,12]}` to read 12 and keep 9 selected. Repeating the call returns summaries. A missing or invalid array or an unavailable addition leaves the previous selection intact. With no selection, `computer.refresh` on the session returns just summaries. Use it to find a sibling after closing the target. No call starts polling or sends notifications.

`observed` records the current selection. `axTree` holds only what the helper read on this call. The `full` format lists numbered lines. Check `truncated` before assuming the tree covers the whole window. A targeted refresh and act return a tree for the target even when `observed` is false. Neither changes the selection. Both accept `screenshot: true` with `--output FILE`.

The session tracks a numeric `axTree.revision` for each selected window. Bind and newly selected windows start with a full tree. Act and refresh compare each fresh read with the previous one automatically. A summary leaves the version alone. Revisions only appear in replies.

| `axTree.type` | How to read the result |
| --- | --- |
| `full` | Replace your view with the numbered `lines`. The first complete read starts at revision 1. A forced read of the same current tree keeps its revision. |
| `diff` | Expect your revision plus one. Under `window`, `menuBar` or `popups`, `~` marks changes and `+` additions. Context lines start with two spaces so siblings line up. A new group precedes the next sibling shown or comes last. Discard IDs in `Removed element IDs: 4-6, 10`. |
| `unchanged` | The helper read the tree again. There are no lines. The revision must match yours. |

If you have revision 2 and receive `diff` at 4 or `unchanged` at 3, you missed a change. Before sending more input, call `computer.refresh` with `{"session":"s1","windowId":9,"full":true}`. Omit `windowId` to refresh the selection. Do the same after a handoff or an uncertain action. Check the result before retrying input.

Subtree reads, unselected windows and truncated reads return available lines without a revision. Even a text preview cut at 160 Unicode scalars can set `truncated`. The next complete read of that selected window returns a fresh full tree. Element numbers expire after 15 seconds.

Discovery has a time limit. A missing entry does not prove a window closed. Refresh the same window to check for late arrivals. Focus never redirects input.

An app that just launched can show a window before its content mounts. Bind reads such a window a second time after 300 milliseconds. If the first `bind` after `exec` opens an app or a URL still returns only a toolbar or empty groups, wait briefly. Then call `computer.refresh` with `full: true`.

For a field in a web page, click it and send `type_text`. Send `key_press` with `cmd+a` first to replace existing text. Use `set_value` for native desktop controls.

A SwiftUI button that rebuilds its view can return `action_outcome_unknown` even when the press landed. The error reports `completedSteps` and `failedStep`, and no later step runs. Call `computer.refresh` with `full: true` and check the state before you retry. For a fast run of such buttons, click coordinates instead.

For a single action, pass its type as `action` and its fields beside it. Single `perform` uses `name` for the accessibility action. For a batch, pass `steps` and optionally `element` to read a subtree afterward. For example, `{"session":"s1","windowId":9,"steps":[{"type":"set_value","element":2,"value":"Draft"},{"type":"key_press","key":"cmd+s"}]}` edits a field and saves the document.

Each step has a `type` and the fields for that type.

| Type | Fields |
| --- | --- |
| `click` | `element` or a point `x, y` |
| `set_value` | `element, value` |
| `type_text` | `text` |
| `key_press` | One `key` string such as `cmd+s` |
| `scroll` | `direction, pages` and either `element` or a point `x, y` |
| `drag` | Start point `x, y` and end point `toX, toY` |
| `perform` | `element, action`, using an action the tree lists for that element |

The helper targets the requested point or the center of the element's visible frame. It finds the nearest scroll area there for the requested direction. One page uses the area's visible height for vertical scrolling or its visible width for horizontal scrolling. If the hit has no such area, the helper uses the visible frame of the window or popup.

If accessibility finds no element in the bound window or its popups, or lacks hit testing, a coordinate scroll uses the verified physical window or popup frame. A point or element hit that times out gets one retry. An unsuccessful retry, a missing element hit or unreadable scroll attributes return `element_unavailable` before scrolling.

Anyone with the session ID can use or release that session. A shared connection and a window ID alone give no access. Stopping a turn leaves the session open for a later turn. Unbind the app when done.

While a session's capture runs, macOS shows its capture indicator. The capture
is only a notice to the person at the Mac. **Stop Sharing** there stops the
captures and hides the indicator. It does not stop the agent: the call running
at that moment completes as usual. Every session stays, and the next call on
any session starts its capture again, so the indicator comes back.

A refusal carries `error.kind`, a message and a specific code in `error.details.code`.

| Kind | What to do |
| --- | --- |
| `interrupted` | The helper exited or timed out during this call, and the session is gone. Bind again or continue in chat. Check which steps ran before sending more input. |
| `stale` | Call `computer.refresh` for fresh element numbers. Choose a sibling if the target closed. Bind again if the session expired. |
| `blocked` | Choose an allowed window, or ask the person to clear the obstruction named in the message. |
| `unavailable` | Follow the message about the device switch, connection, permissions, occupied app or required update. For an unknown action outcome, call `computer.refresh` before deciding what to do next. |

For `needs_system_permission`, `details.missing` lists the missing permissions
when the Mac knows them. Ask the person at the Mac to open **Settings → Permissions**
in Rome and choose **Grant access** next to **Let Rome use this Mac**. A window call never opens
anything on the Mac.

The Mac app carries the helper at `Rome.app/Contents/MacOS/rome-computer-use`
and starts it as its own child process, so macOS checks Rome's own
Accessibility and Screen Recording grants. The helper exits when the app closes
the connection, after three minutes with no session. Started by any other
program, the helper has that program's grants instead.

While the switch is on and a grant is missing, the account menu shows a yellow
warning icon beside the switch, and hovering it says Rome needs more
permissions. The switch stays as it is. The icon opens the permission guide beside
System Settings, as **Grant access** in Settings → Permissions does. Turn on **Rome** in
each pane. If Rome is missing from the list, drag it from the guide into System
Settings. If macOS offers **Quit & Reopen** after the Screen Recording grant,
**Later** is enough: the next window call starts a new helper that sees the grant.

`system.info.capabilities` reports Window Control with `id: "computer_use"`,
`prefix: "computer"`, and `personal: true`. In the Mac app it also carries
`guide`, the agent's instructions for window control, and `system.info` carries
`usage` for each `computer.*` action. Both come from
`packages/rome-node-core/src/computer-use/guide.ts`, which `rome-node help
device run` also prints. Agents in Rome read the descriptions of the
`device:computer.*` actions instead. The capability reports `not_set_up` until the
person turns Computer Use on in the app, and the app checks no grant before
that. It then reports `on` when Rome has both grants and `needs_permission`
when one is missing. It reports `off` on a Mac that cannot run the helper, such
as macOS 13 or an Intel Mac, and on a `rome-node` host.

The native helper's `access_status` can report `authorized` after macOS revokes
permission, until its watchdog observes the change.

With remote execution on, `exec` can also run local system tools. For example,
`{"command":"screencapture","args":["-x","/tmp/rome-screen.png"]}` saves a
full-screen image. Fetch it with `rome-node cp <device-id>:/tmp/rome-screen.png
./screen.png`. macOS applies the permissions of the app that started the host
when it runs these tools. In the Mac app that is Rome, so once Rome has Screen
Recording for Computer Use, such a tool records the screen without a prompt.

## Failure and shutdown

The CLI daemon waits up to 60 seconds for an action response. Timeout and connection loss
return `unknown_outcome`. The remote program may have started or completed.
A local timeout does not cancel it. Never automatically repeat an operation after
an unknown outcome. The protocol has no offline queue or automatic replay.
To stop remote execution and window control in the Mac app, turn off its device
switch. In Rome Node, turn off **Allow remote execution**.

On connection loss, revocation, supersession, or shutdown, the executor stops
the programs it started. On POSIX, it sends each program's process group
`SIGTERM`, then `SIGKILL` one second later. This includes background processes
in the group after the program exits. A descendant that starts its own group
or session escapes these signals. Each program starts in its own session, without
the host's terminal, so it cannot prompt there; closing that terminal stops it
through the same shutdown. On Windows, the executor uses `taskkill /T /F`
to stop each running program and its descendants. It finds descendants through
the running program, so a background process whose program has already exited
keeps running. A program stopped this way is recorded with an exit code instead
of a signal.
Replies from an earlier connection cannot be sent through a replacement connection.

Cloud device revocation closes the target through the existing durable Gateway
notification mechanism. A partition can delay enforcement until synchronization
finishes. Revocation cannot undo completed side effects. The caller connection
remains available for other devices.

## Deployment and verification

Instance startup and enrollment prepare the caller token through the core
library. The existing Cloud device endpoints and Gateway protocol handle communication.
Configure the npm Trusted Publishers for `@rome-os/node` and `@rome-os/node-core`
before their package releases. Building an archive does not publish it.

The main CI runs the unit suites of both packages on Linux. The
[package workflow](../.github/workflows/rome-node.yml) packs both packages, installs
the archives with npm, and starts a daemon from the installed core package. CI does
not run on macOS or Windows, so behavior specific to those platforms is unverified.
Browser authorization and two-computer acceptance also require real environments.
Platform simulations and type checks do not establish those results.

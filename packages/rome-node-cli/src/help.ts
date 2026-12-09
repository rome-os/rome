const overview = `Rome Node — run programs on authorized remote computers.

Usage:
  rome-node help [command ...]
  rome-node <command> --help

Commands:
  connect          Keep this computer online as a remote executor.
  execution [on|off]  Show or change whether this computer accepts remote actions.
  computer-use setup  Open the macOS permission guide for Rome Computer Use.
  web              Run the local Web UI to manage connection and audit logs.
  auth             Configure caller authorization through stdin or server mode.
  auth status      Report local caller configuration without revealing the token.
  device           List authorized devices (they may be offline).
  device describe  Query a device's platform and supported actions.
  device run       Execute an action on a device.
  device rename    Rename a device in the account.
  device remove    Remove a device from the account.
  cp               Copy a file to or from a device.
  watch            Stream caller connection snapshots and changes as JSON lines.
  daemon           Manage the caller's background connection.
  audit            Read this computer's local log of the remote requests it ran.

Agent workflow:
  1. Run rome-node device and choose a device ID from items.
  2. Run rome-node device describe <device-id> to check its platform and actions.
  3. Run rome-node help device run for argument formats and result handling.

Device commands require caller auth and start the daemon automatically.
Help works offline without credentials and does not start the daemon.
Use -h or --help on any command. No arguments also prints this overview.
Set ROME_NODE_CONFIG_DIR to use a separate configuration directory.
`;

const windowCommands = `Window actions run only from a Rome instance. Choose a Mac with Window Control.
  computer.windows   List windows. Optional {application}. Ownership is free, mine or other.
  computer.bind      Open a session with {window}. Returns {session, window}.
  computer.observe   Read {session, element?, screenshot?}. Each tree line has an element number.
  computer.act       Send {session, steps, observe?}. Run 1–32 steps in order.
                     Set observe to true to wait for the window to settle and read it.
                     Steps have a type: click, set_value, type_text, key_press,
                     scroll, drag or perform. Use device describe for their fields.
                     Use perform only for an action listed on the observed element.
  computer.unbind    Release {session} when done. Sessions also end after 3 minutes idle.

  Core supplies the chat through ROME_CHAT_ID. Use this chat's session. Stopping a turn does
  not end its sessions, so a later turn of this chat can reuse the session ID. Unbind when done.
  For a screenshot, set screenshot to true in observe and pass --output FILE for the PNG
  (at most 1568 pixels on its longest edge).
  Follow the refusal message. details.code gives the specific reason.
    interrupted   A capture ended, or the helper exited or timed out, during this call.
                  After capture_ended, such as Stop Sharing, the session stays and its
                  next call shares again. After another code, the session is gone.
                  Decide whether to call again, bind again or go on another way.
    stale         Observe again for a current element or bind the window again.
    blocked       Choose an allowed window or ask the person to clear the obstruction.
    unavailable   Check the device or permissions named in the message.
  For needs_system_permission, details.missing names the grants to request.
  After action_outcome_unknown, observe before deciding whether to send more input.

`;
const windowExample = `  rome-node device run <device-id> computer.bind --args '{"window":9}'
  rome-node device run <device-id> computer.observe --args '{"session":"s1","screenshot":true}' --output window.png
  rome-node device run <device-id> computer.act --args '{"session":"s1","steps":[{"type":"key_press","key":"cmd+s"}],"observe":true}'
  rome-node device run <device-id> computer.unbind --args '{"session":"s1"}'
`;

const commandTopics = (instance: boolean): Record<string, string> => ({
  "computer-use setup": `Usage: rome-node computer-use setup [--pane accessibility|screen-recording|all] [--locale <tag>]

Open the Rome Computer Use permission guide on this Mac.
The guide opens System Settings and shows how to grant Accessibility and
Screen Recording to Rome Computer Use. By default it starts at the first
missing permission and uses the system language.
`,
  watch: `Usage: rome-node watch

Subscribe to caller connection state as newline-delimited JSON.
Starts the daemon if needed, but does not open its Gateway connection.
Each connected event includes {transport:"connected",daemon:{pid,protocolVersion,connection}}.
Local disconnection emits {transport:"disconnected",daemon:null,reason:"connection_lost"}.
The daemon connection and its Gateway connection are separate states.

Reconnection restores the subscription and emits a fresh snapshot, not missed history.
A watcher does not restart an explicitly stopped daemon. Another command can start it.
Ctrl+C exits the watcher without stopping the daemon or remote operations.
These events do not indicate whether individual remote devices are online.
`,
  execution: `Usage: rome-node execution [on|off]

Show the current device switch for this computer. An unreadable config reports why execution is off.
Use off to stop remote execution or on to allow it. The change applies to running hosts.
`,
  connect: `Usage: rome-node connect [--device-code] [--cloud <origin>] [--name <name>]

Run this on the computer that will execute programs.
Open the printed browser URL and approve access when authorization is needed.
By default, the browser returns to a loopback listener on this computer.
Use --device-code over SSH or on a headless computer to approve from another device.
This mode prints a URL and user code without opening a browser or callback listener.
Stored credentials are reused in either mode. SSH is not detected automatically.
If <config dir>/web-config.json has executionEnabled set to false, connect honors it
and runs in limited mode (refusing remote actions with computer_use_off).
The process stays in the foreground. Ctrl+C disconnects and preserves authorization.
On a terminal it shows the connection, request counts, and the latest requests. Otherwise
it prints plain status lines to stderr, as a service or a redirect needs.
Programs run as the OS user who starts connect. Every request is recorded in the
local audit log first (rome-node help audit); if it cannot be, the request is refused.

Options:
  --cloud <origin>  Cloud origin (default: https://romeos.cc).
  --name <name>     Name for browser authorization (default: computer hostname).
  --device-code     Authorize from another device without a callback or SSH tunnel.

Example:
  rome-node connect --name "My computer"
  rome-node connect --device-code --name "Remote Linux" --cloud https://romeos.cc
`,
  web: `Usage: rome-node web [--host <addr>] [--port <port>] [--cloud <origin>] [--name <name>] [--assets-dir <dir>]

Start a lightweight Web UI to manage this computer's Rome Cloud device authorization,
connection state, remote execution toggle, and local audit health.
Built for container and headless deployments where a browser is easier than CLI logs.

When bound to a loopback address (default: 127.0.0.1), local loopback access is
passwordless until you set a custom password inside the Web UI (persisted as an scrypt
hash in <config dir>/web-auth.json) or via ROME_NODE_UI_PASSWORD.
When bound to a non-loopback address (such as --host 0.0.0.0 in Docker) with no
password configured, open the Web UI within 10 minutes of startup to set the first
password. If the window expires, restart the server to reopen it or set
ROME_NODE_UI_PASSWORD and restart.

First-run setup accepts localhost, .localhost names, and IP addresses by default
to block DNS rebinding. For a custom domain behind a reverse proxy, list the domain
in ROME_NODE_UI_SETUP_HOSTS.

Web UI static assets are prebuilt in the official Docker image (ghcr.io/rome-os/rome-node)
and available in a monorepo checkout after building @rome-os/node-web. The standalone
@rome-os/node npm package does not bundle frontend assets; pass --assets-dir to serve
a built asset directory from npm.

Options:
  --host <addr>       Listen address (default: ROME_NODE_WEB_HOST or 127.0.0.1).
  --port <port>       Listen port (default: ROME_NODE_WEB_PORT or 4310).
  --cloud <origin>    Default Cloud origin (default: ROME_NODE_CLOUD_URL or https://romeos.cc).
  --name <name>       Default device name (default: ROME_NODE_NAME or computer hostname).
  --assets-dir <dir>  Path to built Web UI static files (or ROME_NODE_WEB_ASSETS_DIR).

Environment:
  ROME_NODE_CONFIG_DIR      Configuration directory for credentials, web settings, and audit log.
  ROME_NODE_UI_PASSWORD     Optional password for the Web UI (overrides any UI-managed password
                            and skips first-run browser setup).
  ROME_NODE_UI_SETUP_HOSTS  Comma-separated custom hostnames allowed during first-run setup.
  ROME_NODE_WEB_ASSETS_DIR  Directory containing the built Web UI assets.

Example:
  rome-node web
  rome-node web --host 0.0.0.0 --port 4310
`,
  auth: `Usage:
  rome-node auth [--cloud <origin>] < token-file
  rome-node auth --server [--cloud <origin>]

Read an issued communication token (romedev_...) from stdin, validate it with
Cloud, and save it privately for device commands.
Stop a running caller daemon before changing credentials.

With --server, configure the instance caller. Use ROME_SIGNER_SOCKET when set.
Otherwise, use ROME_INSTANCE_TOKEN to obtain a communication token from Cloud.
An instance credential for this origin can be reused. For an older token file,
Cloud checks that the instance and the saved credential have the same owner.
Transient Cloud failures get up to three attempts with delays of one and five seconds.
An issued token is reused across validation retries. Existing credentials for
another Cloud origin are preserved and require manual configuration.

Options:
  --cloud <origin>  Cloud origin (default: https://romeos.cc).
  --server          Authorize using ROME_INSTANCE_TOKEN from the environment.

Example:
  rome-node daemon stop
  rome-node auth --cloud https://romeos.cc < /path/to/private-token-file
  rome-node auth --server --cloud https://romeos.cc

Output: {"configured":true}
Pass communication tokens through stdin. Never put tokens in command arguments or print them.
`,
  "auth status": `Usage: rome-node auth status

Report local caller configuration without contacting Cloud or starting the daemon.
Output: {"configured":true,"cloudUrl":"https://romeos.cc"} or {"configured":false}.
This checks the local credential format, not its validity at Cloud.
The token is never printed.
`,
  device: `Usage:
  rome-node device
  rome-node device describe <device-id>
  rome-node device run <device-id> <action> [--args <json>] [--input <file|->] [--output <file|->]
  rome-node device rename <device-id> <name>
  rome-node device remove <device-id>

With no subcommand, list authorized devices as {"items":[...]}.
Use an item's id for subsequent commands. Listed devices may be offline.
describe queries the target's current platform and actions through Gateway.
run invokes one of those actions. The caller daemon starts automatically.
rename and remove change the account's device list in Rome Cloud.

Examples:
  rome-node device
  rome-node device describe <device-id>
  rome-node help device run
`,
  "device describe": `Usage: rome-node device describe <device-id>

Invoke system.info on an online target. Use an ID from rome-node device.
The result includes name, platform, and actions. Platform-specific commands and
paths must match the target computer, which may differ from the caller.

Example result:
  {"type":"response","ok":true,"result":{"name":"My computer","platform":"macos","actions":["system.info","exec","fs.list","fs.mkdir"]}}

Failures return {"type":"response","ok":false,"error":{"code":"...","message":"..."}}.
The local exit status is 0 on success or 1 on failure.
`,
  "device rename": `Usage: rome-node device rename <device-id> <name>

Rename a device in the account. Use an ID from rome-node device. The device can
be offline. Rome Cloud trims the name and accepts 1 to 80 characters without
control characters. Names need not be unique; routing uses the ID.

Example:
  rome-node device rename <device-id> "Build server"

Prints {"type":"response","ok":true,"result":{}} on success. Failures print
{"type":"response","ok":false,"error":{"code":"...","message":"..."}} with code
device_not_found, invalid_device_name, invalid_device_session, or cloud_unavailable.
The local exit status is 0 on success or 1 on failure.
`,
  "device remove": `Usage: rome-node device remove <device-id>

Remove a device from the account. Use an ID from rome-node device. The device
can be offline. A connected device is disconnected and must run rome-node
connect and be approved again to come back.

Prints {"type":"response","ok":true,"result":{}} on success. Failures print
{"type":"response","ok":false,"error":{"code":"...","message":"..."}} with code
device_not_found, invalid_device_session, or cloud_unavailable.
The local exit status is 0 on success or 1 on failure.
`,
  "device run": `Usage:
  rome-node device run <device-id> <action> [--args <json>]
  rome-node device run <device-id> <action> [--args <json>] [--input <file|->] [--output <file|->]

Use an ID from rome-node device. Run device describe first to discover actions.
--args is a JSON object for the action (default: {}).

Computer actions:
  system.info  No arguments. Returns name, platform, and actions.
  exec         Run a program on the target computer.
  fs.list      List one folder. Read-only. Older targets return unsupported_action.
  fs.mkdir     Create one folder. Older targets return unsupported_action.

${instance ? windowCommands : ""}exec arguments:
  command      Required nonempty executable name or path.
  args         Optional array of string arguments (default: []).
  cwd          Optional working directory on the target (default: executor cwd).

fs.list arguments:
  path         Optional folder (default: the target user's home). Relative paths
               start at home. ~ is not expanded.
  Result: {path, parent, entries: [{name, type}], truncated}. path is the real
  path; parent is null at the root; type is dir, file, symlink, or other.
  At most 1000 entries, folders first.

fs.mkdir arguments:
  parent       Required folder the new one goes in. Relative paths start at home.
  name         Required folder name: one segment, no / or \\, not . or ..
  Result: {path}, the new folder's real path. The parent must exist. A name
  already taken returns already_exists.

Programs receive no stdin unless --input is given. No shell is added automatically.
Invoke a shell explicitly for pipelines, redirection, or shell builtins.
Examples below use POSIX caller-shell quoting:
  rome-node device run <device-id> system.info
  rome-node device run <device-id> fs.list --args '{"path":"/workspace"}'
  rome-node device run <device-id> exec --args '{"command":"git","args":["status"],"cwd":"/workspace"}'
  rome-node device run <device-id> exec --args '{"command":"cat","args":["/workspace/README.md"]}'
  rome-node device run <device-id> exec --args '{"command":"sh","args":["-c","ls /workspace | head"]}'
${instance ? windowExample : ""}  rome-node device run <device-id> exec --args '{"command":"powershell.exe","args":["-NoProfile","-Command","Get-ChildItem -LiteralPath C:/Work"]}'

Output:
  Success: {"type":"response","ok":true,"result":{...}}
  Failure: {"type":"response","ok":false,"error":{"code":"...","message":"..."}}
  exec result: {exitCode, signal, stdout, stderr, truncated: {stdout, stderr}}

Check exec's exitCode even when ok is true. The local exit status is 1 for
action failures, nonzero remote exit codes, or signal termination, otherwise 0.
Local setup and argument errors print diagnostics to stderr and exit 1.
Output is collected in memory and returned in full after program exit.
In text mode, the CLI does not truncate output or impose message or send-buffer
size limits. Transport limits still apply. Connection loss returns unknown_outcome.

Raw bytes (--input or --output):
  The request travels as a binary frame. Bytes are never JSON or base64 encoded.
  --input <file|->   Send the file, or this command's stdin, as the program's stdin.
                     The program then reads end of file. Without --input, stdin is empty.
  --output <file|->  Write the program's stdout bytes to the file, or to stdout (default: -).
                     The file is written only when ok is true.
  The JSON response goes to stdout, or to stderr when the output is -.
  exec result: {exitCode, signal, stderr, truncated}. stdout is the raw output.
  Secrets in stdout are replaced by the same number of * bytes.
  Each request and each response is one frame of at most 32 MiB. Larger input
  fails with message_too_large before anything is sent. Larger output fails with
  output_too_large after the program ran. Use rome-node cp for large files.
  A target without binary frame support (no frameVersion in system.info) drops
  the request, and the caller reports unknown_outcome after 60 seconds.
  device run does not check frameVersion. rome-node cp checks transferVersion
  first and fails at once with unsupported_device.
  Example:
    rome-node device run <device-id> exec --args '{"command":"gzip","args":["-c"]}' --input data.bin --output data.bin.gz

The caller waits up to 60 seconds for a response. unknown_outcome means execution
may have started or completed. A local timeout does not cancel the remote program.
Never automatically retry an unknown outcome. Requests are never replayed.
`,
  cp: `Usage: rome-node cp <src> <dst>

Copy one regular file between this computer and a device. Exactly one side is
<device-id>:<path>, and the other is a local path. A device path that is not
absolute starts from the working directory of rome-node connect on that device.
A destination ending in / or \\ receives the source file name.

  rome-node cp ./video.mp4 <device-id>:/tmp/video.mp4
  rome-node cp <device-id>:/tmp/video.mp4 ./video.mp4
  rome-node cp ./video.mp4 '<device-id>:C:/Users/me/'

To copy between two devices, copy in two steps through this computer:
  rome-node cp <device-a>:/data/video.mp4 ./video.mp4
  rome-node cp ./video.mp4 <device-b>:/data/video.mp4

The caller daemon reads or writes the local file, and rome-node connect reads
or writes the device file. Programs and shells are not involved. The source
must be a regular file. FIFOs, devices, and directories fail with not_a_file.

Each copy writes its own .<name>.<uuid>.rome-part next to <dst>, created with
mode 0600. It replaces <dst> only after the size and SHA-256 checksum match the
source and the data is flushed to disk. A replaced file keeps its permission
bits, and a new file gets the directory's default mode.

A failed or interrupted copy (including Ctrl+C) leaves <dst> unchanged and
deletes its part file. There is no resume or automatic retry. Run the copy
again. A copy aborts after 60 seconds without progress. The device must run a
rome-node version that reports transferVersion in system.info.

Output:
  Progress (bytes, percent, throughput) goes to stderr.
  Success prints {"bytes":...,"ms":...,"sha256":"..."} to stdout and exits 0.
  A copy failure prints {"type":"response","ok":false,"error":{...}} to stdout
  and exits 1. Argument errors print to stderr and exit 1.
`,
  audit: `Usage:
  rome-node audit status [--json]
  rome-node audit tail [-n 20] [-f] [--json]
  rome-node audit show <seq> [--content stdin|stdout|stderr|file] [--json]
  rome-node audit search [--since <time>] [--until <time>] [--action <name>]
                         [--outcome ok|exit_nonzero|error|interrupted|no_end] [--text <s>] [--json]

While rome-node connect runs, it records every remote request in a local,
append-only log before running it: argv, cwd, environment
variable names (not values), stdin, stdout and stderr (first 32 MiB each, with
the full size and SHA-256), exit code, duration, and pushed files up to 10 MiB.
system.info is not recorded. If the log cannot be written, connect refuses every
request except system.info, which reports why. The log is kept for 30 days or
1 GiB, whichever comes first, and never leaves this computer.

  status  Path, state and reason, size, record counts, oldest and newest record.
  tail    The latest records, one per line. -f follows new records each second.
  show    One request, start and end together. --content writes raw bytes to stdout.
  search  Filter by time, action, outcome, or a substring such as a request ID.

from is the sender the Gateway reported. It is shown for information only.
Every command opens the log read-only. --db <path> reads another log, for
example the Rome app's: --db ~/.rome-desktop/audit/audit.db
Default: <config dir>/audit/audit.db (see ROME_NODE_CONFIG_DIR).
`,
  daemon: `Usage: rome-node daemon [start|status|stop|serve]

  start   Start the background caller daemon if needed (default).
  status  Report {"running":true,"pid":...} or {"running":false} without starting it.
  stop    Close the daemon and its Gateway connection. Print {"running":false}.
  serve   Run the daemon in the foreground for diagnosis. Ctrl+C stops it.

Device commands start the daemon automatically and share its connection.
start and serve require caller auth. A later device command restarts a stopped
or crashed daemon. Interrupted operations are never replayed.
Stop the daemon before changing credentials with rome-node auth.

Environment:
  ROME_NODE_CONFIG_DIR   Configuration directory shared by caller and daemon.
  ROME_NODE_DAEMON_PORT  Override the derived loopback port (1024-65535).
                        Use the same value for caller and daemon.
`,
});

export function commandHelp(
  positionals: string[],
  explicitTopic: boolean,
  instance: boolean,
): string {
  const commands = commandTopics(instance);
  if (positionals.length === 0) return overview;
  const topic = positionals.join(" ");
  if (topic === "execution on" || topic === "execution off") return commands.execution;
  if (topic === "computer-use") return commands["computer-use setup"];
  if (Object.hasOwn(commands, topic)) return commands[topic];
  if (
    positionals[0] === "daemon" &&
    positionals.length === 2 &&
    ["start", "status", "stop", "serve"].includes(positionals[1])
  )
    return commands.daemon;
  if (positionals[0] === "audit" && positionals.length === 2) return commands.audit;
  if (!explicitTopic) {
    const command = positionals.slice(0, 2).join(" ");
    if (Object.hasOwn(commands, command)) return commands[command];
  }
  throw new Error(`Unknown help topic: ${topic}. Run rome-node help.`);
}

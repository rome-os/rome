/**
 * Chromium switches that let whoever launches the app reach into it or read
 * what it sends. The IPC handlers trust a page by its HTTPS origin, so
 * anything that defeats certificate checks or records TLS secrets counts.
 */
export const REFUSED_SWITCHES = [
  // A debugging endpoint into the renderers.
  "remote-debugging-port",
  "remote-debugging-pipe",
  // A replaced or wrapped child process receives the main process's IPC channel.
  "browser-subprocess-path",
  "renderer-cmd-prefix",
  "utility-cmd-prefix",
  "gpu-launcher",
  // With certificate errors ignored, a host-resolver or proxy switch serves
  // any page at the dashboard origin.
  "ignore-certificate-errors",
  "ignore-certificate-errors-spki-list",
  // TLS session keys and network logs expose sign-in traffic.
  "ssl-key-log-file",
  "log-net-log",
];

/** Environment variables Chromium reads the same way, such as a TLS key log path. */
export const REFUSED_ENV = ["SSLKEYLOGFILE"];

/**
 * The refused switches (`--name`) and environment variables a packaged build
 * was launched with, or an empty list. `hasSwitch` reads the command line
 * Chromium parsed, which accepts the `-` and `--` prefixes alike. Development
 * builds keep every switch and variable.
 */
export function refusedLaunchSwitches(
  isPackaged: boolean,
  hasSwitch: (name: string) => boolean,
  env: Record<string, string | undefined> = {},
): string[] {
  if (!isPackaged) return [];
  return [
    ...REFUSED_SWITCHES.filter((name) => hasSwitch(name)).map((name) => `--${name}`),
    ...REFUSED_ENV.filter((name) => env[name] !== undefined),
  ];
}

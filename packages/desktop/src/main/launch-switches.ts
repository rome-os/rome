/**
 * Chromium switches that let whoever launches the app reach into it: the
 * first two open a debugging endpoint into its renderers, the rest replace or
 * wrap the child processes that receive the main process's IPC channel.
 */
export const REFUSED_SWITCHES = [
  "remote-debugging-port",
  "remote-debugging-pipe",
  "browser-subprocess-path",
  "renderer-cmd-prefix",
  "utility-cmd-prefix",
  "gpu-launcher",
];

/**
 * The refused switches a packaged build was launched with, or an empty list.
 * `hasSwitch` reads the command line Chromium parsed, which accepts the
 * `-` and `--` prefixes alike. Development builds keep every switch.
 */
export function refusedLaunchSwitches(
  isPackaged: boolean,
  hasSwitch: (name: string) => boolean,
): string[] {
  return isPackaged ? REFUSED_SWITCHES.filter((name) => hasSwitch(name)) : [];
}

/** Chromium switches that open a debugging endpoint into the app's renderers. */
export const REMOTE_DEBUGGING_SWITCHES = ["remote-debugging-port", "remote-debugging-pipe"];

/**
 * True when a packaged build was launched with a remote debugging switch.
 * `hasSwitch` reads the command line Chromium parsed, which accepts the
 * `-` and `--` prefixes alike. Development builds keep the switches.
 */
export function refusesRemoteDebugging(
  isPackaged: boolean,
  hasSwitch: (name: string) => boolean,
): boolean {
  return isPackaged && REMOTE_DEBUGGING_SWITCHES.some((name) => hasSwitch(name));
}

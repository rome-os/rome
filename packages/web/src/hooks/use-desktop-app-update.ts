import { useEffect, useState } from "react";
import { desktopAppUpdate } from "@/lib/electron-shell";

/**
 * The Mac app's downloaded update, when the dashboard runs inside an app that
 * has one waiting: its version, and the restart that installs it. Null in a
 * browser, in an older app, and while nothing is downloaded.
 */
export function useDesktopAppUpdate(): { version: string; install(): Promise<void> } | null {
  const [bridge] = useState(desktopAppUpdate);
  const [version, setVersion] = useState<string | null>(null);

  useEffect(() => {
    if (!bridge) return;
    // A version the app pushes is newer than the answer to an earlier read.
    let pushed = false;
    const off = bridge.onChange((next) => {
      pushed = true;
      setVersion(next);
    });
    bridge
      .get()
      .then((current) => {
        if (!pushed) setVersion(current);
      })
      .catch(() => undefined);
    return off;
  }, [bridge]);

  if (!bridge || !version) return null;
  return { version, install: () => bridge.install() };
}

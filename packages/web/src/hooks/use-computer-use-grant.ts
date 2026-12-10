import { useEffect, useState } from "react";
import { desktopMacPermissions, type MacPermissions } from "@/lib/electron-shell";

/**
 * Whether Computer Use on this Mac waits for the person to grant the app Accessibility and
 * Screen Recording, and the way to start that: the app's permission guide. Null outside the
 * Mac app.
 */
export function useComputerUseGrant(): { needsGrant: boolean; grant: () => void } | null {
  const [bridge] = useState(desktopMacPermissions);
  const [permissions, setPermissions] = useState<MacPermissions>();

  useEffect(() => {
    if (!bridge) return;
    let live = true;
    const off = bridge.onChange((next) => {
      if (live) setPermissions(next);
    });
    bridge.getAll().then(
      (next) => {
        if (live) setPermissions((current) => current ?? next);
      },
      () => {},
    );
    return () => {
      live = false;
      off();
    };
  }, [bridge]);

  if (!bridge) return null;
  const state = permissions?.computerUse;
  const needsGrant =
    permissions?.computerUseAvailable !== false &&
    permissions?.computerUseDeviceEnabled === true &&
    (state === "off" || state === "denied" || state === "waiting");
  return {
    needsGrant,
    grant: () => {
      void bridge.request("computerUse").catch(() => {});
    },
  };
}

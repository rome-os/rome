import type { NodeThisDevice } from "@rome-os/node-ui";
import { useEffect, useState } from "react";
import { desktopDevice, type DesktopDeviceStatus } from "@/lib/electron-shell";

/** This computer as the dashboard shows it, with the Mac app's Keep display on choice. */
export type ThisDevice = NodeThisDevice & {
  /** Absent in an app that has no such choice. */
  keepDisplayOn?: boolean;
  onKeepDisplayOnChange?(on: boolean): void;
};

/**
 * The Mac app's computer and its switch, when the dashboard runs inside the app. Null in a
 * browser or while the app is signed out, because the app answers only the Rome it opened from
 * Rome Cloud. Undefined inside the app until it answers, which a page that
 * places this computer first waits for.
 *
 * `onChange` runs after the app applied a change, so the host can read the devices again.
 */
export function useThisDevice(onChange?: () => void): ThisDevice | null | undefined {
  const [bridge] = useState(desktopDevice);
  const [status, setStatus] = useState<DesktopDeviceStatus | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!bridge) return;
    let live = true;
    bridge
      .get()
      .then((current) => {
        if (live) setStatus(current);
      })
      // An app that refuses this page has no computer to offer it.
      .catch(() => {
        if (live) setStatus({ state: "off" });
      });
    const unsubscribe = bridge.onStatus(setStatus);
    return () => {
      live = false;
      unsubscribe();
    };
  }, [bridge]);

  if (!bridge) return null;
  if (!status) return undefined;
  if (status.state === "off") return null;
  const setKeepDisplayOn = bridge.setKeepDisplayOn?.bind(bridge);
  return {
    id: status.deviceId,
    name: status.name,
    platform: "macos",
    state: status.state,
    connection: status.connection,
    computerUse: status.computerUse,
    busy,
    removeUrl: `${import.meta.env.ROME_CLOUD_ORIGIN}/dashboard/settings`,
    // The app opens its own window; the log never reaches this page.
    openAuditLog: bridge.openAuditLog
      ? () => void bridge.openAuditLog?.().catch(() => undefined)
      : undefined,
    onEnabledChange(enabled) {
      setBusy(true);
      bridge
        .setEnabled(enabled)
        .then((next) => {
          setStatus(next);
          onChange?.();
        })
        .catch(() => undefined)
        .finally(() => setBusy(false));
    },
    ...(setKeepDisplayOn && typeof status.keepDisplayOn === "boolean"
      ? {
          keepDisplayOn: status.keepDisplayOn,
          onKeepDisplayOnChange(on: boolean) {
            setBusy(true);
            setKeepDisplayOn(on)
              .then(setStatus)
              .catch(() => undefined)
              .finally(() => setBusy(false));
          },
        }
      : {}),
  };
}

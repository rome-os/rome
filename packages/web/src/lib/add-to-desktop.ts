import type { TFunction } from "i18next";
import { useEffect, useSyncExternalStore } from "react";
import { toast } from "sonner";
import {
  type DesktopAppsBridge,
  type DesktopShareShortcutState,
  desktopShareShortcutState,
} from "@/lib/electron-shell";

/**
 * Puts a Rome app on this Mac's Desktop through the Mac app, and says how it
 * went. Every menu that offers "Add to Desktop" uses this.
 */
export function addAppToDesktop(
  desktop: DesktopAppsBridge,
  app: { id: string; displayName: string },
  t: TFunction<"apps">,
): void {
  desktop.addToDesktop(app.id).then(
    () => toast.success(t("installed.addedToDesktop", { name: app.displayName })),
    () => toast.error(t("installed.addToDesktopFailed", { name: app.displayName })),
  );
}

/**
 * Makes the Mac app's share shortcut open a Rome app, and says how to use it.
 * Only apps that take shared text (`acceptsSharedText`) offer this.
 */
export function assignShareShortcut(
  assign: (appId: string) => Promise<{ shortcut: string }>,
  app: { id: string; displayName: string },
  t: TFunction<"apps">,
): void {
  assign(app.id).then(
    ({ shortcut }) => {
      void readShareShortcutApp();
      toast.success(t("installed.shareShortcutReady", { name: app.displayName, shortcut }));
    },
    (err: unknown) =>
      toast.error(t("installed.shareShortcutFailed", { name: app.displayName }), {
        description: ipcErrorReason(err),
      }),
  );
}

/** Turns the Mac app's share shortcut off. Offered by the app it opens. */
export function stopShareShortcut(
  state: DesktopShareShortcutState,
  app: { displayName: string },
  t: TFunction<"apps">,
): void {
  state.stop().then(
    () => void readShareShortcutApp(),
    (err: unknown) =>
      toast.error(t("installed.stopShareShortcutFailed", { name: app.displayName }), {
        description: ipcErrorReason(err),
      }),
  );
}

// The app the share shortcut opens, read from the Mac app. The key changes
// only from this Rome's app menus, which read it again after each change, or
// when its app goes away, which a later read catches.
let shareShortcutApp: string | null = null;
const shareShortcutListeners = new Set<() => void>();

async function readShareShortcutApp(): Promise<void> {
  const state = desktopShareShortcutState();
  if (!state) return;
  const next = await state.app().catch(() => null);
  if (next === shareShortcutApp) return;
  shareShortcutApp = next;
  for (const listener of shareShortcutListeners) listener();
}

/** The id of this Rome's app the Mac app's share shortcut opens, or null. Read again on each mount. */
export function useShareShortcutApp(): string | null {
  useEffect(() => {
    void readShareShortcutApp();
  }, []);
  return useSyncExternalStore(
    (listener) => {
      shareShortcutListeners.add(listener);
      return () => shareShortcutListeners.delete(listener);
    },
    () => shareShortcutApp,
    () => null,
  );
}

// Electron wraps a main-process error as "Error invoking remote method
// '<channel>': Error: <reason>"; the reason is what the user can act on, such
// as the key being taken by another app.
function ipcErrorReason(err: unknown): string | undefined {
  if (!(err instanceof Error)) return undefined;
  return err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
}

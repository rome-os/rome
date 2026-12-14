import type { MessageBoxOptions } from "electron";
import type { CloudInstance } from "@rome-os/libs/native-auth";
import type { DesktopLocale } from "./locale";
import { createLogger } from "./logger";
import { trayMessages } from "./tray-i18n";
import type { UpdateStatus } from "./updater";

const log = createLogger("rome-menu");

type Rome = Pick<CloudInstance, "id" | "name" | "origin" | "status">;

/** What the Rome menu shows. */
export interface RomeMenuView {
  signedIn: boolean;
  /** The Rome the app opens, or null while none is chosen. */
  current: { id: string; name: string } | null;
  /** The account's Romes as last read, or null before the first read. */
  romes: Rome[] | null;
  update: Pick<UpdateStatus, "state" | "autoUpdateEnabled" | "progress">;
}

export interface RomeMenuActions {
  choose(rome: Rome): void;
  signIn(): void;
  checkForUpdates(): void;
  installUpdate(): void;
  setAutoCheck(enabled: boolean): void;
  viewLogs(): void;
  signOut(): void;
}

/**
 * The Rome menu: the account's Romes, updates, logs and sign-out. The tray
 * shows it as a submenu, and so does the app menu, for when the tray icon is
 * hidden.
 */
export function romeMenuItems(
  view: RomeMenuView,
  actions: RomeMenuActions,
  locale: DesktopLocale = "en",
): Electron.MenuItemConstructorOptions[] {
  const m = trayMessages[locale].rome;
  const romes: Rome[] = [...(view.romes ?? [])];
  // A list that has not loaded, or failed to, still names the Rome that is open.
  if (view.current && !romes.some((rome) => rome.id === view.current?.id)) {
    romes.unshift({ ...view.current, origin: "", status: "running" });
  }
  const accounts: Electron.MenuItemConstructorOptions[] = view.signedIn
    ? romes.map((rome) => ({
        label: rome.status === "running" ? rome.name : `${rome.name} — ${m.stopped}`,
        type: "radio" as const,
        checked: rome.id === view.current?.id,
        click: () => actions.choose(rome),
      }))
    : [{ label: m.signIn, click: () => actions.signIn() }];

  const { state, progress } = view.update;
  const update: Electron.MenuItemConstructorOptions =
    state === "downloaded"
      ? { label: m.restartToInstall, click: () => actions.installUpdate() }
      : state === "checking"
        ? { label: m.checking, enabled: false }
        : state === "downloading" || state === "available"
          ? {
              label: m.downloading(progress ? Math.round(progress.percent) : null),
              enabled: false,
            }
          : { label: m.checkForUpdates, click: () => actions.checkForUpdates() };

  return [
    ...accounts,
    { type: "separator" },
    update,
    {
      label: m.autoCheck,
      type: "checkbox",
      checked: view.update.autoUpdateEnabled,
      click: (item) => actions.setAutoCheck(item.checked),
    },
    { type: "separator" },
    { label: m.viewLogs, click: () => actions.viewLogs() },
    ...(view.signedIn ? [{ label: m.signOut, click: () => actions.signOut() }] : []),
  ];
}

export interface RomeMenuDeps {
  isSignedIn(): Promise<boolean>;
  listRomes(): Promise<Rome[]>;
  current(): { id: string; name: string } | null;
  /** Whether a Rome is open now, so changing it restarts the app. */
  romeOpen(): boolean;
  /** Opens `rome`: in place on the welcome screen, else by restarting. */
  choose(rome: Rome): void;
  showSignIn(): void;
  signOut(): Promise<void>;
  openLogs(): Promise<void>;
  updater: {
    status(): UpdateStatus;
    check(): Promise<void>;
    install(): Promise<void>;
    setAutoCheck(enabled: boolean): void;
    onChange(listener: () => void): void;
  };
  /** Asks; true for the confirming button. */
  confirm(options: MessageBoxOptions): Promise<boolean>;
  locale(): DesktopLocale;
}

export type RomeMenu = ReturnType<typeof createRomeMenu>;

/**
 * Keeps what the Rome menu needs to build synchronously: whether the app is
 * signed in and the account's Romes. A native menu cannot wait for the
 * network, so the list is read ahead, each time a menu opens, and shows the
 * next time.
 */
export function createRomeMenu(deps: RomeMenuDeps) {
  let signedIn = false;
  let romes: Rome[] | null = null;
  let refreshing: Promise<void> | null = null;
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };
  deps.updater.onChange(changed);

  const refresh = (): Promise<void> => {
    refreshing ??= (async () => {
      try {
        signedIn = await deps.isSignedIn();
        romes = signedIn ? await deps.listRomes() : null;
        // A rejected credential is forgotten while listing.
        if (signedIn) signedIn = await deps.isSignedIn();
      } catch (error) {
        log.warn(`Could not read your Romes (${String(error)})`);
        signedIn = await deps.isSignedIn().catch(() => signedIn);
      } finally {
        refreshing = null;
      }
      changed();
    })();
    return refreshing;
  };

  const report = (what: string) => (error: unknown) =>
    log.warn(`Could not ${what} (${String(error)})`);

  const ask = async (message: string, confirm: string): Promise<boolean> => {
    const m = trayMessages[deps.locale()].rome;
    return deps.confirm({
      type: "question",
      message,
      ...(deps.romeOpen() ? { detail: m.restarts } : {}),
      buttons: [confirm, m.cancel],
      defaultId: 0,
      cancelId: 1,
    });
  };

  /** Asks, then signs out of Rome Cloud. True once the person confirmed. */
  const signOut = async (): Promise<boolean> => {
    const m = trayMessages[deps.locale()].rome;
    try {
      const yes = await ask(m.signOutPrompt, m.signOutConfirm);
      if (yes) await deps.signOut();
      return yes;
    } catch (error) {
      report("sign out")(error);
      return false;
    } finally {
      void refresh();
    }
  };

  const actions: RomeMenuActions = {
    choose: (rome) => {
      const m = trayMessages[deps.locale()].rome;
      if (rome.id === deps.current()?.id) {
        changed();
        return;
      }
      void ask(m.switchPrompt(rome.name), m.switch)
        .then((yes) => {
          if (yes) deps.choose(rome);
        })
        .catch(report("switch Rome"))
        // The radio item ticked itself when clicked; the rebuild puts the tick back.
        .finally(changed);
    },
    signIn: () => deps.showSignIn(),
    checkForUpdates: () => void deps.updater.check().catch(report("check for updates")),
    installUpdate: () => void deps.updater.install().catch(report("install the update")),
    setAutoCheck: (enabled) => deps.updater.setAutoCheck(enabled),
    viewLogs: () => void deps.openLogs().catch(report("open the logs")),
    signOut: () => void signOut(),
  };

  return {
    refresh,
    signOut,
    items: (locale: DesktopLocale = deps.locale()) =>
      romeMenuItems(
        { signedIn, current: deps.current(), romes, update: deps.updater.status() },
        actions,
        locale,
      ),
    onChange(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

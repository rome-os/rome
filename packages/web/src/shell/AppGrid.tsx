import {
  AppWindow,
  ExternalLink,
  Info,
  MessageCircle,
  MessageSquare,
  MonitorDown,
  Pin,
  PinOff,
  Search,
} from "lucide-react";
import {
  Fragment,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Link, useLocation } from "react-router-dom";
import type { AppOrigin, InstalledAppCard } from "@rome/api-types/apps";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { Kbd } from "@/components/ui/kbd";
import { Separator } from "@/components/ui/separator";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import {
  useChatListModeForShell,
  useLastConciergeChatPath,
  useLastOrdinaryChatId,
} from "@/hooks/use-chat-list-mode";
import { useChatSessionMayExist } from "@/hooks/use-chat-sessions";
import { useCoarsePointer } from "@/hooks/use-coarse-pointer";
import { useOpenAppChat } from "@/lib/app-chat";
import { useConciergeChat, useRefreshTopicChats } from "@/hooks/use-concierge";
import { railChatHref } from "@/lib/chat-list-mode";
import { addAppToDesktop } from "@/lib/add-to-desktop";
import { desktopApps, isElectronShell } from "@/lib/electron-shell";
import { setSidebarPin } from "@/lib/chat-api";
import { useAppCatalogChanges } from "@/hooks/use-app-catalog-events";
import { hasSession, useAuthStateSnapshot } from "@/lib/auth-state";
import { useAppsList, useInvalidateApps } from "@/hooks/use-apps";
import { useInvalidateSettings, useSettings } from "@/hooks/use-settings";
import { useRecentApps } from "@/hooks/use-recent-apps";
import { chatSearchShortcutForPlatform } from "@/lib/chat-search-shortcut";
import { APP_NAV, type BuiltinNavEntry } from "./builtin-nav";
import { RailAppIcon, RailLabel, RecentAppsRail, railDotClass } from "./RecentAppsRail";
import {
  ACTIVE_CLASS,
  IDLE_CLASS,
  RailLabelsContext,
  isEntryActive,
  railLinkClass,
} from "./sidebar-shared";
import { SIDEBAR_APPS_KEY } from "@/lib/sidebar-apps-storage";
import { readStoredJson, writeStoredJson } from "@/lib/stored-preference";

export interface PinnedEntry {
  type: "builtin" | "app";
  id: string;
}

// The rail always leads with Rome's three main surfaces, in this order. They
// are not pins the guardian can remove; everything after them is.
const REQUIRED_BUILTIN_PINS: readonly PinnedEntry[] = [
  { type: "builtin", id: "apps" },
  { type: "builtin", id: "chat" },
  { type: "builtin", id: "projects" },
];

export const DEFAULT_SIDEBAR_PINS: PinnedEntry[] = [...REQUIRED_BUILTIN_PINS];

export const STORAGE_KEY = "rome-sidebar-pins";

export function isRequiredBuiltinPin(id: string): boolean {
  return REQUIRED_BUILTIN_PINS.some((pin) => pin.id === id);
}

interface CachedApp {
  id: string;
  displayName: string;
  iconUrl: string | null;
  href: string | null;
  hasFrontend: boolean;
  status: string;
  origin?: AppOrigin;
  installedAt?: string | null;
}

type RailApp = (InstalledAppCard | CachedApp) & { href: string };

type ResolvedPin = { type: "builtin"; entry: BuiltinNavEntry } | { type: "app"; app: RailApp };

function hasAppHref(app: InstalledAppCard | CachedApp): app is RailApp {
  return Boolean(app.href);
}

function parsePins(raw: unknown): PinnedEntry[] | null {
  if (!Array.isArray(raw)) return null;
  const valid = raw.filter(
    (item): item is PinnedEntry =>
      typeof item === "object" &&
      item !== null &&
      (item.type === "builtin" || item.type === "app") &&
      typeof item.id === "string",
  );
  // An empty list is stored pins with no app among them, such as after core
  // unpins the last app. A list with no valid entry is not.
  if (valid.length === 0 && raw.length > 0) return null;
  return valid;
}

// Builtin pages folded into another one. A pin saved under the old id opens
// the page that replaced it.
const MERGED_BUILTIN_PINS: Readonly<Record<string, string>> = { sessions: "activity" };
const builtinMap = new Map(APP_NAV.map((entry) => [entry.id, entry]));

/**
 * Adds the pin to the sidebar, or removes it. Removing a page also removes
 * the pins saved under the ids it replaced.
 */
export async function saveSidebarPin(
  type: PinnedEntry["type"],
  id: string,
  pinned: boolean,
): Promise<boolean> {
  const oldIds =
    type === "builtin" && !pinned
      ? Object.keys(MERGED_BUILTIN_PINS).filter((old) => MERGED_BUILTIN_PINS[old] === id)
      : [];
  const results = await Promise.all(
    [id, ...oldIds].map((pinId) => setSidebarPin(type, pinId, pinned)),
  );
  return results.every(Boolean);
}

export function normalizeSidebarPins(pins: PinnedEntry[]): PinnedEntry[] {
  const requiredIds = new Set(REQUIRED_BUILTIN_PINS.map((pin) => pin.id));
  const seen = new Set<string>();
  const rest: PinnedEntry[] = [];
  for (const pin of pins) {
    const entry =
      pin.type === "builtin" && MERGED_BUILTIN_PINS[pin.id]
        ? { type: pin.type, id: MERGED_BUILTIN_PINS[pin.id] }
        : pin;
    if (entry.type === "builtin" && (requiredIds.has(entry.id) || !builtinMap.has(entry.id))) {
      continue;
    }
    // Both old pages pinned leave one pin, not two.
    const key = `${entry.type}:${entry.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rest.push(entry);
  }
  return [...REQUIRED_BUILTIN_PINS, ...rest];
}

function readLocalPins(): PinnedEntry[] | null {
  const stored = readStoredJson(STORAGE_KEY);
  return stored === undefined ? null : parsePins(stored);
}

function writeLocalPins(pins: PinnedEntry[]): void {
  writeStoredJson(STORAGE_KEY, pins);
}

function readLocalApps(): CachedApp[] {
  const parsed = readStoredJson(SIDEBAR_APPS_KEY);
  // The cache holds only apps on the launcher.
  return Array.isArray(parsed) ? parsed.filter(Boolean) : [];
}

function writeLocalApps(apps: InstalledAppCard[]): void {
  const cached: CachedApp[] = apps.map((a) => ({
    id: a.id,
    displayName: a.displayName,
    iconUrl: a.iconUrl,
    href: a.href,
    hasFrontend: a.hasFrontend,
    status: a.status,
    origin: a.origin,
    installedAt: a.installedAt ?? null,
  }));
  writeStoredJson(SIDEBAR_APPS_KEY, cached);
}

function renderBuiltinIcon(entry: BuiltinNavEntry): React.ReactNode {
  const Icon = entry.id === "chat" ? MessageSquare : entry.Icon;
  return (
    <span
      className="rome-sidebar-icon flex h-4 w-4 shrink-0 items-center justify-center text-foreground transition-colors"
      data-motion={entry.sidebarIconMotion}
      aria-hidden
    >
      <Icon className="h-4 w-4 shrink-0" aria-hidden />
    </span>
  );
}

interface AppGridProps {
  /** Opens the search dialog. It finds pages, apps and chats, so it sits on
   *  the rail, which every page shows, and leads it as an action, not a page. */
  onSearch?: () => void;
  /** Pointer handlers that make the Chat tile open the collapsed chat list
   *  as a peek. The peek names the tile better than a tooltip would, so the
   *  tile shows none while these are set. */
  chatPeek?: { onPointerEnter: () => void; onPointerLeave: () => void };
}

// The sidebar's first column: search, Rome's main surfaces, the guardian's
// pins, then recent apps. Labelled, each tile is a row with its name; bare, an
// icon tile whose tooltip carries the name.
export function AppGrid({ onSearch, chatPeek }: AppGridProps = {}) {
  const { t } = useTranslation("common");
  const { t: tApps } = useTranslation("apps");
  const location = useLocation();
  const [pins, setPins] = useState<PinnedEntry[]>(() =>
    normalizeSidebarPins(readLocalPins() ?? DEFAULT_SIDEBAR_PINS),
  );
  const [installedApps, setInstalledApps] =
    useState<(InstalledAppCard | CachedApp)[]>(readLocalApps);
  const labelled = useContext(RailLabelsContext);
  const tileClass = railLinkClass(labelled);
  // Chat goes back to the chat last opened in the list's mode: in Concierge
  // mode the Concierge chat, else the main chat; in Chat mode the ordinary
  // chat, else a blank chat. A chat gone from the loaded lists counts as none.
  const chatListMode = useChatListModeForShell(true);
  const lastOrdinaryChatId = useLastOrdinaryChatId();
  const lastOrdinaryChatExists = useChatSessionMayExist(lastOrdinaryChatId);
  // Read only: the shell asks for the main chat, and `/chat/<id>` still
  // reaches it before the answer is in.
  const lastConciergeChatPath = useLastConciergeChatPath(useConciergeChat(false).chatId);
  const entryHref = (entry: BuiltinNavEntry): string =>
    entry.id === "chat"
      ? railChatHref(
          chatListMode,
          lastOrdinaryChatId,
          lastOrdinaryChatExists,
          lastConciergeChatPath,
        )
      : entry.href;
  // A labelled row already names itself, so its tooltip would only repeat it.
  const tip = (text: string): React.ReactNode =>
    labelled ? null : <TooltipContent side="right">{text}</TooltipContent>;
  const invalidateSettings = useInvalidateSettings();
  const invalidateApps = useInvalidateApps();
  // The Mac app has no tabs, and its shell hands every new-window request to
  // the system browser — which holds no Rome session, so the user lands in
  // Safari at a sign-in page. Anything here that would open a tab stays in the
  // window instead.
  const inDesktopApp = isElectronShell();
  // The mobile app's WebView has no tabs either. It answers a same-origin
  // `target="_blank"` by navigating itself to the target, so the app does open
  // — but after a full document load instead of a route change, and under a
  // label that promised a tab. That WebView sets no marker the dashboard could
  // read, which leaves the pointer as the nearest signal: a new tab is offered
  // only to a pointer that can right-click for one. Phone and tablet browsers
  // lose the item with it; asking the shell directly, as `isElectronShell`
  // does, needs the mobile app to identify itself first.
  const coarsePointer = useCoarsePointer();
  const canOpenNewTab = !inDesktopApp && !coarsePointer;
  // The Mac app can put an app on the Desktop, where it opens in a window of
  // its own under its own name and icon. Older apps and browsers can't.
  const desktop = desktopApps();
  // The list query only revalidates on mount and window focus, but the shell
  // stays mounted while the agent builds an app in the chat beside it. Listen
  // to the catalog stream so that app reaches the sidebar as it installs. The
  // chat lists leave out the chats of an app that is not installed
  // (docs/domains/chats.md#app-chat), so they are read again too.
  const { bootstrap } = useAuthStateSnapshot();
  const refreshChats = useRefreshTopicChats();
  useAppCatalogChanges(hasSession(bootstrap), () => {
    void invalidateApps.list();
    refreshChats();
  });

  const { data: settings } = useSettings();
  const { apps: appsFromQuery } = useAppsList();
  const pinnedAppIds = useMemo(
    () => new Set(pins.filter((pin) => pin.type === "app").map((pin) => pin.id)),
    [pins],
  );
  const { recent: recentApps, unopenedIds } = useRecentApps(installedApps, pinnedAppIds);

  useEffect(() => {
    if (!appsFromQuery) return;
    // An app off the launcher is never a pin or a recent app.
    const sidebarApps = appsFromQuery.filter((app) => app.isInLauncher);
    setInstalledApps(sidebarApps);
    writeLocalApps(sidebarApps);
  }, [appsFromQuery]);

  useEffect(() => {
    if (!settings) return;
    const serverPins = parsePins(settings.sidebarPins);
    if (serverPins) {
      const resolved = normalizeSidebarPins(serverPins);
      setPins(resolved);
      writeLocalPins(resolved);
    }
  }, [settings]);

  useEffect(() => {
    const onExternalChange = () => {
      const local = readLocalPins();
      if (local) setPins(normalizeSidebarPins(local));
    };
    window.addEventListener("rome-pins-changed", onExternalChange);
    return () => window.removeEventListener("rome-pins-changed", onExternalChange);
  }, []);

  // One pin added or removed through core, which keeps pins made elsewhere
  // meanwhile.
  const persistPin = useCallback(
    (type: PinnedEntry["type"], id: string, pinned: boolean) => {
      const others = pins.filter((pin) => !(pin.type === type && pin.id === id));
      const next = pinned ? [...others, { type, id }] : others;
      setPins(next);
      writeLocalPins(next);
      void saveSidebarPin(type, id, pinned).then(() => invalidateSettings());
      window.dispatchEvent(new Event("rome-pins-changed"));
    },
    [pins, invalidateSettings],
  );

  const openAppChat = useOpenAppChat();

  // A plain click on a sidebar row already opens it in place, so the menu's
  // open is the one a click cannot do: a new tab — wherever there are tabs.
  const renderOpenMenuItem = (href: string, onSelect?: () => void): React.ReactNode => (
    <ContextMenuItem asChild onSelect={onSelect}>
      {canOpenNewTab ? (
        <a href={href} target="_blank" rel="noopener noreferrer">
          <ExternalLink aria-hidden />
          {tApps("installed.openNewTabTitle")}
        </a>
      ) : (
        <Link to={href}>
          <AppWindow aria-hidden />
          {tApps("installed.openButton")}
        </Link>
      )}
    </ContextMenuItem>
  );

  // Rome's own surfaces sit in the same pin list as apps, so their rows answer
  // a right-click the same way. Split view is the one app action they lack:
  // the chat's side panel hosts app widgets only. The required pins offer no
  // Unpin.
  const withBuiltinContextMenu = (
    entry: BuiltinNavEntry,
    trigger: React.ReactNode,
  ): React.ReactNode => {
    const canUnpin = !isRequiredBuiltinPin(entry.id);
    // Without tabs the open item is a plain Open, which a menu earns only
    // beside Unpin; alone it would repeat a click and take over a long-press.
    const canOpen = canOpenNewTab || canUnpin;
    if (!canOpen && !canUnpin) return trigger;
    return (
      <ContextMenu>
        <ContextMenuTrigger asChild>{trigger}</ContextMenuTrigger>
        <ContextMenuContent>
          {canOpen ? renderOpenMenuItem(entryHref(entry)) : null}
          {canOpen && canUnpin ? <ContextMenuSeparator /> : null}
          {canUnpin ? (
            <ContextMenuItem onSelect={() => persistPin("builtin", entry.id, false)}>
              <PinOff aria-hidden />
              {tApps("installed.unpin")}
            </ContextMenuItem>
          ) : null}
        </ContextMenuContent>
      </ContextMenu>
    );
  };

  // A recent app offers Pin where a pinned one offers Unpin. onSelect runs
  // after any item, for a caller that must close its own menu.
  const withAppContextMenu = (
    app: RailApp,
    trigger: React.ReactNode,
    pinned = true,
    onSelect?: () => void,
  ): React.ReactNode => {
    return (
      <ContextMenu>
        <ContextMenuTrigger asChild>{trigger}</ContextMenuTrigger>
        <ContextMenuContent>
          {renderOpenMenuItem(app.href, onSelect)}
          <ContextMenuItem
            onSelect={() => {
              openAppChat(app.id);
              onSelect?.();
            }}
          >
            <MessageCircle aria-hidden />
            {tApps("installed.chatWithApp")}
          </ContextMenuItem>
          <ContextMenuItem asChild onSelect={onSelect}>
            <Link to={`/app-details/${encodeURIComponent(app.id)}`}>
              <Info aria-hidden />
              {tApps("installed.viewDetails")}
            </Link>
          </ContextMenuItem>
          {desktop ? (
            <ContextMenuItem
              onSelect={() => {
                addAppToDesktop(desktop, app, tApps);
                onSelect?.();
              }}
            >
              <MonitorDown aria-hidden />
              {tApps("installed.addToDesktop")}
            </ContextMenuItem>
          ) : null}
          <ContextMenuSeparator />
          {pinned ? (
            <ContextMenuItem
              onSelect={() => {
                persistPin("app", app.id, false);
                onSelect?.();
              }}
            >
              <PinOff aria-hidden />
              {tApps("installed.unpin")}
            </ContextMenuItem>
          ) : (
            <ContextMenuItem
              onSelect={() => {
                persistPin("app", app.id, true);
                onSelect?.();
              }}
            >
              <Pin aria-hidden />
              {tApps("installed.pin")}
            </ContextMenuItem>
          )}
        </ContextMenuContent>
      </ContextMenu>
    );
  };

  const renderPin = (pin: ResolvedPin): ReactNode => {
    if (pin.type === "builtin") {
      const { entry } = pin;
      const label = t(entry.labelKey);
      const active = isEntryActive(location.pathname, entry.href);
      if (entry.id === "chat" && chatPeek) {
        return (
          <Fragment key={`builtin-${entry.id}`}>
            {withBuiltinContextMenu(
              entry,
              <Link
                to={entryHref(entry)}
                aria-label={label}
                aria-current={active ? "page" : undefined}
                onPointerEnter={chatPeek.onPointerEnter}
                onPointerLeave={chatPeek.onPointerLeave}
                className={`${tileClass} ${active ? ACTIVE_CLASS : IDLE_CLASS}`}
              >
                {renderBuiltinIcon(entry)}
                {labelled ? <RailLabel>{label}</RailLabel> : null}
              </Link>,
            )}
          </Fragment>
        );
      }
      return (
        <Tooltip key={`builtin-${entry.id}`}>
          {withBuiltinContextMenu(
            entry,
            <TooltipTrigger asChild>
              <Link
                to={entryHref(entry)}
                aria-label={label}
                aria-current={active ? "page" : undefined}
                className={`${tileClass} ${active ? ACTIVE_CLASS : IDLE_CLASS}`}
              >
                {renderBuiltinIcon(entry)}
                {labelled ? <RailLabel>{label}</RailLabel> : null}
              </Link>
            </TooltipTrigger>,
          )}
          {tip(label)}
        </Tooltip>
      );
    }

    const { app } = pin;
    const active = isEntryActive(location.pathname, app.href);
    return (
      <Tooltip key={`app-${app.id}`}>
        {withAppContextMenu(
          app,
          <TooltipTrigger asChild>
            <Link
              to={app.href}
              aria-label={app.displayName}
              aria-current={active ? "page" : undefined}
              className={`${tileClass} ${active ? ACTIVE_CLASS : IDLE_CLASS}`}
            >
              <RailAppIcon app={app} />
              {labelled ? <RailLabel>{app.displayName}</RailLabel> : null}
              {app.status === "disabled" ? (
                <span
                  className={`${railDotClass(labelled)} h-1.5 w-1.5 rounded-full bg-border-strong`}
                  role="img"
                  aria-label={t("sidebar.appDisabled")}
                />
              ) : null}
            </Link>
          </TooltipTrigger>,
        )}
        {tip(app.displayName)}
      </Tooltip>
    );
  };

  const fixedCount = REQUIRED_BUILTIN_PINS.length;
  const core = REQUIRED_BUILTIN_PINS.flatMap<ResolvedPin>(({ id }) => {
    const entry = builtinMap.get(id);
    return entry ? [{ type: "builtin", entry }] : [];
  });
  const pinned = pins.slice(fixedCount).flatMap<ResolvedPin>((pin) => {
    if (pin.type === "builtin") {
      const entry = builtinMap.get(pin.id);
      return entry ? [{ type: "builtin", entry }] : [];
    }
    const app = installedApps.find((app) => app.id === pin.id);
    return app?.hasFrontend && hasAppHref(app) ? [{ type: "app", app }] : [];
  });
  const recent = recentApps.filter(hasAppHref);

  const sections: Array<{ id: "core" | "pinned" | "recent"; content: ReactNode }> = [];
  if (core.length > 0) sections.push({ id: "core", content: core.map(renderPin) });
  if (pinned.length > 0) sections.push({ id: "pinned", content: pinned.map(renderPin) });
  if (recent.length > 0) {
    sections.push({
      id: "recent",
      content: (
        <RecentAppsRail
          apps={recent}
          unopenedIds={unopenedIds}
          pathname={location.pathname}
          wrapWithContextMenu={(app, trigger, onSelect) =>
            withAppContextMenu(app, trigger, false, onSelect)
          }
        />
      ),
    });
  }

  return (
    // A labelled tile renders no tooltip content, and Radix closes a hoverable
    // tooltip from that content, not the trigger. Hovering labelled tiles would
    // leave each one open, and they would all show when the rail collapses.
    // Without hoverable content, leaving the trigger closes the tooltip.
    <TooltipProvider delayDuration={150} disableHoverableContent={labelled}>
      <nav
        className={`flex shrink-0 flex-col gap-[var(--row-gap)] pb-2 ${labelled ? "items-stretch px-2 pt-2" : "items-center px-3"}`}
      >
        {/* No tooltip: a magnifier needs no gloss. */}
        {onSearch ? (
          <button
            type="button"
            onClick={onSearch}
            aria-label={t("recentChats.search")}
            className={`${labelled ? "rome-sidebar-link relative flex h-[var(--row-h)] w-full min-w-0 items-center gap-[var(--row-icon-gap)] rounded-full bg-surface-muted px-[var(--row-px)] text-left text-ui font-normal transition outline-none focus-visible:outline-solid focus-visible:outline-1 focus-visible:outline-ring/50 hover:bg-surface-hover" : `${tileClass} ${IDLE_CLASS}`} mb-[var(--row-py-md)] text-muted-foreground hover:text-foreground`}
          >
            <span className="flex h-4 w-4 shrink-0 items-center justify-center" aria-hidden>
              <Search className="h-4 w-4 shrink-0" />
            </span>
            {labelled ? (
              <>
                <RailLabel>{t("sidebar.search")}</RailLabel>
                <span className="flex shrink-0 border-l border-border pl-3 max-md:hidden">
                  <Kbd variant="ghost">{chatSearchShortcutForPlatform()}</Kbd>
                </span>
              </>
            ) : null}
          </button>
        ) : null}
        {sections.map((section, index) => (
          <Fragment key={section.id}>
            {index > 0 ? (
              <Separator
                className={`my-1 ${labelled ? "" : "data-[orientation=horizontal]:w-6"}`}
              />
            ) : null}
            {section.content}
          </Fragment>
        ))}
      </nav>
    </TooltipProvider>
  );
}

import {
  ChevronDown,
  ExternalLink,
  FileOutput,
  LayoutGrid,
  ListChecks,
  ListTree,
  MessageSquare,
  PanelRightClose,
  Plus,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import {
  EmptyState,
  EmptyStateAction,
  EmptyStateDescription,
  EmptyStateIcon,
  EmptyStateTitle,
} from "@/components/ui/empty-state";
import { IconButton } from "@/components/ui/icon-button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { WidgetPicker } from "./WidgetPicker";
import { SlotContent, useSlotOutlet } from "@/components/slot";
import { TITLEBAR_END_SLOT } from "@/shell/DesktopTitlebar";
import { fitTabs } from "./tool-tab-fit";
import { TaskList } from "@/components/concierge/TaskList";
import { TaskGlyph } from "@/components/concierge/TaskGlyph";
import { TaskLinksProvider, useTaskLink } from "@/components/chat/task-link/task-links";
import { type LeaveGuard, leaveEditor } from "@/components/chat/outputs/OutputEditor";
import { OutputsPanel } from "@/components/chat/outputs/OutputsPanel";
import { type OutputsTabOptions, ToolOutputsContext, type ToolOutputsHost } from "./tool-outputs";
import { TaskChatInPaneContext, ToolTasksContext, type ToolTasksHost } from "./tool-tasks";
import { ToolTraceContext, type ToolTraceHost, type ToolTraceTab } from "./tool-trace";
import { useSessionNames } from "./use-session-names";
import {
  COMPACT_WIDTH,
  isSavedTab,
  type ToolView,
  type WidgetPlacement,
  type WidgetType,
} from "./use-free-cells";
import { usePaneResize } from "@/hooks/use-pane-resize";
import { readStored, writeStored } from "@/lib/stored-preference";

export { COMPACT_WIDTH } from "./use-free-cells";

const WIDTH_KEY = "rome:tool-chat-ratio";
const DEFAULT_RATIO = 0.4;
const MIN_PANE_WIDTH = 360;
// The widest a tab's name and dot run before the name is cut: the trigger's
// `max-w-48` (192 px) less its left padding and border.
const MAX_TAB_CONTENT_WIDTH = 182;

/** The width of what `el` holds side by side: its children and the gaps between them. */
function contentWidth(el: HTMLElement) {
  const children = [...el.children] as HTMLElement[];
  const gap = Number.parseFloat(getComputedStyle(el).columnGap) || 0;
  return (
    children.reduce((sum, child) => sum + child.getBoundingClientRect().width, 0) +
    gap * Math.max(0, children.length - 1)
  );
}
const SEPARATOR_WIDTH = 1;

/** A view-state tab's kind: open in the chat's tab row, never saved. */
type ViewTabType = Exclude<WidgetType, "app" | "desktop" | "projects">;

function readRatio() {
  const value = Number(readStored(WIDTH_KEY));
  return value >= 0.2 && value <= 0.8 ? value : DEFAULT_RATIO;
}

interface ToolTabProps {
  id: string;
  label: string;
  /** Drawn before the name: what kind of tab it is. */
  icon: ReactNode;
  active: boolean;
  unread?: boolean;
  /** Shown as a pulsing dot with this accessible name. */
  liveLabel?: string;
  onClose: () => void;
}

/**
 * One tab of the strip: its icon, its name and, right after it, its close
 * button. A tab is as wide as its name, up to `max-w-48` for the name, so
 * several fit before the strip drops some into its menu. The close button
 * shows on the chosen tab, and on another while the pointer or focus is on
 * it; it keeps its room either way, so the strip's fit does not move.
 */
function ToolTab({ id, label, icon, active, unread = false, liveLabel, onClose }: ToolTabProps) {
  const { t } = useTranslation("common");

  return (
    <div
      data-tool-tab={id}
      className={`group/tab relative flex h-9 min-w-0 shrink items-center rounded-12 pr-1 transition-colors ${active ? "bg-surface-muted" : ""}`}
    >
      <TabsTrigger
        value={id}
        role="tab"
        aria-selected={active}
        title={label}
        className="h-full min-w-0 max-w-48 gap-1 pr-0 pl-2 after:hidden"
        onKeyDown={(event) => {
          if (event.key === "Delete") {
            event.preventDefault();
            onClose();
          }
        }}
      >
        <span data-tool-tab-icon aria-hidden className="flex size-3.5 shrink-0 items-center">
          {icon}
        </span>
        <span data-tool-tab-label className="truncate">
          {label}
        </span>
        {unread && (
          <span
            className="size-1.5 shrink-0 rounded-full bg-info"
            aria-label={t("chat.toolUpdated")}
          />
        )}
        {liveLabel && (
          <span
            className="size-1.5 shrink-0 animate-pulse rounded-full bg-info"
            aria-label={liveLabel}
          />
        )}
      </TabsTrigger>
      <IconButton
        size="xs"
        icon={<X />}
        label={t("chat.closeTool", { name: label })}
        onClick={onClose}
        // Its glyph sits inside a 24 px box; pulled in, it follows the name closely.
        className={`-ml-1 text-subtle-foreground ${active ? "" : "touch-show opacity-0 focus-visible:opacity-100 group-focus-within/tab:opacity-100 group-hover/tab:opacity-100"}`}
      />
    </div>
  );
}

/**
 * The Chat tab's icon: the task chat's status mark, the one its task link
 * draws, read through Concierge chat `ownerId`'s task links so it moves as the
 * task chat runs. Any other chat, and a task chat while it is read, shows the
 * chat icon.
 */
function ChatTabIcon({ ownerId, chatId }: { ownerId?: string; chatId: string }) {
  if (!ownerId) return <MessageSquare className="size-3.5" />;
  return (
    <TaskLinksProvider chatId={ownerId}>
      <TaskChatGlyph id={chatId} />
    </TaskLinksProvider>
  );
}

function TaskChatGlyph({ id }: { id: string }) {
  const link = useTaskLink(id);
  return link.state === "found" ? (
    <TaskGlyph status={link.task} tone="muted" className="size-3.5" />
  ) : (
    <MessageSquare className="size-3.5" />
  );
}

interface ToolWorkspaceProps {
  /** Every tab of the row, saved and view state, each with its `order`. */
  placements: WidgetPlacement[];
  view: ToolView;
  selectTool: (id: string) => void;
  setCollapsed: (collapsed: boolean) => void;
  addWidget: (type: WidgetType, targetId?: string) => void;
  removeWidget: (id: string) => void;
  /**
   * Opens the one tab of view-state kind `type` on `targetId`, in its place
   * when it is open and at the row's end when not, and chooses it unless
   * `activate` is false.
   */
  openTab: (type: ViewTabType, targetId?: string, activate?: boolean) => void;
  /** Closes the tab of view-state kind `type`. */
  closeTab: (type: ViewTabType) => void;
  /** A saved tab's name. */
  label: (widget: WidgetPlacement) => string;
  /** A saved tab's icon. */
  icon: (widget: WidgetPlacement) => ReactNode;
  /** A saved tab's body. */
  content: (widget: WidgetPlacement, dragging: boolean) => ReactNode;
  /** Standalone page showing the same surface, or null when there is none. */
  fullHref: (widget: WidgetPlacement) => string | null;
  /** Fires just before the full-page link can be followed, to refresh it. */
  onOpenIntent?: (widget: WidgetPlacement) => void;
  /**
   * The store's count of explicit activations. One that chooses a view-state
   * tab over a collapsed pane holds the pane open.
   */
  activations?: number;
  /**
   * Draws chat `chatId` in the Chat tab; `onGone` closes it when the chat is
   * not found. Without it a task chat opens as its own page.
   */
  taskChat?: (chatId: string, onGone: () => void) => ReactNode;
  children: ReactNode;
}

export function ToolWorkspace({
  placements,
  view,
  selectTool,
  setCollapsed,
  addWidget,
  removeWidget,
  openTab,
  closeTab,
  label,
  icon,
  content,
  fullHref,
  onOpenIntent,
  activations,
  taskChat,
  children,
}: ToolWorkspaceProps) {
  const { t } = useTranslation("common");
  const { t: tActivity } = useTranslation("activity");
  const { t: tChat } = useTranslation("chat");
  const rootRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [ratio, setRatio] = useState(readRatio);
  const [outlet, setOutlet] = useState<HTMLDivElement | null>(null);
  const [strip, setStrip] = useState<HTMLDivElement | null>(null);
  const [stripWidth, setStripWidth] = useState<number | null>(null);

  // The row is one list in the store, in the order the tabs opened, with one
  // chosen tab. Saved tabs (apps, Browser, Projects) are the chat's layout.
  // View-state tabs (Chat, Trace, Tasks, Outputs) sit in the same list but
  // never reach storage. docs/domains/chats.md#side-panel
  //
  // The pane's expansion is saved per session and written through the
  // module-global active session, so choosing a view-state tab never writes
  // it: a write could land on another session after a switch, and a reload
  // would bring back a pane that nothing fills. Instead, a view-state tab
  // chosen over a collapsed pane sets `holdsOpen`, and the pane renders open
  // while any view-state tab is open. When the last one closes the pane falls
  // back to the session's stored state.
  // - The pane's collapse button clears the flag and collapses for real. The
  //   tabs stay, and expanding shows them again.
  // - Choosing a saved tab or adding an app expands the pane for real, through
  //   the store. The flag is then redundant and clears.
  const sorted = [...placements].sort((a, b) => a.order - b.order);
  const tabOf = (type: ViewTabType) => sorted.find((tab) => tab.type === type);
  const traceTab = tabOf("trace");
  const tasksTab = tabOf("tasks");
  const chatTab = tabOf("chat");
  const outputsTab = tabOf("outputs");
  const tasksChatId = tasksTab?.targetId ?? null;
  const taskChatId = chatTab?.targetId ?? null;
  const activeTab = sorted.find((tab) => tab.id === view.activeId);
  const activeType = activeTab?.type;
  const activeViewTab = activeTab !== undefined && !isSavedTab(activeTab);
  const viewTabOpen = sorted.some((tab) => !isSavedTab(tab));

  const [traceStreaming, setTraceStreaming] = useState(false);
  // What the Chat tab was opened with: its owner, whose task links give its
  // status mark, and its name until its own is read. Only for chat `chatId`.
  const [chatMeta, setChatMeta] = useState<{ chatId: string; ownerId?: string; name: string }>({
    chatId: "",
    name: "",
  });
  const chatOpenedWith = chatMeta.chatId === taskChatId ? chatMeta : null;
  // The tab is named for its chat, and follows a rename. Until the name is
  // read it takes the one it was opened with, and with neither it says Chat.
  const taskChatNames = useSessionNames(taskChatId ? [taskChatId] : []);
  const taskChatLabel =
    (taskChatId ? taskChatNames.get(taskChatId) : undefined) ||
    chatOpenedWith?.name.trim() ||
    t("chat.taskChatTab");
  // The output the Outputs tab was opened on, and whether its chat is a
  // Concierge chat whose list grows as its task chats work.
  const [outputsSelection, setOutputsSelection] = useState<{
    outputId: string | null;
    /** Counts each opening, so opening the same output again chooses it again. */
    seq: number;
    taskChats: boolean;
  }>({ outputId: null, seq: 0, taskChats: false });
  // The tab row's place for the chosen tab's own buttons: the tab is its header.
  const [actions, setActions] = useState<HTMLDivElement | null>(null);
  const [holdsOpen, setHoldsOpen] = useState(false);
  const traceOwnerRef = useRef<string | null>(null);
  const traceCloseRef = useRef<(() => void) | null>(null);
  const latest = useRef({ view, setCollapsed, hasTrace: traceTab !== undefined });
  latest.current = { view, setCollapsed, hasTrace: traceTab !== undefined };

  // A view-state tab chosen over a collapsed pane holds it open. Each
  // activation checks again, even of the tab already chosen, and nothing else
  // does: collapsing the pane for real must not open it again.
  useLayoutEffect(() => {
    if (activeViewTab && view.collapsed) setHoldsOpen(true);
  }, [activations, view.activeId]);

  // A real expansion supersedes the hold.
  useEffect(() => {
    if (!view.collapsed) setHoldsOpen(false);
  }, [view.collapsed]);

  // The hold ends with the last view-state tab: the pane falls back to the
  // session's stored state.
  useEffect(() => {
    if (!viewTabOpen) setHoldsOpen(false);
  }, [viewTabOpen]);
  const open = !view.collapsed || (viewTabOpen && holdsOpen);
  const setPaneCollapsed = useCallback((collapsed: boolean) => {
    setHoldsOpen(false);
    latest.current.setCollapsed(collapsed);
  }, []);

  const reveal = useCallback(() => openTab("trace"), [openTab]);

  const setTraceTab = useCallback(
    (owner: string, tab: ToolTraceTab | null) => {
      if (tab === null) {
        if (traceOwnerRef.current !== owner) return;
        traceOwnerRef.current = null;
        traceCloseRef.current = null;
        setTraceStreaming(false);
        closeTab("trace");
        return;
      }
      const previousOwner = traceOwnerRef.current;
      const previousClose = traceCloseRef.current;
      traceOwnerRef.current = owner;
      traceCloseRef.current = tab.onClose;
      if (previousOwner !== owner) previousClose?.();
      setTraceStreaming(tab.streaming);
      if (previousOwner === null || !latest.current.hasTrace) openTab("trace");
    },
    [openTab, closeTab],
  );

  const traceActive = activeType === "trace";
  const tasksActive = activeType === "tasks";
  const chatActive = activeType === "chat";
  const outputsActive = activeType === "outputs";
  const traceActions = traceActive && open ? actions : null;
  const traceHost = useMemo<ToolTraceHost>(
    () => ({
      outlet,
      actions: traceActions,
      paneOpen: open,
      setPaneCollapsed,
      reveal,
      set: setTraceTab,
    }),
    [outlet, traceActions, open, setPaneCollapsed, reveal, setTraceTab],
  );
  const hasTabs = sorted.length > 0;
  const compact = width < COMPACT_WIDTH;
  const showTasks = useCallback((chatId: string) => openTab("tasks", chatId), [openTab]);
  const closeTaskChat = useCallback(() => closeTab("chat"), [closeTab]);
  // The Concierge chat going takes the Tasks tab and the Chat tab with it.
  const hideTasks = useCallback(() => {
    closeTab("tasks");
    closeTab("chat");
  }, [closeTab]);
  // A task chat opens in the Chat tab, in place of the chat it showed, with
  // its Concierge chat's Tasks tab open too.
  const openTask = useCallback(
    (chatId: string, id: string, name = "") => {
      setChatMeta({ chatId: id, ownerId: chatId, name });
      openTab("tasks", chatId, false);
      openTab("chat", id);
    },
    [openTab],
  );
  const chatActions = chatActive && open ? actions : null;
  const taskChatInPane = useMemo(
    () => ({ active: chatActive && open, onClose: closeTaskChat, actions: chatActions }),
    [chatActive, open, closeTaskChat, chatActions],
  );
  // A pane that takes the whole width covers the chat, so there a task chat
  // opens as its own page, however the list was opened.
  const canOpenTask = taskChat !== undefined && !compact;
  const tasksHost = useMemo<ToolTasksHost>(
    () => ({
      active: tasksActive && open,
      compact,
      show: showTasks,
      hide: hideTasks,
      openTask: canOpenTask ? openTask : undefined,
    }),
    [tasksActive, open, compact, showTasks, hideTasks, canOpenTask, openTask],
  );
  const outputsLeaveGuard: LeaveGuard = useRef(null);
  const outputsOwner = useRef(outputsTab?.targetId);
  outputsOwner.current = outputsTab?.targetId;
  // A chat can close or ask for another file while the current editor saves.
  const pendingOutput = useRef<{ chatId: string } | null>(null);
  const showOutputs = useCallback(
    (chatId: string, outputId?: string, options?: OutputsTabOptions) => {
      const request = { chatId };
      pendingOutput.current = request;
      const show = () => {
        if (pendingOutput.current !== request) return;
        pendingOutput.current = null;
        setOutputsSelection((prev) => ({
          outputId: outputId ?? null,
          seq: prev.seq + 1,
          taskChats: options?.taskChats === true,
        }));
        openTab("outputs", chatId);
      };
      // A different chat replaces the panel before its own edit guard can run.
      if (outputsOwner.current !== chatId) leaveEditor(outputsLeaveGuard, show);
      else show();
    },
    [openTab],
  );
  const hideOutputs = useCallback(
    (chatId: string) => {
      if (pendingOutput.current?.chatId === chatId) pendingOutput.current = null;
      if (outputsOwner.current !== chatId) return;
      leaveEditor(outputsLeaveGuard, () => {
        if (outputsOwner.current === chatId) closeTab("outputs");
      });
    },
    [closeTab],
  );
  const outputsHost = useMemo<ToolOutputsHost>(
    () => ({ active: outputsActive && open, compact, show: showOutputs, hide: hideOutputs }),
    [outputsActive, open, compact, showOutputs, hideOutputs],
  );
  const activeWidget = activeTab && isSavedTab(activeTab) ? activeTab : undefined;
  const activeHref = activeWidget ? fullHref(activeWidget) : null;
  const available = Math.max(0, width - SEPARATOR_WIDTH);
  const chatWidth = Math.max(
    MIN_PANE_WIDTH,
    Math.min(available - MIN_PANE_WIDTH, available * ratio),
  );

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(root);
    return () => observer.disconnect();
  }, []);

  // The strip is a state-held element, not a ref, because the title bar portal
  // and the in-pane header swap it for a new one.
  useEffect(() => {
    if (!strip) return;
    const observer = new ResizeObserver(([entry]) => setStripWidth(entry.contentRect.width));
    observer.observe(strip);
    return () => observer.disconnect();
  }, [strip]);

  // What each tab's name measures in the hidden row, and what a drawn tab adds
  // around its name (padding, close button), read from one on screen.
  const [tabWidths, setTabWidths] = useState<{ names: Record<string, number>; chrome: number }>({
    names: {},
    chrome: 0,
  });
  const [measure, setMeasure] = useState<HTMLDivElement | null>(null);
  // Both sides are measured the same way, from what a tab holds: its icon,
  // name and own dots. The chrome is a drawn tab less all it holds, so it is
  // the same whichever tab is drawn; were it read with one tab's dot in it,
  // the tabs that fit would change it, and it them, without end.
  useLayoutEffect(() => {
    if (!measure) return;
    const names: Record<string, number> = {};
    for (const el of measure.querySelectorAll<HTMLElement>("[data-measure-tab]")) {
      names[el.dataset.measureTab!] = Math.ceil(contentWidth(el));
    }
    const tab = strip?.querySelector<HTMLElement>("[data-tool-tab]");
    const trigger = tab?.querySelector<HTMLElement>("[role=tab]");
    const chrome =
      tab && trigger ? Math.ceil(tab.getBoundingClientRect().width - contentWidth(trigger)) : 0;
    setTabWidths((prev) =>
      prev.chrome === chrome && JSON.stringify(prev.names) === JSON.stringify(names)
        ? prev
        : { names, chrome },
    );
  });

  // In the Mac app the tabs move up into the title bar, over this panel, so the
  // window has one row on top. The header there is as wide as the panel.
  const inTitlebar = useSlotOutlet(TITLEBAR_END_SLOT);
  const toolsWidth = compact ? width : Math.max(0, width - chatWidth - SEPARATOR_WIDTH);

  // Each tab's name and icon. The strip, its menu and the measuring row all
  // draw a tab from these, so a tab looks the same wherever it shows.
  function tabLabel(tab: WidgetPlacement): string {
    switch (tab.type) {
      case "trace":
        return tActivity("trace.drawer.title");
      case "tasks":
        return t("chat.tasksTab");
      case "chat":
        return taskChatLabel;
      case "outputs":
        return tChat("outputs.title");
      default:
        return label(tab);
    }
  }
  function tabIcon(tab: WidgetPlacement): ReactNode {
    switch (tab.type) {
      case "trace":
        return <ListTree className="size-3.5" />;
      case "tasks":
        return <ListChecks className="size-3.5" />;
      case "chat":
        return tab.targetId ? (
          <ChatTabIcon ownerId={chatOpenedWith?.ownerId} chatId={tab.targetId} />
        ) : (
          <MessageSquare className="size-3.5" />
        );
      case "outputs":
        return <FileOutput className="size-3.5" />;
      default:
        return icon(tab);
    }
  }
  // Which tabs carry a dot after their name: the trace while it streams, a
  // saved tab with an update.
  const unread = (tab: WidgetPlacement) => view.unreadIds.includes(tab.id);
  const dotted = (tab: WidgetPlacement) => (tab.type === "trace" && traceStreaming) || unread(tab);

  // The tabs keep the `Tabs` root's context through the portal, but not its
  // CSS group, so the list states its full height itself. The kit's own list
  // height is shorter than a tab, so inside the group the list takes the row's
  // height too, or it would clip the tabs. The strip never scrolls: tabs that
  // do not fit at their minimum width leave it, and the all-tabs menu lists
  // them. The same `header` renders in the title bar, so both share this.
  const tabIds = sorted.map((tab) => tab.id);
  const activeTabId = activeTab?.id ?? null;
  const shownIds = new Set(
    fitTabs(tabIds, activeTabId, stripWidth, (id) =>
      tabWidths.names[id]
        ? Math.min(tabWidths.names[id], MAX_TAB_CONTENT_WIDTH) + tabWidths.chrome
        : 0,
    ),
  );
  const hiddenCount = tabIds.length - shownIds.size;
  const allToolsLabel =
    hiddenCount > 0 ? t("chat.allToolsHidden", { count: hiddenCount }) : t("chat.allTools");
  const header = (
    <>
      {hasTabs ? (
        <TabsList
          ref={setStrip}
          aria-label={t("chat.tools")}
          className="h-full min-w-0 flex-1 justify-start overflow-hidden group-data-horizontal/tabs:h-full p-0"
        >
          {sorted
            .filter((tab) => shownIds.has(tab.id))
            .map((tab) => (
              <ToolTab
                key={tab.id}
                id={tab.id}
                label={tabLabel(tab)}
                icon={tabIcon(tab)}
                active={tab.id === activeTabId}
                unread={unread(tab)}
                liveLabel={
                  tab.type === "trace" && traceStreaming
                    ? tActivity("trace.drawer.live")
                    : undefined
                }
                onClose={() => closeTabById(tab)}
              />
            ))}
        </TabsList>
      ) : (
        <span className="flex h-full flex-1 items-center px-2 text-ui text-muted-foreground">
          {t("chat.tools")}
        </span>
      )}
      {activeWidget && activeHref && (
        // A real link, so middle-click, Cmd-click and copy-link work natively.
        <Button asChild variant="ghost" size="icon-sm">
          <a
            href={activeHref}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={t("chat.openToolNewTab", { name: label(activeWidget) })}
            title={t("chat.openToolNewTab", { name: label(activeWidget) })}
            onPointerEnter={() => onOpenIntent?.(activeWidget)}
            onPointerDown={() => onOpenIntent?.(activeWidget)}
            onFocus={() => onOpenIntent?.(activeWidget)}
          >
            <ExternalLink />
          </a>
        </Button>
      )}
      {chatActive && taskChatId && (
        // The chat as its own page, in a new browser tab, as an app's opens.
        <Button asChild variant="ghost" size="icon-sm">
          <a
            href={`/chat/${encodeURIComponent(taskChatId)}`}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={t("chat.openToolNewTab", { name: taskChatLabel })}
            title={t("chat.openToolNewTab", { name: taskChatLabel })}
          >
            <ExternalLink />
          </a>
        </Button>
      )}
      {/* The chosen tab's own buttons, which its body portals here, set off
          from the pane's own by a rule while there are any. */}
      <div
        ref={setActions}
        data-tool-tab-actions
        className="flex shrink-0 items-center gap-1 empty:hidden after:mx-1 after:h-4 after:w-px after:bg-border"
      />
      {hasTabs && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            {hiddenCount > 0 ? (
              <Button
                variant="ghost"
                size="sm"
                aria-label={allToolsLabel}
                title={allToolsLabel}
                className="shrink-0"
              >
                <ChevronDown />
                <span className="text-aux tabular-nums">+{hiddenCount}</span>
              </Button>
            ) : (
              <IconButton size="sm" label={allToolsLabel} icon={<ChevronDown />} />
            )}
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {sorted.map((tab) => (
              <DropdownMenuItem key={tab.id} onSelect={() => selectTool(tab.id)}>
                {tabIcon(tab)}
                {tabLabel(tab)}
                {unread(tab) && (
                  <span className="ml-auto text-aux text-muted-foreground">
                    {t("chat.toolUpdated")}
                  </span>
                )}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {hasTabs && (
        <WidgetPicker onSelect={addWidget} placements={placements}>
          <IconButton size="sm" data-coach="add-widget" label={t("chat.add")} icon={<Plus />} />
        </WidgetPicker>
      )}
      <IconButton
        size="sm"
        className="max-md:hidden"
        label={t("chat.collapseTools")}
        aria-expanded={true}
        icon={<PanelRightClose />}
        onClick={() => setPaneCollapsed(true)}
      />
    </>
  );

  function changeRatio(next: number) {
    const constrained = Math.max(0.2, Math.min(0.8, next));
    setRatio(constrained);
    writeStored(WIDTH_KEY, String(constrained));
  }

  const edge = usePaneResize({
    size: chatWidth,
    min: MIN_PANE_WIDTH,
    max: available - MIN_PANE_WIDTH,
    onResize: (next) => changeRatio(next / available),
    onReset: () => changeRatio(DEFAULT_RATIO),
  });
  const resizing = edge.resizing;

  // A tab's close button and Delete key. The trace closes in the chat that
  // owns it, and a file being edited in Outputs is settled first.
  function closeTabById(tab: WidgetPlacement) {
    const focused = document.activeElement;
    const restoreFocus =
      focused instanceof Element &&
      rootRef.current?.contains(focused) &&
      (focused.closest('[role="tablist"]') || focused.closest('[role="tabpanel"]'));
    const done = () => {
      if (restoreFocus)
        requestAnimationFrame(() => {
          const target =
            rootRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') ??
            rootRef.current?.querySelector<HTMLElement>('[data-coach="add-widget"]');
          target?.focus();
        });
    };
    switch (tab.type) {
      case "trace":
        if (traceCloseRef.current) traceCloseRef.current();
        else closeTab("trace");
        return done();
      case "outputs":
        pendingOutput.current = null;
        return leaveEditor(outputsLeaveGuard, () => {
          closeTab("outputs");
          done();
        });
      case "tasks":
      case "chat":
        closeTab(tab.type);
        return done();
      default:
        removeWidget(tab.id);
        return done();
    }
  }

  return (
    <ToolTraceContext.Provider value={traceHost}>
      <div
        ref={rootRef}
        data-testid="tool-workspace"
        className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden"
        style={{ "--rome-chat-col": open && !compact ? `${chatWidth}px` : "100%" } as CSSProperties}
      >
        {/* Every tab's icon and name at the strip's type, out of sight, for its width. */}
        <div
          ref={setMeasure}
          aria-hidden
          className="pointer-events-none invisible absolute top-0 left-0 flex"
        >
          {sorted.map((tab) => (
            // As a tab's trigger holds it: the icon, the name, then its dot.
            <span
              key={tab.id}
              data-measure-tab={tab.id}
              className="flex gap-1 text-ui whitespace-nowrap"
            >
              <span className="size-3.5 shrink-0" />
              <span data-measure-label>{tabLabel(tab)}</span>
              {dotted(tab) ? <span className="size-1.5 shrink-0" /> : null}
            </span>
          ))}
        </div>
        <div
          className="relative flex min-h-0 min-w-0 flex-col"
          data-testid="workspace-chat"
          style={{
            display: compact && open ? "none" : undefined,
            width: open && !compact ? chatWidth : "100%",
            flexShrink: 0,
          }}
        >
          <ToolTasksContext.Provider value={tasksHost}>
            <ToolOutputsContext.Provider value={outputsHost}>
              {children}
            </ToolOutputsContext.Provider>
          </ToolTasksContext.Provider>
        </div>
        {open && !compact && (
          // Level with the shell's floating notices, which come later in the
          // page and so paint over this line. Any higher and it cuts through them.
          <div
            {...edge.separatorProps}
            aria-label={t("chat.resizeTools")}
            className="relative z-30 w-px shrink-0 cursor-col-resize touch-none before:absolute before:inset-y-0 before:-inset-x-1 after:pointer-events-none after:absolute after:inset-y-0 after:left-1/2 after:w-px after:-translate-x-1/2 after:bg-border-subtle after:transition-[width] hover:after:w-1 focus-visible:outline-ring/50 focus-visible:after:w-1 data-[resizing]:after:w-1"
          />
        )}
        <Tabs
          value={activeTabId ?? ""}
          onValueChange={selectTool}
          activationMode="automatic"
          className="min-h-0 min-w-0 flex-1 gap-0 bg-background"
          // Collapsed, the pane stays mounted: inert, its tabs take no keys.
          inert={!open}
          style={{ display: open ? undefined : "none" }}
        >
          {inTitlebar ? (
            open ? (
              <SlotContent name={TITLEBAR_END_SLOT}>
                <div
                  className="flex h-full shrink-0 items-center gap-1 px-2"
                  style={{ width: toolsWidth }}
                >
                  {header}
                </div>
              </SlotContent>
            ) : null
          ) : (
            <div className="flex h-12 shrink-0 items-center gap-1 border-b border-border px-2">
              {header}
            </div>
          )}
          <div className="relative min-h-0 flex-1">
            {!hasTabs && (
              <EmptyState className="h-full" role="region">
                <EmptyStateIcon>
                  <LayoutGrid />
                </EmptyStateIcon>
                <EmptyStateTitle>{t("chat.emptyAppsTitle")}</EmptyStateTitle>
                <EmptyStateDescription>{t("chat.emptyAppsDescription")}</EmptyStateDescription>
                <EmptyStateAction>
                  <WidgetPicker onSelect={addWidget} placements={placements}>
                    <Button data-coach="add-widget" variant="outline">
                      <Plus data-icon="inline-start" />
                      {t("chat.add")}
                    </Button>
                  </WidgetPicker>
                </EmptyStateAction>
              </EmptyState>
            )}
            {/* Moving an iframe's DOM node reloads it. Keep content in a stable
              order when loading a saved layout. */}
            {sorted
              .filter(isSavedTab)
              .sort((a, b) => a.id.localeCompare(b.id))
              .map((widget) => (
                <TabsContent
                  key={widget.id}
                  value={widget.id}
                  forceMount
                  inert={widget.id !== activeTabId}
                  aria-hidden={widget.id !== activeTabId}
                  style={{
                    display: widget.id === activeTabId ? undefined : "none",
                  }}
                  className="absolute inset-0 overflow-auto overscroll-y-contain pb-safe md:pb-0"
                >
                  {content(widget, resizing)}
                </TabsContent>
              ))}
            {/* Kept mounted while the trace exists, and hidden with `visibility`
            rather than `display`, so its scroll position and live following
            survive switching to another tab. `display: none` would reset the
            scroller. The panel is absolutely positioned, so hiding it takes
            no layout space, and a hidden element takes no pointer events. The
            trace's owner portals its body into the outlet. */}
            {traceTab && (
              <TabsContent
                value={traceTab.id}
                forceMount
                inert={!traceActive}
                aria-hidden={!traceActive}
                style={{ visibility: traceActive ? undefined : "hidden" }}
                className="absolute inset-0 overflow-hidden"
              >
                <div ref={setOutlet} className="flex h-full min-h-0 flex-col" />
              </TabsContent>
            )}
            {tasksTab && (
              <TabsContent
                value={tasksTab.id}
                forceMount
                inert={!tasksActive}
                aria-hidden={!tasksActive}
                style={{ display: tasksActive ? undefined : "none" }}
                className="absolute inset-0 overflow-hidden"
              >
                {tasksChatId ? (
                  <div className="h-full overflow-y-auto pb-safe">
                    <TaskList
                      chatId={tasksChatId}
                      onOpenTask={
                        canOpenTask ? (id, name) => openTask(tasksChatId, id, name) : undefined
                      }
                    />
                  </div>
                ) : null}
              </TabsContent>
            )}
            {chatTab && taskChatId !== null && taskChat && (
              <TabsContent
                value={chatTab.id}
                forceMount
                inert={!chatActive}
                aria-hidden={!chatActive}
                // Kept mounted while another tab shows, so its scroll, draft and
                // live stream survive. Hidden with `visibility`, which keeps its
                // size and scroll, as the Trace tab is, and zero opacity, which
                // no descendant that turns `visibility` back on can undo.
                style={chatActive ? undefined : { visibility: "hidden", opacity: 0 }}
                className="absolute inset-0 overflow-hidden"
              >
                <div
                  key={taskChatId}
                  data-task-chat-pane={taskChatId}
                  className="flex h-full min-h-0 flex-col"
                  // The tab is the chat's header, so what clears a chat's
                  // floating header clears only a step here.
                  style={{ "--rome-concierge-header-offset": "0.75rem" } as CSSProperties}
                >
                  <TaskChatInPaneContext.Provider value={taskChatInPane}>
                    <ToolOutputsContext.Provider value={outputsHost}>
                      {taskChat(taskChatId, closeTaskChat)}
                    </ToolOutputsContext.Provider>
                  </TaskChatInPaneContext.Provider>
                </div>
              </TabsContent>
            )}
            {outputsTab?.targetId && (
              <TabsContent
                value={outputsTab.id}
                forceMount
                inert={!outputsActive}
                aria-hidden={!outputsActive}
                style={{ display: outputsActive ? undefined : "none" }}
                className="absolute inset-0 overflow-hidden"
              >
                <OutputsPanel
                  key={outputsTab.targetId}
                  chatId={outputsTab.targetId}
                  selectedId={outputsSelection.outputId}
                  selectionSeq={outputsSelection.seq}
                  leaveGuard={outputsLeaveGuard}
                  taskChats={outputsSelection.taskChats}
                  onOpenTaskChat={
                    outputsSelection.taskChats && canOpenTask
                      ? (id, name) => openTask(outputsTab.targetId!, id, name)
                      : undefined
                  }
                />
              </TabsContent>
            )}
          </div>
        </Tabs>
        {resizing && <div className="absolute inset-0 z-30 cursor-col-resize" />}
      </div>
    </ToolTraceContext.Provider>
  );
}

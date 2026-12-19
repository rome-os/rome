import {
  AlertCircle,
  AppWindow,
  Archive,
  Check,
  ChevronRight,
  Folder,
  Hash,
  ListTodo,
  MessageCircle,
  MessageSquare,
  Plus,
  SearchX,
  SendHorizontal,
  X,
} from "lucide-react";
import { Spinner } from "@rome-os/ui/spinner";
import { memo, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import type { InstalledAppCard } from "@rome/api-types/apps";
import { getBuiltinAppIcon } from "@/lib/builtin-app-icons";
import { TileIcon } from "@/components/app-tile-icon";
import { AgentMentionChip } from "@/components/chat/composer/AgentMentionChip";
import { taskStatusKey } from "@/components/chat/task-link/TaskLink";
import { TaskLinksScope, useTaskLink } from "@/components/chat/task-link/task-links";
import { TaskGlyph } from "@/components/concierge/TaskGlyph";
import { RomeLogo } from "@/components/logo";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  stopEnterPropagation,
} from "@/components/ui/command";
import { Dialog, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { IconButton } from "@/components/ui/icon-button";
import { Kbd } from "@/components/ui/kbd";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { useAppsList } from "@/hooks/use-apps";
import { useChatListLayout } from "@/hooks/use-chat-list-mode";
import { useChatSessions } from "@/hooks/use-chat-sessions";
import { filterAgentCatalog } from "@/lib/agent-catalog-filter";
import { prettyAgentName } from "@/lib/agent-name";
import {
  ChatApiError,
  createSession,
  listChatAgents,
  postSessionTurn,
  searchChatMessages,
} from "@/lib/chat-api";
import { appDisplayName } from "@/lib/app-display-name";
import { DEFAULT_PROJECT_NAME } from "@/lib/chat-constants";
import { searchJumpState } from "@/lib/chat-search-jump";
import { isChatSearchShortcut, chatSearchShortcutForPlatform } from "@/lib/chat-search-shortcut";
import {
  activeSessionFromPath,
  type ChatKind,
  chatPath,
  sessionActivityTime,
} from "@/lib/chat-session";
import { loadedConciergeChatId } from "@/hooks/use-concierge";
import type {
  AgentCatalogGroup,
  AgentMention,
  ChatSearchMessageMatch,
  ChatSession,
} from "@/lib/chat-types";
import { formatMessageTimestamp } from "@/lib/message-timestamp";
import { emitSessionsChanged } from "@/lib/session-events";
import { cn } from "@/lib/utils";
import { randomUUID } from "@/lib/random-uuid";
import { holdReload } from "@/lib/reload-holds";
import { APP_NAV, type BuiltinNavEntry } from "./builtin-nav";

function SearchPageIcon({ Icon }: { Icon: BuiltinNavEntry["Icon"] }) {
  return (
    <span
      className={cn(
        "inline-flex size-9 shrink-0 items-center justify-center rounded-8 border border-border",
        "bg-surface-muted text-muted-foreground",
        "group-data-[selected=true]:bg-background group-data-[selected=true]:text-foreground",
      )}
    >
      <Icon className="size-4" aria-hidden />
    </span>
  );
}

const RECENT_CHAT_LIMIT = 10;
/**
 * The most chat rows a search draws. Every row is formatted and highlighted on
 * each keystroke, so a query that matches hundreds of chats would redraw all
 * of them while the guardian is still typing; the ranking puts the best
 * matches first, and more typing narrows the rest.
 */
const MAX_CHAT_RESULTS = 50;
/** The task chats the All tab lists before a row that opens the Tasks tab. */
const ALL_TAB_TASK_LIMIT = 3;
const CONTENT_SEARCH_DEBOUNCE_MS = 200;

/** Which results a search shows: everything, or one kind. Task chats are a
 * kind of their own, so the many of them never push the chats down. */
type SearchTab = "all" | "chats" | "tasks" | "apps";

/** One row of the result list: a session, plus the message-content hit that
 * surfaced it (absent when the session matched by title/project only). */
interface SearchEntry {
  session: ChatSession;
  match?: ChatSearchMessageMatch["message"];
}

interface AppSearchEntry {
  app: InstalledAppCard;
  href: string;
}

interface PageSearchEntry {
  page: BuiltinNavEntry;
  label: string;
}

/**
 * The agent filter while the query is a lone `@` token at its start, else
 * null. Only a leading token counts, so a search that merely contains `@` (an
 * email address in a message) stays a search.
 */
export function agentMentionQuery(query: string): string | null {
  const match = /^@(\S*)$/.exec(query.trimStart());
  return match ? match[1] : null;
}

function normalizeSearchText(value: string): string {
  return value.normalize("NFKD").replace(/\p{M}/gu, "").trim().toLocaleLowerCase();
}

function openableAppHref(app: InstalledAppCard): string | null {
  if (!app.isEnabled || app.status !== "active" || app.phase !== "installed") return null;
  return app.hasFrontend && app.href ? app.href : null;
}

/** Catalog matching is intentionally narrower than chat matching: the whole
 * query is a case-insensitive substring of the app's display name or id. */
function matchingOpenableApps(apps: InstalledAppCard[], normalizedQuery: string): AppSearchEntry[] {
  if (!normalizedQuery) return [];

  return apps
    .map((app, originalIndex) => {
      if (!app.isInLauncher) return null;
      const href = openableAppHref(app);
      if (!href) return null;
      const name = normalizeSearchText(app.displayName);
      const id = normalizeSearchText(app.id);
      if (!name.includes(normalizedQuery) && !id.includes(normalizedQuery)) return null;
      const rank = name === normalizedQuery ? 3 : name.startsWith(normalizedQuery) ? 2 : 1;
      return { app, href, originalIndex, rank };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    .sort((a, b) => b.rank - a.rank || a.originalIndex - b.originalIndex)
    .map(({ app, href }) => ({ app, href }));
}

/** Matches Rome's own pages by translated label, id, or alias, ranked like
 * apps: an exact name, then a name prefix, then any substring. */
function matchingPages(
  pages: readonly BuiltinNavEntry[],
  labelFor: (page: BuiltinNavEntry) => string,
  normalizedQuery: string,
): PageSearchEntry[] {
  if (!normalizedQuery) return [];

  return pages
    .map((page, originalIndex) => {
      const label = labelFor(page);
      const names = [label, page.id, ...(page.aliases ?? [])].map(normalizeSearchText);
      if (!names.some((name) => name.includes(normalizedQuery))) return null;
      const rank = names.includes(normalizedQuery)
        ? 3
        : names.some((name) => name.startsWith(normalizedQuery))
          ? 2
          : 1;
      return { page, label, originalIndex, rank };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    .sort((a, b) => b.rank - a.rank || a.originalIndex - b.originalIndex)
    .map(({ page, label }) => ({ page, label }));
}

interface MatchRange {
  start: number;
  end: number;
}

/**
 * Finds the character ranges of `terms` inside `text`, matching with the same
 * accent/case folding as `normalizeSearchText` while reporting offsets in the
 * original string. Overlapping and adjacent ranges are merged.
 */
export function matchRanges(text: string, terms: string[]): MatchRange[] {
  const searchTerms = terms.filter(Boolean);
  if (text.length === 0 || searchTerms.length === 0) return [];

  // Fold per character so folded-string offsets map back to original offsets
  // even when folding changes length (e.g. "é" → "e", "ﬁ" → "fi").
  let folded = "";
  const sourceIndex: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const foldedChar = text[i].normalize("NFKD").replace(/\p{M}/gu, "").toLocaleLowerCase();
    for (let j = 0; j < foldedChar.length; j++) {
      folded += foldedChar[j];
      sourceIndex.push(i);
    }
  }

  const ranges: MatchRange[] = [];
  for (const term of searchTerms) {
    let from = 0;
    while (from <= folded.length - term.length) {
      const at = folded.indexOf(term, from);
      if (at === -1) break;
      ranges.push({ start: sourceIndex[at], end: sourceIndex[at + term.length - 1] + 1 });
      from = at + term.length;
    }
  }
  if (ranges.length === 0) return [];

  ranges.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: MatchRange[] = [ranges[0]];
  for (const range of ranges.slice(1)) {
    const last = merged[merged.length - 1];
    if (range.start <= last.end) last.end = Math.max(last.end, range.end);
    else merged.push(range);
  }
  return merged;
}

function HighlightedText({ text, terms }: { text: string; terms: string[] }) {
  const ranges = matchRanges(text, terms);
  if (ranges.length === 0) return <>{text}</>;
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.start > cursor) parts.push(text.slice(cursor, range.start));
    parts.push(
      <mark
        key={`${range.start}-${range.end}`}
        className="rounded-4 bg-primary/15 text-inherit dark:text-foreground"
      >
        {text.slice(range.start, range.end)}
      </mark>,
    );
    cursor = range.end;
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return <>{parts}</>;
}

/**
 * Chinese, Japanese and Korean set no spaces between words, so a mark there
 * may sit right against a character, as CommonMark reads `中文**粗体**中文`.
 */
const CJK = String.raw`\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}`;
/** What may sit just before an emphasis mark that opens, and just after one that closes. */
const BEFORE_OPEN = String.raw`(^|[\s(\["'…“‘*_~${CJK}])`;
const AFTER_CLOSE = String.raw`(?=$|[\s)\].,;:!?…，。、；：！？）"'”’*_~${CJK}])`;
/** Inline code stands in prose as U+E000, its index, U+E001 while its marks are read. */
const CODE_START = "\uE000";
const CODE_END = "\uE001";
const OPENS_ON = String.raw`(?=[\p{L}\p{N}${CODE_START}])`;
/**
 * A pair of marks around text. A lone `*` or `_` is never half of a `**` or
 * `__`, so a pair goes whole or stays whole.
 */
const EMPHASIS = new RegExp(
  `${BEFORE_OPEN}(\\*\\*\\*|___|\\*\\*|__|~~|(?<!\\*)\\*(?!\\*)|(?<!_)_(?!_))${OPENS_ON}(.+?)(?<=[^\\s*_~])\\2(?!\\2)${AFTER_CLOSE}`,
  "gu",
);
/** A closing mark whose opening one the cut at the snippet's start took. */
const CUT_CLOSE = new RegExp(`^(…[^*_~]*?[^\\s*_~])(\\*\\*|__|~~)${AFTER_CLOSE}`, "u");
/** An opening mark whose closing one the cut at the snippet's end took. */
const CUT_OPEN = new RegExp(`${BEFORE_OPEN}(\\*\\*|__|~~)${OPENS_ON}([^*_~]*…)$`, "u");

/**
 * A message snippet as plain text, as its bubble reads: links become their
 * text, and the marks of headings, quotes, bullets, bold, italics and
 * strikethrough go, while a mark that is not formatting stays, such as
 * `2**10`, `src/**` or snake_case. Inline code keeps its text as written and
 * loses its backticks. A snippet is cut from the middle of a message, so a
 * bold mark whose pair the cut took goes too.
 */
export function plainSnippet(snippet: string): string {
  const code: string[] = [];
  let plain = snippet
    .replace(/(`+)([^`]+?)\1/g, (_span, _ticks, text: string) => {
      code.push(text);
      return `${CODE_START}${code.length - 1}${CODE_END}`;
    })
    // A link or an image reads as its text.
    .replace(/!?\[([^\]\n]*)\]\([^)\s]*\)/g, "$1")
    // A heading, quote, bullet or number at the start of a line.
    .replace(/(^…?|\n)[ \t]*(?:#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+|\d{1,3}[.)][ \t]+)/g, "$1")
    // A backtick a cut left without its pair.
    .replace(/`+/g, "");
  // Emphasis inside emphasis, such as **bold _italic_**, takes a second pass.
  for (let pass = 0; pass < 2; pass++) plain = plain.replace(EMPHASIS, "$1$3");
  plain = plain.replace(CUT_CLOSE, "$1").replace(CUT_OPEN, "$1$3");
  return plain
    .replace(
      new RegExp(`${CODE_START}(\\d+)${CODE_END}`, "g"),
      (_mark, index: string) => code[Number(index)],
    )
    .replace(/\s+/g, " ")
    .trim();
}

function rankSession(session: ChatSession, normalizedQuery: string): number | null {
  if (!normalizedQuery) return 0;

  const name = normalizeSearchText(session.name);
  const projectName = normalizeSearchText(session.projectName);
  const projectPath = normalizeSearchText(session.projectPath ?? "");
  const haystack = `${name}\n${projectName}\n${projectPath}`;
  const terms = normalizedQuery.split(/\s+/);
  if (!terms.every((term) => haystack.includes(term))) return null;

  if (name === normalizedQuery) return 4;
  if (name.startsWith(normalizedQuery)) return 3;
  if (name.includes(normalizedQuery)) return 2;
  if (projectName.startsWith(normalizedQuery) || projectPath.startsWith(normalizedQuery)) return 1;
  return 0;
}

/** A task row's status, once its task link is read: its mark and its word. */
function TaskRowStatus({ id }: { id: string }) {
  const { t } = useTranslation("chat");
  const link = useTaskLink(id);
  if (link.state !== "found") return null;
  return (
    <span className="inline-flex shrink-0 items-center gap-1" data-task-status>
      <TaskGlyph status={link.task} className="size-3" />
      {t(`taskLink.status.${taskStatusKey(link.task)}`)}
    </span>
  );
}

/**
 * One chat in the result list. Memoized with its inputs only, so a keystroke
 * redraws the rows whose highlighting changes and an unrelated update (a
 * request settling, the dialog's other sections) redraws none.
 */
const ChatResultRow = memo(function ChatResultRow({
  session,
  match,
  terms,
  current,
  kind,
  appName,
  appIconUrl,
  showProject,
  onOpen,
}: {
  session: ChatSession;
  match: SearchEntry["match"];
  terms: string[];
  current: boolean;
  kind: ChatKind;
  /** The app an app chat is with, and its icon, else null. */
  appName: string | null;
  appIconUrl: string | null;
  /** Whether chats are in more than one project, so the project tells them apart. */
  showProject: boolean;
  onOpen: (sessionId: string, messageId?: string) => void;
}) {
  const { t } = useTranslation("common");
  const archived = Boolean(session.archivedAt);
  const project = session.projectPath || session.projectName;
  const timestamp = useMemo(() => formatMessageTimestamp(session.activityAt), [session.activityAt]);
  const snippet = useMemo(() => (match ? plainSnippet(match.snippet) : ""), [match]);
  const kindLabel =
    kind === "main"
      ? t("recentChats.mainChat")
      : kind === "task"
        ? t("recentChats.searchKindTask")
        : kind === "topic"
          ? appName
            ? t("recentChats.searchKindApp", { name: appName })
            : t("recentChats.searchKindTopic")
          : null;
  const KindIcon =
    kind === "main"
      ? MessageCircle
      : kind === "task"
        ? ListTodo
        : kind === "topic"
          ? appName
            ? AppWindow
            : Hash
          : MessageSquare;
  return (
    <CommandItem
      value={`chat:${session.id}`}
      // Only a matched message is a place to land on: a chat only its name
      // matched, or a notification line, which has no place in the
      // transcript, opens as usual.
      onSelect={() =>
        onOpen(
          session.id,
          match && match.matched !== "name" && match.role !== "notification" ? match.id : undefined,
        )
      }
      className="group min-h-14 gap-3 rounded-8 px-2 py-2 text-left data-[selected=true]:bg-surface-hover dark:data-[selected=true]:bg-accent data-[selected=true]:text-inherit"
    >
      <span
        className={cn(
          "inline-flex size-9 shrink-0 items-center justify-center rounded-8 border border-border",
          "bg-surface-muted text-muted-foreground",
          "group-data-[selected=true]:bg-background group-data-[selected=true]:text-foreground",
        )}
      >
        {appIconUrl ? (
          <img src={appIconUrl} alt="" aria-hidden className="size-5 rounded-4 object-cover" />
        ) : (
          <KindIcon className="size-4" aria-hidden />
        )}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-ui text-foreground">
          <HighlightedText text={session.name} terms={terms} />
        </span>
        {match ? (
          <span className="mt-1 block truncate text-aux text-muted-foreground">
            <span className="text-foreground/80">
              {match.role === "user"
                ? t("recentChats.searchMatchUser")
                : t("recentChats.searchMatchAssistant")}
              {": "}
            </span>
            <HighlightedText text={snippet} terms={terms} />
          </span>
        ) : null}
        {kindLabel || showProject ? (
          <span
            className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-aux text-muted-foreground"
            data-chat-kind={kind}
          >
            {kindLabel ? <span className="shrink-0">{kindLabel}</span> : null}
            {kind === "task" ? <TaskRowStatus id={session.id} /> : null}
            {showProject ? (
              // On a narrow row the project moves to a line of its own.
              <span className="inline-flex min-w-0 max-w-full items-center gap-1">
                <Folder className="size-3 shrink-0" aria-hidden />
                <span className="truncate">
                  <HighlightedText text={project} terms={terms} />
                </span>
              </span>
            ) : null}
          </span>
        ) : null}
      </span>
      <span className="flex shrink-0 items-center gap-2">
        {archived ? (
          <span className="inline-flex items-center gap-1 rounded-full bg-surface-muted px-2 py-1 text-aux text-muted-foreground">
            <Archive className="size-3" aria-hidden />
            {t("recentChats.statusArchived")}
          </span>
        ) : null}
        {current ? (
          <span className="inline-flex items-center gap-1 text-aux text-foreground">
            <Check className="size-3" aria-hidden />
            {t("recentChats.searchCurrent")}
          </span>
        ) : null}
        {timestamp ? (
          <span className="text-aux tabular-nums text-muted-foreground">{timestamp}</span>
        ) : null}
      </span>
    </CommandItem>
  );
});

export interface ChatSearchDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function ChatSearchDialog({ open, onOpenChange }: ChatSearchDialogProps) {
  const { t } = useTranslation("common");
  const { t: tChat } = useTranslation("chat");
  const navigate = useNavigate();
  const location = useLocation();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState<SearchTab>("all");
  // The agent a new chat will go to. Once pinned, the field holds the
  // message rather than a search.
  const [agentMention, setAgentMention] = useState<AgentMention | null>(null);
  const [agentCatalog, setAgentCatalog] = useState<AgentCatalogGroup[] | null>(null);
  const [agentCatalogError, setAgentCatalogError] = useState(false);
  const [agentCatalogAttempt, setAgentCatalogAttempt] = useState(0);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  // Guards a second Enter before `sending` commits.
  const sendingRef = useRef(false);
  // Bumped each time the dialog opens or closes, so a send that finishes after
  // the guardian dismissed the dialog does not navigate or report into it.
  const openGenerationRef = useRef(0);
  // A session created by a send whose turn then failed. A retry to the same
  // agent reuses it rather than leaving an empty chat behind per attempt.
  const pendingSessionRef = useRef<{ sessionId: string; agentName: string } | null>(null);
  // The last failed turn. Resending the same text reuses its `inputId`, so a
  // turn the server accepted before the failure is not recorded twice.
  const failedTurnRef = useRef<{ sessionId: string; text: string; inputId: string } | null>(null);
  // The sidebar's cached list: an opening shows it at once and refetches behind
  // it, and a refetch that finds nothing new leaves the rows alone.
  const {
    sessions: cachedSessions,
    isError: sessionsFailed,
    refetch: refetchSessions,
  } = useChatSessions("all", undefined, { enabled: open, refetchOnShow: true });
  const sessions = cachedSessions ?? null;
  const loadError = sessionsFailed && !cachedSessions;
  const [contentMatches, setContentMatches] = useState<ChatSearchMessageMatch[]>([]);
  const [contentSearchQuery, setContentSearchQuery] = useState("");
  const [contentLoading, setContentLoading] = useState(false);
  const {
    apps,
    error: appsError,
    loading: appsLoading,
    retry: retryApps,
  } = useAppsList({
    enabled: open,
  });
  const shortcut = chatSearchShortcutForPlatform();
  // The sidebar loads it; the dialog has no use that would justify its own request.
  const mainChatId = loadedConciergeChatId(useQueryClient());
  const currentSessionId = activeSessionFromPath(location.pathname, mainChatId);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!isChatSearchShortcut(event)) return;
      event.preventDefault();
      onOpenChange(!open);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onOpenChange, open]);

  useEffect(() => {
    openGenerationRef.current += 1;
    if (!open) return;
    setQuery("");
    setTab("all");
    setAgentMention(null);
    setAgentCatalog(null);
    setSendError(null);
    // A send from an earlier opening may still be in flight. It reports
    // through a toast instead, so this opening starts unblocked.
    sendingRef.current = false;
    setSending(false);
    pendingSessionRef.current = null;
    failedTurnRef.current = null;
  }, [open]);

  // Messaging an agent starts a common chat, which only a Rome whose chat
  // list has Chat mode offers, as with New chat. A closed dialog reads nothing.
  const offersCommonChats = useChatListLayout(open) === "chat_and_agent";
  const mentionQuery = agentMention || !offersCommonChats ? null : agentMentionQuery(query);
  const pickingAgent = mentionQuery !== null;
  const messagingAgent = agentMention !== null;
  // Picking or messaging an agent takes the field over, so chat and app
  // search see an empty query and stay idle.
  const searchQuery = pickingAgent || messagingAgent ? "" : query;

  // A failed load is forgotten once the picker closes, so the next `@` opens
  // on the loading state rather than an alert left over from the last try.
  useEffect(() => {
    if (!pickingAgent) setAgentCatalogError(false);
  }, [pickingAgent]);

  // The catalog is fetched the first time `@` is typed in each opening, so an
  // agent installed since the last one shows up. A failed load is not kept.
  useEffect(() => {
    if (!open || !pickingAgent || agentCatalog !== null) return;
    let cancelled = false;
    setAgentCatalogError(false);
    listChatAgents()
      .then((groups) => {
        if (!cancelled) setAgentCatalog(groups);
      })
      .catch(() => {
        if (!cancelled) setAgentCatalogError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [agentCatalog, agentCatalogAttempt, open, pickingAgent]);

  const matchingAgentGroups = useMemo(
    () => (mentionQuery === null ? [] : filterAgentCatalog(agentCatalog ?? [], mentionQuery)),
    [agentCatalog, mentionQuery],
  );

  // Debounced transcript search: matches inside user + assistant messages.
  // Failures degrade silently to title/project-only results.
  const trimmedQuery = searchQuery.trim();
  useEffect(() => {
    if (!open || !trimmedQuery) {
      setContentMatches([]);
      setContentSearchQuery("");
      setContentLoading(false);
      return;
    }
    let cancelled = false;
    setContentLoading(true);
    const timer = window.setTimeout(() => {
      searchChatMessages(trimmedQuery)
        .then((matches) => {
          if (cancelled) return;
          setContentMatches(matches);
          setContentSearchQuery(trimmedQuery);
          setContentLoading(false);
        })
        .catch(() => {
          if (cancelled) return;
          setContentMatches([]);
          setContentSearchQuery(trimmedQuery);
          setContentLoading(false);
        });
    }, CONTENT_SEARCH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, trimmedQuery]);

  const normalizedQuery = normalizeSearchText(searchQuery);
  const matchingPageEntries = useMemo(
    () => matchingPages(APP_NAV, (page) => t(page.labelKey), normalizedQuery),
    [normalizedQuery, t],
  );
  // New chat is offered when the query names it, as a command beside the
  // pages. It is the palette's way to a common chat, besides Cmd+Shift+O.
  const newChatLabel = t("recentChats.newChat");
  const newChatMatches = useMemo(
    () =>
      [newChatLabel, "new chat"].some((name) =>
        normalizeSearchText(name).includes(normalizedQuery),
      ),
    [newChatLabel, normalizedQuery],
  );
  const matchingApps = useMemo(
    () => matchingOpenableApps(apps ?? [], normalizedQuery),
    [apps, normalizedQuery],
  );
  const matchingSessions = useMemo(() => {
    if (!sessions) return [];
    return sessions
      .map((session, originalIndex) => ({
        session,
        originalIndex,
        rank: rankSession(session, normalizedQuery),
      }))
      .filter((entry): entry is typeof entry & { rank: number } => entry.rank !== null)
      .sort(
        (a, b) =>
          b.rank - a.rank ||
          sessionActivityTime(b.session) - sessionActivityTime(a.session) ||
          a.originalIndex - b.originalIndex,
      )
      .map((entry) => entry.session);
  }, [normalizedQuery, sessions]);

  // Task chats and the other chats are listed apart, each with the sessions
  // whose title or project matched first (existing ranking), then those only
  // the server found: by message content, most recent first, then by name. A
  // session that matched both ways keeps its title rank and gains the
  // snippet, and the server gives a title match its latest message.
  const { visibleEntries, taskEntries } = useMemo<{
    visibleEntries: SearchEntry[];
    taskEntries: SearchEntry[];
  }>(() => {
    if (!normalizedQuery) {
      return {
        visibleEntries: matchingSessions
          .slice(0, RECENT_CHAT_LIMIT)
          .map((session) => ({ session })),
        taskEntries: [],
      };
    }
    const currentContentMatches = contentSearchQuery === trimmedQuery ? contentMatches : [];
    const matchBySession = new Map(
      currentContentMatches.map((match) => [match.session.id, match.message] as const),
    );
    const chats: SearchEntry[] = [];
    const tasks: SearchEntry[] = [];
    const add = (session: ChatSession, match: SearchEntry["match"]) => {
      const entries = session.kind === "task" ? tasks : chats;
      if (entries.length < MAX_CHAT_RESULTS) entries.push({ session, match });
    };
    for (const session of matchingSessions) add(session, matchBySession.get(session.id));
    // The endpoint returns one match per session, so only a session that
    // already matched by title needs skipping here.
    const titleMatched = new Set(matchingSessions.map((session) => session.id));
    for (const match of currentContentMatches) {
      if (!titleMatched.has(match.session.id)) add(match.session, match.message);
    }
    return { visibleEntries: chats, taskEntries: tasks };
  }, [contentMatches, contentSearchQuery, matchingSessions, normalizedQuery, trimmedQuery]);

  const queryTerms = useMemo(
    () => (normalizedQuery ? normalizedQuery.split(/\s+/) : []),
    [normalizedQuery],
  );

  // The project tells chats apart only when they are in more than one.
  const showProject = useMemo(
    () =>
      new Set((sessions ?? []).map((session) => session.projectPath || session.projectName)).size >
      1,
    [sessions],
  );

  const openSessionById = useCallback(
    (sessionId: string, messageId?: string) => {
      onOpenChange(false);
      const preserveHiddenSidebar = new URLSearchParams(location.search).get("hideSidebar") === "1";
      // A message match opens the chat on that message.
      navigate(
        `${chatPath(sessionId, mainChatId)}${preserveHiddenSidebar ? "?hideSidebar=1" : ""}`,
        messageId ? { state: searchJumpState(sessionId, messageId) } : undefined,
      );
    },
    [location.search, mainChatId, navigate, onOpenChange],
  );

  const pickAgent = useCallback((group: AgentCatalogGroup, agentName: string) => {
    setAgentMention({
      appId: group.ownerId,
      appLabel: group.label,
      agentName,
      iconUrl: group.iconUrl,
    });
    setQuery("");
    setSendError(null);
    inputRef.current?.focus();
  }, []);

  const unpinAgent = useCallback(() => {
    if (sendingRef.current) return;
    setAgentMention(null);
    setSendError(null);
    inputRef.current?.focus();
  }, []);

  const messageText = messagingAgent ? query.trim() : "";

  // Starts the chat the way the new-chat composer does, with its defaults: the
  // default project, and the stored model and reasoning preferences, which
  // the server applies when the request omits them.
  const sendToAgent = useCallback(async () => {
    if (!agentMention || !messageText || sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    setSendError(null);
    // The send outlives the dialog; a newer Rome must not reload over it.
    const releaseReload = holdReload();
    const generation = openGenerationRef.current;
    // Retry state and UI belong to the opening that sent. Once the dialog has
    // closed, this send must not leak its state into a later opening.
    const isCurrent = () => generation === openGenerationRef.current;
    const agentName = agentMention.agentName;
    let sessionId: string | null = null;
    let inputId: string | null = null;
    let errorMessage = tChat("stream.errors.createChatFallback");
    try {
      const pending = pendingSessionRef.current;
      sessionId = pending?.agentName === agentName ? pending.sessionId : null;
      if (!sessionId) {
        try {
          const created = await createSession({
            name: tChat("sidebar.newChat"),
            projectPath: DEFAULT_PROJECT_NAME,
            agentName,
          });
          sessionId = created.id;
        } catch (error) {
          if (error instanceof ChatApiError && error.message) errorMessage = error.message;
          throw error;
        }
        if (isCurrent()) pendingSessionRef.current = { sessionId, agentName };
        // An unsent chat is still a chat; the lists should show it even if
        // the turn below fails.
        emitSessionsChanged();
      }
      const failed = failedTurnRef.current;
      inputId =
        failed && failed.sessionId === sessionId && failed.text === messageText
          ? failed.inputId
          : randomUUID();
      const body = new FormData();
      body.set("text", messageText);
      body.set("inputId", inputId);
      errorMessage = tChat("stream.errors.sendFallback");
      const result = await postSessionTurn(sessionId, body);
      if (!result.ok) {
        errorMessage =
          result.message ||
          (result.status === 0
            ? tChat("stream.errors.sendInvalidResponse")
            : tChat("stream.errors.sendStatus", { status: result.status }));
        throw new Error(errorMessage);
      }
      emitSessionsChanged();
      if (!isCurrent()) {
        // Escape mid-send reads as cancel, so a send that lands after the
        // dialog closed says so rather than leaving the guardian to resend.
        const createdId = sessionId;
        toast.success(t("recentChats.agentSent", { agent: prettyAgentName(agentName) }), {
          description: messageText,
          action: {
            label: t("recentChats.agentSentOpen"),
            onClick: () => openSessionById(createdId),
          },
        });
        return;
      }
      pendingSessionRef.current = null;
      failedTurnRef.current = null;
      openSessionById(sessionId);
    } catch {
      if (!isCurrent()) {
        // The dialog that held the draft is gone, so the toast carries the
        // text for the guardian to recover.
        toast.error(
          t("recentChats.agentSendFailed", {
            agent: prettyAgentName(agentName),
            error: errorMessage,
          }),
          {
            description: messageText,
          },
        );
        return;
      }
      if (sessionId && inputId) failedTurnRef.current = { sessionId, text: messageText, inputId };
      setSendError(errorMessage);
    } finally {
      releaseReload();
      if (isCurrent()) {
        sendingRef.current = false;
        setSending(false);
      }
    }
  }, [agentMention, messageText, openSessionById, t, tChat]);

  const openHref = useCallback(
    (href: string) => {
      onOpenChange(false);
      const preserveHiddenSidebar = new URLSearchParams(location.search).get("hideSidebar") === "1";
      if (!preserveHiddenSidebar) {
        navigate(href);
        return;
      }

      // App hrefs may already carry app-owned query parameters. Parse rather
      // than concatenate so shell mode is added without replacing them.
      const target = new URL(href, "http://rome.local");
      target.searchParams.set("hideSidebar", "1");
      navigate(`${target.pathname}${target.search}${target.hash}`);
    },
    [location.search, navigate, onOpenChange],
  );

  // The blank state remains chat-only. Once the guardian types, each source
  // settles independently: one source loading or failing must never hide
  // selectable matches from the other.
  const isSearching = normalizedQuery.length > 0;
  const chatLoading = sessions === null && !loadError;
  const contentPending = isSearching && contentSearchQuery !== trimmedQuery;
  const showNewChatResult = isSearching && offersCommonChats && newChatMatches;
  // Pages and the New chat command show under All only.
  const tabCounts: Record<SearchTab, number> = {
    all:
      Number(showNewChatResult) +
      matchingPageEntries.length +
      matchingApps.length +
      visibleEntries.length +
      taskEntries.length,
    chats: visibleEntries.length,
    tasks: taskEntries.length,
    apps: matchingApps.length,
  };
  const shows = (kind: Exclude<SearchTab, "all">) => tab === "all" || tab === kind;
  const resultCount = isSearching ? tabCounts[tab] : visibleEntries.length;
  const relevantLoading = isSearching
    ? chatLoading || appsLoading || contentLoading || contentPending
    : chatLoading;
  const hasResults = resultCount > 0;
  // Another tab has what this one does not.
  const resultsElsewhere = !hasResults && tabCounts.all > 0;
  const hasPartialFailure = isSearching && (loadError || Boolean(appsError));
  const agentCatalogLoading = pickingAgent && agentCatalog === null && !agentCatalogError;
  const agentCount = matchingAgentGroups.reduce((count, group) => count + group.agents.length, 0);
  const agentName = agentMention ? prettyAgentName(agentMention.agentName) : "";
  const inputLabel = agentMention
    ? t("recentChats.agentMessageLabel", { agent: agentName })
    : t("recentChats.search");
  // Whether the listbox has options, which decides its padding.
  const listHasOptions = pickingAgent
    ? agentCount > 0
    : messagingAgent
      ? messageText.length > 0
      : hasResults;

  const agentGroups = matchingAgentGroups.map((group) => (
    <CommandGroup key={`agents:${group.ownerId}`} heading={group.label}>
      {group.agents.map((agent) => {
        const label = prettyAgentName(agent.localName ?? agent.name);
        return (
          <CommandItem
            key={`agent:${agent.name}`}
            value={`agent:${agent.name}`}
            aria-label={label}
            onSelect={() => pickAgent(group, agent.name)}
            className="group min-h-14 gap-3 rounded-8 px-2 py-2 text-left data-[selected=true]:bg-surface-hover dark:data-[selected=true]:bg-accent data-[selected=true]:text-inherit"
          >
            <span
              className={cn(
                "inline-flex size-9 shrink-0 items-center justify-center rounded-8 border border-border",
                "bg-surface-muted text-muted-foreground",
                "group-data-[selected=true]:bg-background",
              )}
            >
              {group.iconUrl ? (
                <img src={group.iconUrl} alt="" className="size-5 rounded-4" />
              ) : (
                <RomeLogo aria-hidden="true" className="size-5" />
              )}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-ui text-foreground">{label}</span>
              {agent.description ? (
                <span className="mt-1 block truncate text-aux text-muted-foreground">
                  {agent.description}
                </span>
              ) : null}
            </span>
          </CommandItem>
        );
      })}
    </CommandGroup>
  ));

  const sendItem =
    messagingAgent && messageText ? (
      <CommandItem
        value="send-to-agent"
        disabled={sending}
        onSelect={() => void sendToAgent()}
        className="group min-h-14 gap-3 rounded-8 px-2 py-2 text-left data-[selected=true]:bg-surface-hover dark:data-[selected=true]:bg-accent data-[selected=true]:text-inherit"
      >
        <span
          className={cn(
            "inline-flex size-9 shrink-0 items-center justify-center rounded-8 border border-border",
            "bg-surface-muted text-muted-foreground",
            "group-data-[selected=true]:bg-background group-data-[selected=true]:text-foreground",
          )}
        >
          {sending ? (
            <Spinner size="sm" label={t("recentChats.agentSending", { agent: agentName })} />
          ) : (
            <SendHorizontal className="size-4" aria-hidden />
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-ui text-foreground">
            {t("recentChats.agentStartChat", { agent: agentName })}
          </span>
          <span className="mt-1 block truncate text-aux text-muted-foreground">{messageText}</span>
        </span>
      </CommandItem>
    ) : null;

  const newChatItem = (
    <CommandItem
      key="command:new-chat"
      value="command:new-chat"
      aria-label={newChatLabel}
      onSelect={() => openHref("/chat")}
      data-new-chat-command
      className="group min-h-14 gap-3 rounded-8 px-2 py-2 text-left data-[selected=true]:bg-surface-hover dark:data-[selected=true]:bg-accent data-[selected=true]:text-inherit"
    >
      <SearchPageIcon Icon={Plus} />
      <span className="min-w-0 flex-1 truncate text-ui text-foreground">
        <HighlightedText text={newChatLabel} terms={queryTerms} />
      </span>
    </CommandItem>
  );

  const pageItems = matchingPageEntries.map(({ page, label }) => (
    <CommandItem
      key={`page:${page.id}`}
      value={`page:${page.id}`}
      aria-label={label}
      onSelect={() => openHref(page.href)}
      className="group min-h-14 gap-3 rounded-8 px-2 py-2 text-left data-[selected=true]:bg-surface-hover dark:data-[selected=true]:bg-accent data-[selected=true]:text-inherit"
    >
      <SearchPageIcon Icon={page.Icon} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-ui text-foreground">
          <HighlightedText text={label} terms={queryTerms} />
        </span>
        <span aria-hidden className="mt-1 block truncate text-aux text-muted-foreground">
          <HighlightedText text={page.href} terms={queryTerms} />
        </span>
      </span>
    </CommandItem>
  ));

  const appItems = matchingApps.map((entry) => {
    const BuiltinIcon = getBuiltinAppIcon(entry.app.id);
    return (
      <CommandItem
        key={`app:${entry.app.id}`}
        value={`app:${entry.app.id}`}
        aria-label={entry.app.displayName}
        onSelect={() => openHref(entry.href)}
        className="group min-h-14 gap-3 rounded-8 px-2 py-2 text-left data-[selected=true]:bg-surface-hover dark:data-[selected=true]:bg-accent data-[selected=true]:text-inherit"
      >
        {BuiltinIcon ? (
          <SearchPageIcon Icon={BuiltinIcon} />
        ) : (
          <TileIcon
            kind="image"
            displayName={entry.app.displayName}
            iconUrl={entry.app.iconUrl}
            size="md"
          />
        )}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-ui text-foreground">
            <HighlightedText text={entry.app.displayName} terms={queryTerms} />
          </span>
          <span aria-hidden className="mt-1 block truncate text-aux text-muted-foreground">
            <HighlightedText text={entry.app.id} terms={queryTerms} />
          </span>
        </span>
      </CommandItem>
    );
  });

  const chatRow = (entry: SearchEntry) => {
    const kind = entry.session.kind;
    const appId = kind === "topic" ? entry.session.appId : null;
    const app = appId ? apps?.find((candidate) => candidate.id === appId) : undefined;
    return (
      <ChatResultRow
        key={`chat:${entry.session.id}`}
        session={entry.session}
        match={entry.match}
        terms={queryTerms}
        current={entry.session.id === currentSessionId}
        kind={kind}
        appName={appId ? appDisplayName(appId, apps ?? null, appId) : null}
        appIconUrl={app?.iconUrl ?? null}
        showProject={showProject}
        onOpen={openSessionById}
      />
    );
  };
  const chatItems = visibleEntries.map(chatRow);
  const taskItems = (tab === "all" ? taskEntries.slice(0, ALL_TAB_TASK_LIMIT) : taskEntries).map(
    chatRow,
  );
  const moreTasks = tab === "all" ? taskEntries.length - ALL_TAB_TASK_LIMIT : 0;
  const allTasksLabel = t("recentChats.searchAllTasks", { count: taskEntries.length });
  const allTasksItem =
    moreTasks > 0 ? (
      <CommandItem
        key="command:all-tasks"
        value="command:all-tasks"
        aria-label={allTasksLabel}
        onSelect={() => setTab("tasks")}
        className="group min-h-10 gap-3 rounded-8 px-2 py-2 text-left text-aux text-muted-foreground data-[selected=true]:bg-surface-hover dark:data-[selected=true]:bg-accent data-[selected=true]:text-foreground"
      >
        <span className="inline-flex w-9 shrink-0 justify-center">
          <ChevronRight className="size-4" aria-hidden />
        </span>
        <span className="min-w-0 flex-1 truncate">{allTasksLabel}</span>
      </CommandItem>
    ) : null;

  const tabLabel = (label: string, count: number) => (
    <span className="whitespace-nowrap">
      {label} <span className="tabular-nums text-muted-foreground">{count}</span>
    </span>
  );
  const tabOptions: { value: SearchTab; label: ReactNode }[] = [
    { value: "all", label: tabLabel(t("recentChats.searchTabAll"), tabCounts.all) },
    { value: "chats", label: tabLabel(t("recentChats.searchChatsGroup"), tabCounts.chats) },
    { value: "tasks", label: tabLabel(t("recentChats.searchTasksGroup"), tabCounts.tasks) },
    { value: "apps", label: tabLabel(t("recentChats.searchAppsGroup"), tabCounts.apps) },
  ];

  return (
    <Dialog
      open={open}
      onClose={() => onOpenChange(false)}
      ariaLabel={t("recentChats.search")}
      initialFocusRef={inputRef}
      className="top-[10vh] w-[calc(100%-2rem)] max-w-xl translate-y-0 overflow-hidden sm:top-[16vh]"
    >
      <DialogTitle className="sr-only">{t("recentChats.search")}</DialogTitle>
      <DialogDescription className="sr-only">
        {t("recentChats.searchDescription")}
      </DialogDescription>

      {/* Results are ranked here and extended by the debounced server search,
          so cmdk must not filter or reorder them — it owns the roving
          selection and the combobox ARIA contract only. `vimBindings` is off
          because Ctrl+K is this dialog's own open/close shortcut, which cmdk
          would otherwise also read as "previous result". */}
      <Command
        shouldFilter={false}
        loop
        vimBindings={false}
        // cmdk names its input from this label, over the input's own
        // aria-label, so the field's name follows the mode here.
        label={inputLabel}
        className="bg-transparent"
      >
        <CommandInput
          ref={inputRef}
          aria-label={inputLabel}
          aria-busy={
            pickingAgent ? agentCatalogLoading : messagingAgent ? sending : relevantLoading
          }
          value={query}
          onValueChange={(value) => {
            setQuery(value);
            if (sendError) setSendError(null);
          }}
          onKeyDown={(event) => {
            // Backspace at the start of an empty message unpins the agent,
            // the way a token field gives back its last token.
            if (event.key === "Backspace" && agentMention && query === "") {
              event.preventDefault();
              unpinAgent();
            }
          }}
          placeholder={
            agentMention
              ? t("recentChats.agentMessagePlaceholder", { agent: agentName })
              : t("recentChats.searchPlaceholder")
          }
          className="h-14"
          leading={
            agentMention ? (
              <AgentMentionChip
                mention={agentMention}
                pinned={false}
                // Unpinning mid-send would orphan the send, so the × waits.
                onRemove={sending ? undefined : unpinAgent}
                removeLabel={t("recentChats.agentRemove", { agent: agentName })}
              />
            ) : null
          }
        >
          {query ? (
            <IconButton
              size="sm"
              label={t("recentChats.searchClear")}
              icon={<X aria-hidden />}
              onClick={() => {
                setQuery("");
                // Typing clears the error in onValueChange; this path skips it.
                setSendError(null);
                inputRef.current?.focus();
              }}
              className="text-muted-foreground hover:text-foreground"
            />
          ) : (
            <Kbd className="hidden sm:inline-flex">{shortcut}</Kbd>
          )}
        </CommandInput>

        <div className="min-h-52">
          {pickingAgent ? (
            agentCatalogLoading ? (
              <div className="flex min-h-52 items-center justify-center gap-2 text-ui text-muted-foreground">
                <Spinner label={t("recentChats.agentLoading")} />
                <span aria-hidden>{t("recentChats.agentLoading")}</span>
              </div>
            ) : agentCatalogError ? (
              <div
                className="flex min-h-52 flex-col items-center justify-center px-6 text-center"
                role="alert"
              >
                <span className="mb-3 inline-flex size-10 items-center justify-center rounded-full bg-destructive-bg text-destructive-fg">
                  <AlertCircle className="size-5" aria-hidden />
                </span>
                <p className="text-ui text-foreground">{t("recentChats.agentLoadError")}</p>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setAgentCatalogAttempt((attempt) => attempt + 1)}
                  onKeyDown={stopEnterPropagation}
                  className="mt-3"
                >
                  {t("recentChats.searchRetry")}
                </Button>
              </div>
            ) : agentCount === 0 ? (
              <div
                className="flex min-h-52 flex-col items-center justify-center px-6 text-center"
                role="status"
              >
                <SearchX className="mb-3 size-6 text-muted-foreground" aria-hidden />
                <p className="text-ui text-foreground">
                  {(agentCatalog ?? []).length === 0
                    ? t("recentChats.agentEmpty")
                    : t("recentChats.agentNoMatch")}
                </p>
              </div>
            ) : (
              <div className="px-4 pb-1 pt-3 text-aux text-muted-foreground">
                {t("recentChats.agentPickHeading")}
              </div>
            )
          ) : messagingAgent ? (
            <>
              {sendError ? (
                <div
                  className="mx-4 mt-3 flex items-center gap-2 rounded-8 bg-destructive-bg px-3 py-2 text-ui text-destructive-fg"
                  role="alert"
                >
                  <AlertCircle className="size-4 shrink-0" aria-hidden />
                  <span className="min-w-0 flex-1">{sendError}</span>
                </div>
              ) : null}
              {messageText ? null : (
                <div
                  className="flex min-h-40 flex-col items-center justify-center px-6 text-center"
                  role="status"
                >
                  <MessageSquare className="mb-3 size-6 text-muted-foreground" aria-hidden />
                  <p className="text-ui text-muted-foreground">
                    {t("recentChats.agentMessageHint", { agent: agentName })}
                  </p>
                </div>
              )}
            </>
          ) : !isSearching ? (
            chatLoading ? (
              <div className="flex min-h-52 items-center justify-center gap-2 text-ui text-muted-foreground">
                <Spinner label={t("recentChats.searchLoading")} />
                <span aria-hidden>{t("recentChats.searchLoading")}</span>
              </div>
            ) : loadError ? (
              <div
                className="flex min-h-52 flex-col items-center justify-center px-6 text-center"
                role="alert"
              >
                <span className="mb-3 inline-flex size-10 items-center justify-center rounded-full bg-destructive-bg text-destructive-fg">
                  <AlertCircle className="size-5" aria-hidden />
                </span>
                <p className="text-ui text-foreground">{t("recentChats.searchChatLoadError")}</p>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => void refetchSessions()}
                  onKeyDown={stopEnterPropagation}
                  className="mt-3"
                >
                  {t("recentChats.searchRetry")}
                </Button>
              </div>
            ) : sessions?.length === 0 ? (
              <div
                className="flex min-h-52 flex-col items-center justify-center px-6 text-center"
                role="status"
              >
                <MessageSquare className="mb-3 size-6 text-muted-foreground" aria-hidden />
                <p className="text-ui text-muted-foreground">{t("recentChats.searchEmpty")}</p>
              </div>
            ) : (
              <div className="px-4 pb-1 pt-3 text-aux text-muted-foreground">
                {t("recentChats.searchRecent")}
              </div>
            )
          ) : (
            <>
              {/* A mouse pick hands the keys back to the field, so typing and
                  ↑↓ go on from there; a keyboard pick keeps its focus. */}
              <div
                className="overflow-x-auto px-4 pt-3"
                onClick={(event) => {
                  if (event.detail > 0) inputRef.current?.focus();
                }}
              >
                <SegmentedControl
                  size="sm"
                  aria-label={t("recentChats.searchTabsLabel")}
                  options={tabOptions}
                  value={tab}
                  onValueChange={setTab}
                />
              </div>
              {hasResults ? (
                <div
                  className="flex items-center gap-2 px-4 pb-1 pt-3 text-aux text-muted-foreground"
                  role={relevantLoading ? undefined : "status"}
                  aria-live={relevantLoading ? undefined : "polite"}
                >
                  {t("recentChats.searchResultsCount", { count: resultCount })}
                  {relevantLoading ? (
                    <Spinner size="sm" label={t("recentChats.searchingResults")} />
                  ) : null}
                </div>
              ) : null}

              {loadError ? (
                <div
                  className="mx-4 mt-2 flex items-center gap-2 rounded-8 bg-destructive-bg px-3 py-2 text-ui text-destructive-fg"
                  role="alert"
                >
                  <AlertCircle className="size-4 shrink-0" aria-hidden />
                  <span className="min-w-0 flex-1">{t("recentChats.searchChatLoadError")}</span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-label={t("recentChats.searchRetryChats")}
                    onClick={() => void refetchSessions()}
                    onKeyDown={stopEnterPropagation}
                  >
                    {t("recentChats.searchRetry")}
                  </Button>
                </div>
              ) : null}
              {appsError ? (
                <div
                  className="mx-4 mt-2 flex items-center gap-2 rounded-8 bg-destructive-bg px-3 py-2 text-ui text-destructive-fg"
                  role="alert"
                >
                  <AlertCircle className="size-4 shrink-0" aria-hidden />
                  <span className="min-w-0 flex-1">{t("recentChats.searchAppLoadError")}</span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-label={t("recentChats.searchRetryApps")}
                    onClick={retryApps}
                    onKeyDown={stopEnterPropagation}
                  >
                    {t("recentChats.searchRetry")}
                  </Button>
                </div>
              ) : null}

              {!hasResults ? (
                relevantLoading ? (
                  <div className="flex min-h-40 items-center justify-center gap-2 text-ui text-muted-foreground">
                    <Spinner label={t("recentChats.searchingResults")} />
                    <span aria-hidden>{t("recentChats.searchingResults")}</span>
                  </div>
                ) : (
                  <div
                    className="flex min-h-40 flex-col items-center justify-center px-6 text-center"
                    role="status"
                  >
                    <SearchX className="mb-3 size-6 text-muted-foreground" aria-hidden />
                    <p className="text-ui text-foreground">
                      {resultsElsewhere
                        ? t("recentChats.searchNoTabResults")
                        : hasPartialFailure
                          ? t("recentChats.searchNoAvailableResults")
                          : t("recentChats.searchNoResults")}
                    </p>
                    <p className="mt-1 text-aux text-muted-foreground">
                      {resultsElsewhere
                        ? t("recentChats.searchNoTabResultsDescription")
                        : hasPartialFailure
                          ? t("recentChats.searchNoAvailableResultsDescription")
                          : t("recentChats.searchNoResultsDescription")}
                    </p>
                  </div>
                )
              ) : null}
            </>
          )}

          {/* cmdk's input emits aria-controls unconditionally, so the listbox
              remains mounted in loading, failure, and empty states. */}
          <CommandList
            label={
              pickingAgent
                ? t("recentChats.agentResultsLabel")
                : messagingAgent
                  ? t("recentChats.agentMessageLabel", { agent: agentName })
                  : t("recentChats.searchResultsLabel")
            }
            className={`max-h-[55vh] sm:max-h-96 ${listHasOptions ? "px-2 pb-2" : ""}`}
          >
            {pickingAgent ? agentGroups : null}
            {messagingAgent ? sendItem : null}
            {!pickingAgent && !messagingAgent ? (
              // A task row's status comes from the task links read, through
              // the main chat, whose links answer for any of its owner's tasks.
              <TaskLinksScope chatId={open ? mainChatId : null}>
                {hasResults &&
                isSearching &&
                tab === "all" &&
                (showNewChatResult || matchingPageEntries.length > 0) ? (
                  <CommandGroup heading={t("recentChats.searchPagesGroup")}>
                    {showNewChatResult ? newChatItem : null}
                    {pageItems}
                  </CommandGroup>
                ) : null}
                {hasResults && isSearching && shows("apps") && matchingApps.length > 0 ? (
                  <CommandGroup heading={t("recentChats.searchAppsGroup")}>{appItems}</CommandGroup>
                ) : null}
                {hasResults && isSearching && shows("chats") && visibleEntries.length > 0 ? (
                  <CommandGroup heading={t("recentChats.searchChatsGroup")}>
                    {chatItems}
                  </CommandGroup>
                ) : null}
                {hasResults && isSearching && shows("tasks") && taskEntries.length > 0 ? (
                  <CommandGroup heading={t("recentChats.searchTasksGroup")}>
                    {taskItems}
                    {allTasksItem}
                  </CommandGroup>
                ) : null}
                {hasResults && !isSearching ? chatItems : null}
              </TaskLinksScope>
            ) : null}
          </CommandList>
        </div>
      </Command>

      <div className="hidden items-center gap-4 border-t border-border px-4 py-2 text-aux text-muted-foreground sm:flex">
        <span className="inline-flex items-center gap-2">
          <Kbd>↑↓</Kbd>
          {t("recentChats.searchNavigateHint")}
        </span>
        <span className="inline-flex items-center gap-2">
          <Kbd>↵</Kbd>
          {pickingAgent
            ? t("recentChats.agentPickHint")
            : messagingAgent
              ? t("recentChats.agentSendHint")
              : t("recentChats.searchOpenHint")}
        </span>
        <span className="inline-flex items-center gap-2">
          <Kbd>Esc</Kbd>
          {t("recentChats.searchCloseHint")}
        </span>
      </div>
    </Dialog>
  );
}
